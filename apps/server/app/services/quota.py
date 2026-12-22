"""积分服务。

计费口径（C 端化）：

- 计费方式由**本次调用用的 Key 归属**决定，而不是租户类型：
  - 用租户自己配的 Key（BYOK）→ 不扣积分，但仍记录用量与成本估算
  - 用平台 Key 池 → 扣积分，且绝不透支
- **账本按用户记账**：每个用户有独立钱包，余额 = 该用户最近一条流水的
  balance_after。tenant_id 只用于隔离与统计，不参与余额计算。
- **月度免费积分**：`User.quota_monthly` 是后台配置的每月赠送量，
  由 `grant_monthly_if_due` 惰性发放（距上次 ≥30 天即补发），
  语义是「每月补贴」——发放后进入余额，不会月底清零。

单位：积分（credit）。1 积分 = 1000 token（基础倍率 1.0），
不同模型通过 `ModelConfig.credit_multiplier` 调整倍率。

对应 docs/01-PRD.md §1.4 / §4.6 与 docs/03-数据模型.md §4.4。
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from enum import Enum

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.response import QuotaExceededError
from app.models.billing import QuotaLedger
from app.models.tenant import Tenant, User

# 计费单位：每 1000 token 折算 1 积分，倍率以 0.01 为精度
TOKENS_PER_UNIT = 1000
MULTIPLIER_SCALE = 100
# 缓存命中的输入按 0.1 折算
CACHED_DISCOUNT = 0.1
# 月度免费积分的发放周期：30 天
MONTHLY_GRANT_INTERVAL = timedelta(days=30)

# 允许的流水来源（写入前校验，防止拼写错误产生不可归类的账目）
ALLOWED_CHANGE_TYPES = frozenset(
    {
        "grant",  # 后台手动发放
        "consume",  # 对话消耗
        "refund",  # 退款回冲
        "expire",  # 过期作废（预留）
        "adjust",  # 调整（可正可负）
        "package",  # 购买套餐到账
        "invite",  # 邀请奖励
        "redeem",  # 兑换码兑换
        "monthly",  # 月度免费积分
    }
)


class BillingMode(str, Enum):
    """本次调用的计费方式。"""

    PLATFORM = "platform"  # 平台 Key 池 → 扣积分
    BYOK = "byok"  # 自带 Key → 不扣积分，仅记账


def _now() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


def calc_cost(tokens_input: int, tokens_output: int, tokens_cached: int, multiplier: int) -> int:
    """计算本次调用消耗的积分。

    cost = ceil((billable_input + output) / 1000 * 倍率)
    billable_input = input - cached * 0.9   # 缓存命中部分按 0.1 折算

    multiplier 以 0.01 为单位（100 = 1.0x）。
    """
    billable_input = tokens_input - int(tokens_cached * (1 - CACHED_DISCOUNT))
    total = max(0, billable_input) + tokens_output
    if total <= 0:
        return 0
    ratio = multiplier / MULTIPLIER_SCALE
    cost = total / TOKENS_PER_UNIT * ratio
    return int(-(-cost // 1))  # 向上取整


class QuotaService:
    """积分服务（按用户记账）。"""

    def __init__(self, session: AsyncSession) -> None:
        self._session = session

    # ---------- 对外：预检 / 扣减 / 发放 ----------

    async def precheck(
        self,
        tenant: Tenant,
        *,
        user_id: int,
        estimated_credits: int,
        billing: BillingMode = BillingMode.PLATFORM,
    ) -> None:
        """额度预检。

        - BYOK：不消耗平台积分，直接放行
        - PLATFORM：积分不足直接抛错，绝不透支

        参数单位是**积分**，不是 token——调用方必须先按模型倍率换算。
        """
        if billing == BillingMode.BYOK:
            return

        balance = await self._get_balance(user_id)
        if balance < estimated_credits:
            raise QuotaExceededError(
                "积分不足",
                balance=balance,
                required_estimate=estimated_credits,
            )

    async def consume(
        self,
        tenant: Tenant,
        *,
        user_id: int,
        amount: int,
        billing: BillingMode = BillingMode.PLATFORM,
        ref_type: str | None = None,
        ref_id: str | None = None,
        remark: str | None = None,
    ) -> int:
        """扣减积分并记流水，返回扣减后余额。

        - BYOK：不扣积分，返回当前余额（用量仍由 UsageLog 记录）
        - PLATFORM：不允许透支，余额不足时抛错而不是扣成负数

        并发安全：先用行锁锁住该用户，再读余额、写流水。
        余额是「最后一条流水的 balance_after」，两个请求若同时读到同一余额，
        会各写一条流水且都通过余额校验——实际只扣了一次，等效超支。
        MySQL 下 `SELECT ... FOR UPDATE` 会把同一用户的扣费串行化；
        SQLite 不支持行锁，但其写事务本身是串行的，行为等价。
        """
        if billing == BillingMode.BYOK:
            return await self._get_balance(user_id)

        await self._lock_user(user_id)

        balance = await self._get_balance(user_id)
        if balance < amount:
            raise QuotaExceededError("积分不足", balance=balance, required_estimate=amount)

        new_balance = balance - amount
        await self._append_ledger(
            tenant_id=tenant.id,
            user_id=user_id,
            change_type="consume",
            amount=-amount,
            balance_after=new_balance,
            ref_type=ref_type,
            ref_id=ref_id,
            remark=remark,
        )
        return new_balance

    async def grant(
        self,
        tenant: Tenant,
        *,
        user_id: int,
        amount: int,
        change_type: str = "grant",
        ref_type: str | None = None,
        ref_id: str | None = None,
        remark: str | None = None,
    ) -> int:
        """发放积分，返回发放后余额。"""
        if change_type not in ALLOWED_CHANGE_TYPES:
            raise ValueError(f"非法的流水类型: {change_type}")
        if amount <= 0:
            raise ValueError("发放积分必须为正数")

        await self._lock_user(user_id)

        balance = await self._get_balance(user_id)
        new_balance = balance + amount
        await self._append_ledger(
            tenant_id=tenant.id,
            user_id=user_id,
            change_type=change_type,
            amount=amount,
            balance_after=new_balance,
            ref_type=ref_type,
            ref_id=ref_id,
            remark=remark,
        )
        return new_balance

    async def get_balance(self, user_id: int) -> int:
        return await self._get_balance(user_id)

    # ---------- 月度免费积分 ----------

    async def grant_monthly_if_due(self, user: User) -> int | None:
        """惰性发放月度免费积分，返回本次发放量（无需发放返回 None）。

        规则（对齐旧版已验证逻辑）：
        - `quota_monthly <= 0` 视为不发放（0 = 未配置，不是「无限」）
        - 从未发放过，或距上次 ≥30 天，才发
        - 发放后写 `last_credit_grant_at`

        为什么是惰性而不是定时任务：
        个人用户不一定每月登录，定时任务要扫全表；而「用户下次来时补发」
        与定时效果等价，且零运维成本。
        """
        monthly = user.quota_monthly or 0
        if monthly <= 0:
            return None

        now = _now()
        last = user.last_credit_grant_at
        if last is not None and now - last < MONTHLY_GRANT_INTERVAL:
            return None

        # 并发保护：多端同时打开会并发调用本方法，两个请求都读到
        # 「上次发放是 30 天前」就会各发一次。锁住用户行串行化即可——
        # 不能用「年月」做幂等键：月度积分是「补贴累加」语义，
        # 用户可能因跨月登录而合法地补发多次（测试里就有这个场景）。
        await self._lock_user(user.id)

        # 拿到锁后重新读一次，避免等锁期间别的请求已经发过
        await self._session.refresh(user)
        last = user.last_credit_grant_at
        if last is not None and _now() - last < MONTHLY_GRANT_INTERVAL:
            return None

        balance = await self._get_balance(user.id)
        new_balance = balance + monthly
        await self._append_ledger(
            tenant_id=user.tenant_id,
            user_id=user.id,
            change_type="monthly",
            amount=monthly,
            balance_after=new_balance,
            ref_type="monthly",
            ref_id=_now().strftime("%Y%m"),
            remark="月度免费积分",
        )
        user.last_credit_grant_at = _now()
        await self._session.flush()
        return monthly

    # ---------- 流水查询 ----------

    async def list_ledger(
        self,
        user_id: int,
        *,
        limit: int = 50,
        offset: int = 0,
    ) -> list[QuotaLedger]:
        """按时间倒序取用户流水。"""
        stmt = (
            select(QuotaLedger)
            .where(QuotaLedger.user_id == user_id)
            .order_by(QuotaLedger.id.desc())
            .limit(limit)
            .offset(offset)
        )
        return list((await self._session.execute(stmt)).scalars().all())

    # ---------- 内部 ----------

    async def _lock_user(self, user_id: int) -> None:
        """锁住用户行，把该用户的账务写操作串行化。

        MySQL 下 `FOR UPDATE` 加行锁；SQLite 不支持该语法，
        SQLAlchemy 的 sqlite 方言会自动忽略 with_for_update，
        而 SQLite 的写事务本身就是全库串行的，行为等价。
        """
        await self._session.execute(
            select(User.id).where(User.id == user_id).with_for_update()
        )

    async def _get_balance(self, user_id: int) -> int:
        """余额 = 该用户最近一条流水的 balance_after。"""
        stmt = (
            select(QuotaLedger.balance_after)
            .where(QuotaLedger.user_id == user_id)
            .order_by(QuotaLedger.id.desc())
            .limit(1)
        )
        result = await self._session.execute(stmt)
        value = result.scalars().first()
        return int(value) if value is not None else 0

    async def _append_ledger(
        self,
        *,
        tenant_id: int,
        user_id: int,
        change_type: str,
        amount: int,
        balance_after: int,
        ref_type: str | None,
        ref_id: str | None,
        remark: str | None,
    ) -> None:
        ledger = QuotaLedger(
            tenant_id=tenant_id,
            user_id=user_id,
            change_type=change_type,
            amount=amount,
            balance_after=balance_after,
            ref_type=ref_type,
            ref_id=ref_id,
            remark=remark,
            created_at=_now(),
        )
        self._session.add(ledger)
        await self._session.flush()
