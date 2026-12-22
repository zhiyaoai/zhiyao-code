"""模型配置与 Key 池。

安全红线：API Key 必须加密存储，任何 API 不得返回明文。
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


class ModelConfig(Base, TenantMixin, TimestampMixin):
    """模型配置。B 端每个租户自行配置；C 端由平台配置。"""

    __tablename__ = "model_configs"
    __table_args__ = (
        UniqueConstraint("tenant_id", "name", name="uq_model_configs_tenant_name"),
    )

    id: Mapped[int] = mapped_column(BigIntPK, primary_key=True, autoincrement=True)
    name: Mapped[str] = mapped_column(String(100), nullable=False, comment="展示名")
    provider: Mapped[str] = mapped_column(String(50), nullable=False)
    protocol: Mapped[str] = mapped_column(
        Enum("openai", "anthropic", "google", native_enum=False, length=20),
        nullable=False,
        default="openai",
    )
    model_name: Mapped[str] = mapped_column(String(100), nullable=False)
    base_url: Mapped[str] = mapped_column(String(255), nullable=False)
    capabilities: Mapped[dict] = mapped_column(
        JSON, nullable=False, default=dict, comment="能力矩阵 {fc, vision, thinking}"
    )
    max_tokens: Mapped[int] = mapped_column(Integer, nullable=False, default=8192)
    temperature: Mapped[float] = mapped_column(Integer, nullable=False, default=70)  # 存 0.70 * 100
    context_window: Mapped[int] = mapped_column(Integer, nullable=False, default=128_000)
    credit_multiplier: Mapped[int] = mapped_column(
        Integer, nullable=False, default=100, comment="计费倍率（0.01 为单位，100=1.0x）"
    )
    max_iterations: Mapped[int] = mapped_column(
        Integer,
        nullable=False,
        default=200,
        comment="单次任务最大工具调用轮数（Agent 循环上限）",
    )
    thinking_param: Mapped[str | None] = mapped_column(
        String(200),
        nullable=True,
        comment="思考强度参数路径（点号分隔，如 reasoning_effort）",
    )
    thinking_values: Mapped[list] = mapped_column(
        JSON,
        nullable=False,
        default=list,
        comment="思考强度的可选值列表，如 ['low','medium','high']",
    )
    is_default: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    status: Mapped[str] = mapped_column(String(20), nullable=False, default="active")

    def __repr__(self) -> str:  # pragma: no cover
        return f"<ModelConfig id={self.id} name={self.name}>"


class ApiKey(Base, TenantMixin, TimestampMixin):
    """模型 API Key（加密存储，支持多 Key 池）。"""

    __tablename__ = "api_keys"

    id: Mapped[int] = mapped_column(BigIntPK, primary_key=True, autoincrement=True)
    model_config_id: Mapped[int] = mapped_column(BigInteger, nullable=False, index=True)
    key_cipher: Mapped[str] = mapped_column(Text, nullable=False, comment="Fernet 加密后的 Key")
    key_hint: Mapped[str] = mapped_column(String(20), nullable=False, default="", comment="末 4 位")
    weight: Mapped[int] = mapped_column(Integer, nullable=False, default=100)
    status: Mapped[str] = mapped_column(
        String(20), nullable=False, default="active", comment="active/unhealthy/disabled"
    )
    cooldown_until: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    fail_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    last_used_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)

    def __repr__(self) -> str:  # pragma: no cover
        # 严禁输出 key_cipher
        return f"<ApiKey id={self.id} hint={self.key_hint} status={self.status}>"


class Conversation(Base, TenantMixin, TimestampMixin):
    """会话。

    只作为「会话锚点」存在：给客户端分配 conversation_id，
    并挂载用量与计费（usage_logs.conversation_id）。

    消息内容**不落服务端**：工具在桌面端执行，服务端看不到工具结果，
    存下来的只会是残缺链（无 tool 结果、无 system）+ 大量重复。
    完整消息链由桌面端本地持久化（见 apps/desktop/electron/ipc/chatStore.ts），
    与 Trae「完整链留本地、服务端只收摘要」的策略一致。
    """

    __tablename__ = "conversations"

    id: Mapped[int] = mapped_column(BigIntPK, primary_key=True, autoincrement=True)
    user_id: Mapped[int] = mapped_column(BigInteger, nullable=False, index=True)
    title: Mapped[str] = mapped_column(String(200), nullable=False, default="新会话")
    model_config_id: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    project_path: Mapped[str | None] = mapped_column(String(500), nullable=True)
    active_leaf_id: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    message_count: Mapped[int] = mapped_column(
        Integer, nullable=False, default=0, comment="对话轮次（一轮 = 一次用户提问 + 一次助手回复）"
    )
    deleted_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
