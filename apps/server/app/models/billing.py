"""额度、用量、订阅与订单模型。

C 端生命线：额度预检 + 原子扣减 + 不透支。
"""

from __future__ import annotations

from datetime import datetime

from sqlalchemy import (
    BigInteger,
    Boolean,
    DateTime,
    Enum,
    Integer,
    JSON,
    String,
    Text,
    UniqueConstraint,
)
from sqlalchemy.orm import Mapped, mapped_column

from app.core.database import Base
from app.models.base import TenantMixin, TimestampMixin
from app.models.tenant import BigIntPK


class UsageLog(Base, TenantMixin):
    """用量日志（每次模型调用的成本归因）。"""

    __tablename__ = "usage_logs"

    id: Mapped[int] = mapped_column(BigIntPK, primary_key=True, autoincrement=True)
    user_id: Mapped[int] = mapped_column(BigInteger, nullable=False, index=True)
    conversation_id: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    model_config_id: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    tokens_input: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    tokens_output: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    tokens_cached: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    cost_credits: Mapped[int] = mapped_column(BigInteger, nullable=False, default=0)
    source: Mapped[str] = mapped_column(
        Enum("chat", "completion", "subagent", native_enum=False, length=20),
        nullable=False,
        default="chat",
    )
    created_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, index=True)


class QuotaLedger(Base, TenantMixin):
    """积分流水（钱，必须可追溯）。

    **C 端口径：账本按用户记账**。
    余额 = 该用户最近一条流水的 balance_after；tenant_id 仅用于隔离与统计，
    不参与余额计算。这样每个用户有独立钱包，符合 C 端语义，
    也避免「同租户成员互相吃掉对方额度」。

    change_type 取值（用 String 而不是 Enum：新增来源不需要改表结构，
    SQLite 的 Enum 会生成 CHECK 约束，加值必须重建表）：
    - grant      后台手动发放
    - consume    对话消耗
    - refund     退款回冲
    - expire     过期作废（预留）
    - adjust     调整（可正可负）
    - package    购买套餐到账
    - invite     邀请奖励
    - redeem     兑换码兑换
    - monthly    月度免费积分发放
    """

    __tablename__ = "quota_ledger"

    id: Mapped[int] = mapped_column(BigIntPK, primary_key=True, autoincrement=True)
    user_id: Mapped[int] = mapped_column(BigInteger, nullable=False, index=True, comment="记账主体")
    change_type: Mapped[str] = mapped_column(String(20), nullable=False)
    amount: Mapped[int] = mapped_column(
        BigInteger, nullable=False, comment="变动量，正数增加负数消耗"
    )
    balance_after: Mapped[int] = mapped_column(BigInteger, nullable=False)
    ref_type: Mapped[str | None] = mapped_column(String(50), nullable=True)
    ref_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
    remark: Mapped[str | None] = mapped_column(String(255), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, index=True)


class Plan(Base):
    """套餐定义（平台级配置，无 tenant_id）。"""

    __tablename__ = "plans"

    id: Mapped[int] = mapped_column(BigIntPK, primary_key=True, autoincrement=True)
    code: Mapped[str] = mapped_column(String(50), nullable=False, unique=True)
    name: Mapped[str] = mapped_column(String(100), nullable=False)
    price_cents: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    currency: Mapped[str] = mapped_column(String(10), nullable=False, default="CNY")
    period: Mapped[str] = mapped_column(
        Enum("month", "year", "once", native_enum=False, length=10), nullable=False, default="month"
    )
    # 套餐包含的积分（1 积分 = 1000 token，基础倍率下）
    quota_credits: Mapped[int] = mapped_column(BigInteger, nullable=False, default=0)
    features: Mapped[dict] = mapped_column(JSON, nullable=False, default=dict)
    is_active: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    sort_order: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    created_at: Mapped[datetime] = mapped_column(DateTime, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime, nullable=False)


class Subscription(Base, TenantMixin, TimestampMixin):
    """订阅（C 端）。"""

    __tablename__ = "subscriptions"

    id: Mapped[int] = mapped_column(BigIntPK, primary_key=True, autoincrement=True)
    plan_id: Mapped[int] = mapped_column(BigInteger, nullable=False, index=True)
    status: Mapped[str] = mapped_column(
        Enum("active", "past_due", "canceled", "expired", native_enum=False, length=20),
        nullable=False,
        default="active",
    )
    current_period_start: Mapped[datetime] = mapped_column(DateTime, nullable=False)
    current_period_end: Mapped[datetime] = mapped_column(DateTime, nullable=False)
    cancel_at_period_end: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)


