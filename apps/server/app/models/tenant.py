"""租户（工作区）与用户模型。

C 端产品形态：一个用户一个工作区，不存在多成员协作，因此没有席位概念。
`type` 仅作历史数据区分，业务上恒为 personal。
"""

from __future__ import annotations

from datetime import datetime
from enum import Enum as PyEnum

from sqlalchemy import (
    BigInteger,
    Boolean,
    DateTime,
    Enum,
    Integer,
    String,
    UniqueConstraint,
    func,
)
from sqlalchemy.orm import Mapped, mapped_column

from app.core.database import Base
from app.models.base import TenantMixin, TimestampMixin

# SQLite 不支持 BIGINT 自增主键，用 Integer 变体保证测试可跑
BigIntPK = BigInteger().with_variant(Integer, "sqlite")


class TenantType(str, PyEnum):
    """租户类型。"""

    PERSONAL = "personal"  # C 端个人
    TEAM = "team"  # B 端团队


class TenantStatus(str, PyEnum):
    ACTIVE = "active"
    SUSPENDED = "suspended"


class UserRole(str, PyEnum):
    OWNER = "owner"
    ADMIN = "admin"
    MEMBER = "member"


class Tenant(Base, TimestampMixin):
    """租户（工作区）。"""

    __tablename__ = "tenants"

    id: Mapped[int] = mapped_column(BigIntPK, primary_key=True, autoincrement=True)
    name: Mapped[str] = mapped_column(String(100), nullable=False, comment="租户名称")
    slug: Mapped[str] = mapped_column(
        String(50), nullable=False, unique=True, index=True, comment="租户标识（登录路由）"
    )
    type: Mapped[TenantType] = mapped_column(
        Enum(TenantType, native_enum=False, length=20),
        nullable=False,
        default=TenantType.TEAM,
        comment="personal=C端个人, team=B端团队",
    )
    status: Mapped[TenantStatus] = mapped_column(
        Enum(TenantStatus, native_enum=False, length=20),
        nullable=False,
        default=TenantStatus.ACTIVE,
    )
    license_type: Mapped[str] = mapped_column(
        String(30), nullable=False, default="free", comment="授权类型"
    )
    license_expire_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)

    def __repr__(self) -> str:  # pragma: no cover
        return f"<Tenant id={self.id} slug={self.slug} type={self.type}>"


class User(Base, TenantMixin, TimestampMixin):
    """成员。username 在租户内唯一。"""

    __tablename__ = "users"
    __table_args__ = (
        UniqueConstraint("tenant_id", "username", name="uq_users_tenant_username"),
    )

    id: Mapped[int] = mapped_column(BigIntPK, primary_key=True, autoincrement=True)
    username: Mapped[str] = mapped_column(String(50), nullable=False, index=True)
    email: Mapped[str | None] = mapped_column(String(100), nullable=True)
    phone: Mapped[str | None] = mapped_column(String(20), nullable=True)
    password_hash: Mapped[str] = mapped_column(String(255), nullable=False)
    display_name: Mapped[str] = mapped_column(String(50), nullable=False, default="")
    avatar: Mapped[str | None] = mapped_column(String(255), nullable=True)
    role: Mapped[UserRole] = mapped_column(
        Enum(UserRole, native_enum=False, length=20), nullable=False, default=UserRole.MEMBER
    )
    status: Mapped[str] = mapped_column(String(20), nullable=False, default="active")
    is_platform_admin: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, comment="是否平台运营管理员（跨租户）"
    )
    quota_monthly: Mapped[int] = mapped_column(
        BigInteger, nullable=False, default=0, comment="每月免费积分（0=不发放）"
    )
    last_credit_grant_at: Mapped[datetime | None] = mapped_column(
        DateTime, nullable=True, comment="上次发放月度免费积分的时间（惰性发放用）"
    )
    last_login_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    deleted_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)

    def __repr__(self) -> str:  # pragma: no cover
        return f"<User id={self.id} tenant={self.tenant_id} username={self.username}>"


class DeviceCodeStatus(str, PyEnum):
    """设备授权码状态（RFC 8628）。"""

    PENDING = "pending"  # 已签发，等待用户在浏览器确认
    APPROVED = "approved"  # 用户已确认，等待客户端换取令牌
    DENIED = "denied"  # 用户拒绝
    CONSUMED = "consumed"  # 令牌已发放，不可重复使用


class DeviceCode(Base, TimestampMixin):
    """设备授权码（桌面端 / CLI 的浏览器授权登录）。

    流程（RFC 8628）：
    1. 客户端 POST /auth/device/code 拿到 device_code + user_code
    2. 用户在浏览器打开 verification_uri，登录后输入 user_code 并确认
    3. 客户端轮询 POST /auth/device/token 换取 access_token

    安全取舍：
    - device_code 是高熵随机串，**只存哈希**（与登录令牌同理，库被读走也无法冒用）
    - user_code 需要用户肉眼输入，只能存明文以便反查，靠短有效期 + 次数限制防护
    - tenant_id / user_id 在确认前为空，因此不继承 TenantMixin
    """

    __tablename__ = "device_codes"

    id: Mapped[int] = mapped_column(BigIntPK, primary_key=True, autoincrement=True)
    device_code_hash: Mapped[str] = mapped_column(
        String(64), nullable=False, unique=True, index=True, comment="device_code 的 SHA-256"
    )
    user_code: Mapped[str] = mapped_column(
        String(16), nullable=False, unique=True, index=True, comment="用户输入的短码"
    )
    status: Mapped[DeviceCodeStatus] = mapped_column(
        Enum(DeviceCodeStatus, native_enum=False, length=20),
        nullable=False,
        default=DeviceCodeStatus.PENDING,
    )
    # 确认后才写入
    user_id: Mapped[int | None] = mapped_column(BigInteger, nullable=True, index=True)
    tenant_id: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    client_name: Mapped[str] = mapped_column(
        String(100), nullable=False, default="", comment="发起授权的客户端名（展示给用户）"
    )
    ip: Mapped[str | None] = mapped_column(String(45), nullable=True)
    user_agent: Mapped[str | None] = mapped_column(String(255), nullable=True)
    interval_seconds: Mapped[int] = mapped_column(
        Integer, nullable=False, default=5, comment="建议轮询间隔"
    )
    expires_at: Mapped[datetime] = mapped_column(DateTime, nullable=False)
    last_polled_at: Mapped[datetime | None] = mapped_column(
        DateTime, nullable=True, comment="上次轮询时间（slow_down 判定）"
    )
    approved_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    consumed_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)


class UserSession(Base, TenantMixin):
    """登录会话（支持强制下线）。"""

    __tablename__ = "user_sessions"

    id: Mapped[int] = mapped_column(BigIntPK, primary_key=True, autoincrement=True)
    user_id: Mapped[int] = mapped_column(BigInteger, nullable=False, index=True)
    token_hash: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
    ip: Mapped[str | None] = mapped_column(String(45), nullable=True)
    user_agent: Mapped[str | None] = mapped_column(String(255), nullable=True)
    expires_at: Mapped[datetime] = mapped_column(DateTime, nullable=False)
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime, nullable=False, server_default=func.now()
    )
