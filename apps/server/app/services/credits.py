"""邀请与兑换码服务。

两块能力共用「发放积分」这条链路，但触发方式不同：

- **邀请**：注册时填邀请码 → 落一条 InviteRelation（pending）
  → 被邀请人首次消费成功后，给邀请人发奖励（防止注册刷量）
- **兑换码**：管理员批量生成 → 用户输入 → 原子校验次数与重复使用 → 发积分

两者的积分都通过 QuotaService.grant 写入用户账本，change_type 分别为
invite / redeem，便于对账时区分来源。
"""

from __future__ import annotations

import logging
import secrets
from datetime import datetime, timezone

from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.response import BadRequestError, NotFoundError
from app.models.billing import InviteRelation, RedemptionCode, RedemptionCodeUse
from app.models.tenant import Tenant, User
from app.services.quota import QuotaService
from app.utils.invite import decode_invite_code

logger = logging.getLogger(__name__)

# 兑换码字符表：去掉 0/O/I/1/L 等易混淆字符
_CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ"
_CODE_LEN = 16

# 邀请奖励额度（注册后首次消费成功才发）
INVITE_REWARD_CREDITS = 500
INVITED_BONUS_CREDITS = 200


def _now() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


def generate_redeem_code() -> str:
    """生成 16 位兑换码（用 secrets，不用 random）。"""
    return "".join(secrets.choice(_CODE_ALPHABET) for _ in range(_CODE_LEN))


class InviteService:
    """邀请关系与奖励。"""

    def __init__(self, session: AsyncSession) -> None:
        self._session = session

    async def bind_inviter(self, *, new_user: User, invite_code: str) -> InviteRelation | None:
        """注册时绑定邀请关系。

        校验顺序（先便宜后昂贵，且都不抛错——邀请码无效不该阻断注册）：
        1. 码能否解码
        2. 邀请人是否存在且有效
        3. 不能邀请自己
        4. 该被邀请人是否已有关系（唯一约束兜底）
        """
        inviter_id = decode_invite_code(invite_code)
        if inviter_id is None:
            logger.info("邀请码格式非法，忽略: %s", invite_code)
            return None
        if inviter_id == new_user.id:
            return None

        inviter = (
            await self._session.execute(
                select(User).where(User.id == inviter_id, User.deleted_at.is_(None))
            )
        ).scalars().first()
        if inviter is None or inviter.status != "active":
            logger.info("邀请人不存在或已禁用，忽略: %s", inviter_id)
            return None

        existing = (
            await self._session.execute(
                select(InviteRelation).where(InviteRelation.invited_user_id == new_user.id)
            )
        ).scalars().first()
        if existing is not None:
            return existing

        relation = InviteRelation(
            tenant_id=new_user.tenant_id,
            inviter_user_id=inviter_id,
            invited_user_id=new_user.id,
            status="pending",
            credits_granted=0,
            created_at=_now(),
        )
        self._session.add(relation)
        await self._session.flush()
        return relation

    async def reward_on_first_consume(self, invited_user: User) -> None:
        """被邀请人首次消费成功后发放奖励（幂等：只有 pending 才会处理）。

        失败不向上抛：奖励是附加权益，不能影响对话主流程；
        但必须写日志，否则「邀请没到账」会变成无据可查的黑洞。
        """
        try:
            relation = (
                await self._session.execute(
                    select(InviteRelation).where(
                        InviteRelation.invited_user_id == invited_user.id,
                        InviteRelation.status == "pending",
                    )
                )
            ).scalars().first()
            if relation is None:
                return

            inviter = (
                await self._session.execute(
                    select(User).where(User.id == relation.inviter_user_id)
                )
            ).scalars().first()
            if inviter is None:
                relation.status = "expired"
                await self._session.flush()
                return

            inviter_tenant = (
                await self._session.execute(
                    select(Tenant).where(Tenant.id == inviter.tenant_id)
                )
            ).scalars().first()
            if inviter_tenant is None:
                relation.status = "expired"
                await self._session.flush()
                return

            quota = QuotaService(self._session)
            total = 0
            if INVITE_REWARD_CREDITS > 0:
                await quota.grant(
                    inviter_tenant,
                    user_id=inviter.id,
                    amount=INVITE_REWARD_CREDITS,
                    change_type="invite",
                    ref_type="invite",
                    ref_id=str(invited_user.id),
                    remark=f"邀请好友消费奖励: {invited_user.username}",
                )
                total += INVITE_REWARD_CREDITS

            if INVITED_BONUS_CREDITS > 0:
                invited_tenant = (
                    await self._session.execute(
                        select(Tenant).where(Tenant.id == invited_user.tenant_id)
                    )
                ).scalars().first()
                if invited_tenant is not None:
                    await quota.grant(
                        invited_tenant,
                        user_id=invited_user.id,
                        amount=INVITED_BONUS_CREDITS,
                        change_type="invite",
                        ref_type="invite",
                        ref_id=str(inviter.id),
                        remark="被邀请消费奖励",
                    )
                    total += INVITED_BONUS_CREDITS

            relation.status = "rewarded"
            relation.credits_granted = total
            relation.rewarded_at = _now()
            await self._session.flush()
        except Exception:  # noqa: BLE001
            logger.exception("邀请奖励发放失败 invited_user=%s", invited_user.id)


class RedemptionService:
    """兑换码兑换。"""

    def __init__(self, session: AsyncSession) -> None:
        self._session = session

    async def redeem(self, *, user: User, tenant: Tenant, code: str) -> int:
        """兑换并返回本次到账积分。

        并发安全：用 `UPDATE ... WHERE used_count < max_uses` 原子自增，
        靠 rowcount 判断是否抢到名额，避免「两个人同时兑最后一张」。
        """
        normalized = code.strip().upper()
        if not normalized:
            raise BadRequestError("请输入兑换码")

        row = (
            await self._session.execute(
                select(RedemptionCode).where(RedemptionCode.code == normalized)
            )
        ).scalars().first()
        if row is None:
            raise NotFoundError("兑换码不存在")

        if row.expires_at is not None and row.expires_at < _now():
            raise BadRequestError("兑换码已过期")

        # 同一用户不能重复兑换同一个码（先查，靠唯一约束兜底并发）
        used = (
            await self._session.execute(
                select(RedemptionCodeUse).where(
                    RedemptionCodeUse.code_id == row.id,
                    RedemptionCodeUse.user_id == user.id,
                )
            )
        ).scalars().first()
        if used is not None:
            raise BadRequestError("你已兑换过该兑换码")

        result = await self._session.execute(
            update(RedemptionCode)
            .where(
                RedemptionCode.id == row.id,
                RedemptionCode.used_count < RedemptionCode.max_uses,
            )
            .values(used_count=RedemptionCode.used_count + 1)
        )
        if result.rowcount == 0:
            raise BadRequestError("兑换码已被领完")

        quota = QuotaService(self._session)
        await quota.grant(
            tenant,
            user_id=user.id,
            amount=row.credits,
            change_type="redeem",
            ref_type="redemption",
            ref_id=row.code,
            remark=f"兑换码 {row.code}",
        )

        self._session.add(
            RedemptionCodeUse(
                tenant_id=user.tenant_id,
                code_id=row.id,
                user_id=user.id,
                credits=row.credits,
                created_at=_now(),
            )
        )
        await self._session.flush()
        return row.credits