class Order(Base, TenantMixin, TimestampMixin):
    """订单（C 端）。"""

    __tablename__ = "orders"

    id: Mapped[int] = mapped_column(BigIntPK, primary_key=True, autoincrement=True)
    order_no: Mapped[str] = mapped_column(String(64), nullable=False, unique=True, index=True)
    user_id: Mapped[int] = mapped_column(BigInteger, nullable=False)
    plan_id: Mapped[int] = mapped_column(BigInteger, nullable=False)
    amount_cents: Mapped[int] = mapped_column(Integer, nullable=False)
    currency: Mapped[str] = mapped_column(String(10), nullable=False, default="CNY")
    status: Mapped[str] = mapped_column(
        Enum("pending", "paid", "refunded", "failed", "closed", native_enum=False, length=20),
        nullable=False,
        default="pending",
    )
    pay_channel: Mapped[str | None] = mapped_column(
        Enum("wechat", "alipay", "stripe", "manual", native_enum=False, length=20), nullable=True
    )
    pay_trade_no: Mapped[str | None] = mapped_column(String(128), nullable=True)
    paid_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    refunded_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)


class CreditPackage(Base, TenantMixin):
    """积分包（C 端可单独购买的一档积分）。

    与 Plan 的区别：Plan 是「订阅/套餐」（可能含席位、周期），
    CreditPackage 是纯积分商品（一次购买一笔积分，可带赠送）。

    定价与积分都在后台配置；status 控制上下架。
    """

    __tablename__ = "credit_packages"

    id: Mapped[int] = mapped_column(BigIntPK, primary_key=True, autoincrement=True)
    name: Mapped[str] = mapped_column(String(100), nullable=False)
    credits: Mapped[int] = mapped_column(BigInteger, nullable=False, comment="基础积分")
    bonus: Mapped[int] = mapped_column(BigInteger, nullable=False, default=0, comment="赠送积分")
    price_cents: Mapped[int] = mapped_column(Integer, nullable=False)
    currency: Mapped[str] = mapped_column(String(10), nullable=False, default="CNY")
    status: Mapped[str] = mapped_column(
        String(20), nullable=False, default="active", comment="active/disabled"
    )
    sort_order: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    created_at: Mapped[datetime] = mapped_column(DateTime, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime, nullable=False)


class InviteRelation(Base, TenantMixin):
    """邀请关系（一被邀请人一条）。

    邀请码不落库：由 user_id 用 base32 变体编解码得到（见 utils/invite.py），
    因此本表只记录「谁邀请了谁」以及奖励是否已发。
    """

    __tablename__ = "invite_relations"
    __table_args__ = (
        UniqueConstraint("invited_user_id", name="uq_invite_invited"),
    )

    id: Mapped[int] = mapped_column(BigIntPK, primary_key=True, autoincrement=True)
    inviter_user_id: Mapped[int] = mapped_column(BigInteger, nullable=False, index=True)
    invited_user_id: Mapped[int] = mapped_column(BigInteger, nullable=False)
    status: Mapped[str] = mapped_column(
        String(20), nullable=False, default="pending", comment="pending/rewarded/expired"
    )
    credits_granted: Mapped[int] = mapped_column(BigInteger, nullable=False, default=0)
    rewarded_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, nullable=False)


class RedemptionCode(Base, TenantMixin):
    """兑换码（一批一个 batch_id，限次使用）。"""

    __tablename__ = "redemption_codes"

    id: Mapped[int] = mapped_column(BigIntPK, primary_key=True, autoincrement=True)
    code: Mapped[str] = mapped_column(String(32), nullable=False, unique=True, index=True)
    credits: Mapped[int] = mapped_column(BigInteger, nullable=False)
    batch_id: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
    max_uses: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    used_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    expires_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    remark: Mapped[str | None] = mapped_column(String(255), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, nullable=False)


class RedemptionCodeUse(Base, TenantMixin):
    """兑换码使用记录（唯一约束防同一用户重复兑换同一码）。"""

    __tablename__ = "redemption_code_uses"
    __table_args__ = (
        UniqueConstraint("code_id", "user_id", name="uq_redeem_code_user"),
    )

    id: Mapped[int] = mapped_column(BigIntPK, primary_key=True, autoincrement=True)
    code_id: Mapped[int] = mapped_column(BigInteger, nullable=False, index=True)
    user_id: Mapped[int] = mapped_column(BigInteger, nullable=False)
    credits: Mapped[int] = mapped_column(BigInteger, nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime, nullable=False)


class AuditLog(Base, TenantMixin):
    """审计日志。"""

    __tablename__ = "audit_logs"

    id: Mapped[int] = mapped_column(BigIntPK, primary_key=True, autoincrement=True)
    user_id: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    action: Mapped[str] = mapped_column(String(100), nullable=False, index=True)
    target_type: Mapped[str | None] = mapped_column(String(50), nullable=True)
    target_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
    before_value: Mapped[dict | None] = mapped_column(JSON, nullable=True)
    after_value: Mapped[dict | None] = mapped_column(JSON, nullable=True)
    ip: Mapped[str | None] = mapped_column(String(45), nullable=True)
    user_agent: Mapped[str | None] = mapped_column(String(255), nullable=True)
    result: Mapped[str] = mapped_column(
        Enum("success", "failed", native_enum=False, length=20), nullable=False, default="success"
    )
    error_message: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, index=True)
