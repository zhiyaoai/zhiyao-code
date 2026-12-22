"""请求/响应模型。"""

from __future__ import annotations

from urllib.parse import urlparse

from typing import Literal

from pydantic import BaseModel, EmailStr, Field, field_validator

from app.utils.params import normalize_thinking_values, validate_param_path


class LoginRequest(BaseModel):
    """登录请求。"""

    username: str = Field(min_length=1, max_length=50)
    password: str = Field(min_length=1, max_length=128)
    tenant_slug: str | None = Field(default=None, max_length=50, description="C 端可省略")


class TenantBrief(BaseModel):
    id: int
    name: str
    slug: str
    type: str


class UserBrief(BaseModel):
    id: int
    username: str
    display_name: str
    role: str
    is_platform_admin: bool


class LoginResponse(BaseModel):
    access_token: str
    token_type: str = "bearer"
    expires_in: int
    user: UserBrief
    tenant: TenantBrief


class RegisterRequest(BaseModel):
    """C 端自助注册。"""

    email: EmailStr
    password: str = Field(min_length=8, max_length=128)
    display_name: str = Field(default="", max_length=50)
    invite_code: str | None = None


class ModelOut(BaseModel):
    id: int
    name: str
    provider: str
    protocol: str
    model_name: str
    capabilities: dict
    context_window: int
    credit_multiplier: int
    is_default: bool

    model_config = {"from_attributes": True}


class QuotaOut(BaseModel):
    balance: int


class ChangePasswordRequest(BaseModel):
    old_password: str = Field(min_length=1, max_length=128)
    new_password: str = Field(min_length=8, max_length=128)


# ==================== 设备授权（浏览器登录） ====================


class DeviceCodeRequest(BaseModel):
    """发起设备授权。"""

    client_name: str = Field(default="", max_length=100, description="展示给用户的客户端名")


class DeviceCodeResponse(BaseModel):
    """设备授权码。"""

    device_code: str
    user_code: str
    verification_uri: str
    verification_uri_complete: str
    expires_in: int
    interval: int


class DeviceTokenRequest(BaseModel):
    """客户端轮询换取令牌。"""

    device_code: str = Field(min_length=1, max_length=200)


class DeviceAuthorizeRequest(BaseModel):
    """用户在浏览器里确认 / 拒绝授权（需已登录）。"""

    user_code: str = Field(min_length=1, max_length=16)
    approve: bool = True


# ==================== 记忆与规则 ====================


class MemoryCreateRequest(BaseModel):
    """创建记忆条目。"""

    scope: Literal["user", "project", "rule"] = "user"
    category: Literal["preference", "fact", "habit", "rule", "note"] = "preference"
    content: str = Field(min_length=1, max_length=2000)
    project_path: str | None = Field(default=None, max_length=500)
    weight: int = Field(default=50, ge=0, le=100)


class MemoryUpdateRequest(BaseModel):
    """更新记忆（均为可选，只更新传入字段）。"""

    scope: Literal["user", "project", "rule"] | None = None
    category: Literal["preference", "fact", "habit", "rule", "note"] | None = None
    content: str | None = Field(default=None, min_length=1, max_length=2000)
    project_path: str | None = Field(default=None, max_length=500)
    weight: int | None = Field(default=None, ge=0, le=100)
    enabled: bool | None = None


# ==================== 管理端：模型与 Key ====================


def normalize_base_url(value: str) -> str:
    """规范化并校验模型 API 地址。

    只做"格式与主机名"这一层校验：拦的是缺协议、空主机、多余空格、尾部斜杠
    这类最常见的低级错误。地址本身写错（如把 localhost 拼成 localhosy）
    无法在此静态发现，会在实际调用时以连接错误暴露——见 gateway.py 的提示文案。
    """
    url = value.strip().rstrip("/")
    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise ValueError("base_url 必须是 http(s)://主机[:端口]/路径 形式的完整地址")
    return url


class ModelCreateRequest(BaseModel):
    """新增模型配置。"""

    name: str = Field(min_length=1, max_length=100)
    provider: str = Field(min_length=1, max_length=50)
    protocol: str = Field(default="openai", pattern="^(openai|anthropic|google)$")
    model_name: str = Field(min_length=1, max_length=100)
    base_url: str = Field(min_length=1, max_length=255)
    max_tokens: int = Field(default=8192, ge=1, le=200_000)
    # 存 0.00~2.00 的倍率，落库时 *100
    temperature: float = Field(default=0.7, ge=0.0, le=2.0)
    context_window: int = Field(default=128_000, ge=1)
    credit_multiplier: float = Field(default=1.0, ge=0.0, le=100.0)
    max_iterations: int = Field(default=200, ge=1, le=1000)
    thinking_param: str | None = Field(default=None, max_length=200)
    thinking_values: list[str] = Field(default_factory=list)
    capabilities: dict = Field(default_factory=lambda: {"fc": True, "vision": False, "thinking": False})
    is_default: bool = False

    @field_validator("thinking_param")
    @classmethod
    def _check_thinking_param(cls, value: str | None) -> str | None:
        """参数路径必须通过白名单校验（防原型污染 / 注入字符）。"""
        if value is None or not value.strip():
            return None
        validate_param_path(value)
        return value.strip()

    @field_validator("thinking_values")
    @classmethod
    def _check_thinking_values(cls, value: list[str]) -> list[str]:
        return normalize_thinking_values(value)

    @field_validator("base_url")
    @classmethod
    def _check_base_url(cls, value: str) -> str:
        return normalize_base_url(value)


class ModelUpdateRequest(BaseModel):
    """修改模型配置（均为可选，只更新传入字段）。"""

    name: str | None = Field(default=None, min_length=1, max_length=100)
    provider: str | None = Field(default=None, min_length=1, max_length=50)
    protocol: str | None = Field(default=None, pattern="^(openai|anthropic|google)$")
    model_name: str | None = Field(default=None, min_length=1, max_length=100)
    base_url: str | None = Field(default=None, min_length=1, max_length=255)
    max_tokens: int | None = Field(default=None, ge=1, le=200_000)
    temperature: float | None = Field(default=None, ge=0.0, le=2.0)
    context_window: int | None = Field(default=None, ge=1)
    credit_multiplier: float | None = Field(default=None, ge=0.0, le=100.0)
    max_iterations: int | None = Field(default=None, ge=1, le=1000)
    thinking_param: str | None = Field(default=None, max_length=200)
    thinking_values: list[str] | None = None
    capabilities: dict | None = None
    is_default: bool | None = None
    status: str | None = Field(default=None, pattern="^(active|disabled)$")

    @field_validator("thinking_param")
    @classmethod
    def _check_thinking_param(cls, value: str | None) -> str | None:
        """参数路径必须通过白名单校验（防原型污染 / 注入字符）。"""
        if value is None or not value.strip():
            return None
        validate_param_path(value)
        return value.strip()

    @field_validator("thinking_values")
    @classmethod
    def _check_thinking_values(cls, value: list[str] | None) -> list[str] | None:
        return None if value is None else normalize_thinking_values(value)

    @field_validator("base_url")
    @classmethod
    def _check_base_url(cls, value: str | None) -> str | None:
        return None if value is None else normalize_base_url(value)


class ApiKeyCreateRequest(BaseModel):
    """添加模型 API Key。

    安全红线：明文只在请求体中出现一次，落库前立即加密，
    任何接口都不会再返回它。
    """

    api_key: str = Field(min_length=8, max_length=500)
    weight: int = Field(default=100, ge=1, le=1000)

