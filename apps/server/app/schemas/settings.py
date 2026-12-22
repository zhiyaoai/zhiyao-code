"""系统设置的请求模型（支付 / 短信 / SSO）。"""

from __future__ import annotations

from pydantic import BaseModel, Field


class PaymentConfigRequest(BaseModel):
    """支付渠道配置。secret 留空表示不修改已存密钥。"""

    enabled: bool = False
    app_id: str | None = Field(default=None, max_length=128)
    merchant_id: str | None = Field(default=None, max_length=128)
    notify_url: str | None = Field(default=None, max_length=255)
    extra: dict = Field(default_factory=dict)
    # 微信 API 密钥 / 支付宝应用私钥
    secret: str = Field(default="", max_length=4096)


class SmsConfigRequest(BaseModel):
    """短信服务商配置。"""

    enabled: bool = False
    access_key_id: str | None = Field(default=None, max_length=128)
    sign_name: str | None = Field(default=None, max_length=100)
    template_code: str | None = Field(default=None, max_length=100)
    access_key_secret: str = Field(default="", max_length=1024)


class SsoConfigRequest(BaseModel):
    """SSO 配置。config 存放非敏感参数，secret 存放密码。"""

    enabled: bool = False
    config: dict = Field(default_factory=dict)
    secret: str = Field(default="", max_length=4096)


# ==================== C 端短信注册 ====================


class SendSmsCodeRequest(BaseModel):
    """发送短信验证码。"""

    phone: str = Field(min_length=11, max_length=11, pattern=r"^1[3-9]\d{9}$")
    scene: str = Field(default="register", pattern="^(register|reset)$")


class SmsRegisterRequest(BaseModel):
    """手机号验证码注册。"""

    phone: str = Field(min_length=11, max_length=11, pattern=r"^1[3-9]\d{9}$")
    code: str = Field(min_length=6, max_length=6)
    password: str = Field(min_length=8, max_length=128)
    display_name: str = Field(default="", max_length=50)
