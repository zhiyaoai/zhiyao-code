"""平台与租户级系统设置（配置化外部服务）。

设计意图：支付、短信、SSO 这类外部服务的凭证不写死在环境变量里，
而是由管理员在后台配置，加密存库。未配置时各服务走沙箱/模拟通道，
配置后自动切换为真实网关，无需改代码或重启。

安全红线：
- 所有 secret 字段使用 Fernet 加密存储
- 接口只返回是否已配置 + 非敏感字段，永不返回 secret 明文
"""

from __future__ import annotations

from datetime import datetime

from sqlalchemy import Boolean, DateTime, Enum, Integer, JSON, String, Text, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from app.core.database import Base
from app.models.base import TenantMixin
from app.models.tenant import BigIntPK


class SystemSetting(Base, TenantMixin):
    """键值型系统设置（租户级）。

    值统一存 JSON，敏感字段在写入前由业务层加密。
    """

    __tablename__ = "system_settings"
    __table_args__ = (
        UniqueConstraint("tenant_id", "category", "key", name="uq_system_settings"),
    )

    id: Mapped[int] = mapped_column(BigIntPK, primary_key=True, autoincrement=True)
    category: Mapped[str] = mapped_column(
        String(50), nullable=False, index=True, comment="payment / sms / sso / general"
    )
    key: Mapped[str] = mapped_column(String(100), nullable=False)
    value: Mapped[dict] = mapped_column(JSON, nullable=False, default=dict)
    is_secret: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, comment="为真时 value 内敏感字段已加密"
    )
    enabled: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime, nullable=False)
    updated_by: Mapped[int | None] = mapped_column(Integer, nullable=True)


class PaymentConfig(Base, TenantMixin):
    """支付渠道配置。

    provider=wechat / alipay / sandbox
    未启用任何真实渠道时，订单走沙箱通道（不产生真实扣款）。
    """

    __tablename__ = "payment_configs"
    __table_args__ = (
        UniqueConstraint("tenant_id", "provider", name="uq_payment_configs_provider"),
    )

    id: Mapped[int] = mapped_column(BigIntPK, primary_key=True, autoincrement=True)
    provider: Mapped[str] = mapped_column(
        Enum("wechat", "alipay", "sandbox", native_enum=False, length=20), nullable=False
    )
    enabled: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)

    # 微信：app_id / mch_id；支付宝：app_id / pid
    app_id: Mapped[str | None] = mapped_column(String(128), nullable=True)
    merchant_id: Mapped[str | None] = mapped_column(String(128), nullable=True)
    # API 密钥（微信 v2 key / 支付宝应用私钥），Fernet 加密
    secret_cipher: Mapped[str | None] = mapped_column(Text, nullable=True)
    # 证书序列号 / 公钥等附加参数
    extra: Mapped[dict] = mapped_column(JSON, nullable=False, default=dict)
    notify_url: Mapped[str | None] = mapped_column(String(255), nullable=True)
    updated_at: Mapped[datetime] = mapped_column(DateTime, nullable=False)


class SmsConfig(Base, TenantMixin):
    """短信服务商配置。

    provider=aliyun / tencent / mock
    未配置真实服务商时，验证码写入日志并在响应中回显（仅开发环境）。
    """

    __tablename__ = "sms_configs"
    __table_args__ = (
        UniqueConstraint("tenant_id", "provider", name="uq_sms_configs_provider"),
    )

    id: Mapped[int] = mapped_column(BigIntPK, primary_key=True, autoincrement=True)
    provider: Mapped[str] = mapped_column(
        Enum("aliyun", "tencent", "mock", native_enum=False, length=20), nullable=False
    )
    enabled: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)

    access_key_id: Mapped[str | None] = mapped_column(String(128), nullable=True)
    access_key_secret_cipher: Mapped[str | None] = mapped_column(Text, nullable=True)
    sign_name: Mapped[str | None] = mapped_column(String(100), nullable=True)
    template_code: Mapped[str | None] = mapped_column(String(100), nullable=True)
    updated_at: Mapped[datetime] = mapped_column(DateTime, nullable=False)


class SsoConfig(Base, TenantMixin):
    """SSO / LDAP 配置。

    type=ldap / oidc
    """

    __tablename__ = "sso_configs"
    __table_args__ = (
        UniqueConstraint("tenant_id", "type", name="uq_sso_configs_type"),
    )

    id: Mapped[int] = mapped_column(BigIntPK, primary_key=True, autoincrement=True)
    type: Mapped[str] = mapped_column(
        Enum("ldap", "oidc", native_enum=False, length=20), nullable=False
    )
    enabled: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)

    # LDAP: server_url / base_dn / bind_dn；OIDC: issuer / client_id
    config: Mapped[dict] = mapped_column(JSON, nullable=False, default=dict)
    # bind 密码 / client_secret
    secret_cipher: Mapped[str | None] = mapped_column(Text, nullable=True)
    updated_at: Mapped[datetime] = mapped_column(DateTime, nullable=False)


class SmsCode(Base, TenantMixin):
    """短信验证码（注册与找回密码）。"""

    __tablename__ = "sms_codes"

    id: Mapped[int] = mapped_column(BigIntPK, primary_key=True, autoincrement=True)
    phone: Mapped[str] = mapped_column(String(20), nullable=False, index=True)
    code_hash: Mapped[str] = mapped_column(String(64), nullable=False, comment="不存明文")
    scene: Mapped[str] = mapped_column(
        Enum("register", "reset", native_enum=False, length=20), nullable=False
    )
    used: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    attempts: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    expires_at: Mapped[datetime] = mapped_column(DateTime, nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, index=True)
