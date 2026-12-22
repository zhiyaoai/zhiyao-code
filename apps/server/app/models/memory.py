"""用户记忆与规则。

对标 Trae 的 Global Memory + Rules：
- **user**：用户级偏好，跨项目生效（「用 TypeScript 写后端」）
- **project**：项目级规则，按 project_path 隔离
- **rule**：硬性规则，优先级最高，必须遵守

数据流：
1. 每轮对话把启用的记忆按 weight 降序拼进 system prompt 尾部
2. AI 可通过 memory 工具主动写入用户偏好（source=ai）
3. 用户可在设置页「规则与记忆」里增删改、启停

为什么放在后端而不是本地文件：
- 用户换设备 / 重装后记忆不丢
- 与账号绑定，天然多端一致
- 便于将来做「记忆审计」（哪条记忆影响了哪次回答）
"""

from __future__ import annotations

from datetime import datetime

from sqlalchemy import Boolean, DateTime, Enum, Integer, String, Text, func
from sqlalchemy.orm import Mapped, mapped_column

from app.core.database import Base
from app.models.base import TenantMixin
from app.models.tenant import BigIntPK

# 作用域与分类用字符串枚举（native_enum=False），便于后续扩展而不动表结构
MEMORY_SCOPES = ("user", "project", "rule")
MEMORY_CATEGORIES = ("preference", "fact", "habit", "rule", "note")
MEMORY_SOURCES = ("user", "ai")


class UserMemory(Base, TenantMixin):
    """一条记忆 = 一条偏好 / 事实 / 规则。"""

    __tablename__ = "user_memories"

    id: Mapped[int] = mapped_column(BigIntPK, primary_key=True, autoincrement=True)
    user_id: Mapped[int] = mapped_column(Integer, nullable=False, index=True, comment="所属用户")
    scope: Mapped[str] = mapped_column(
        Enum(*MEMORY_SCOPES, native_enum=False, length=10),
        nullable=False,
        default="user",
        index=True,
        comment="user=用户级 / project=项目级 / rule=硬性规则",
    )
    project_path: Mapped[str | None] = mapped_column(
        String(500), nullable=True, index=True, comment="项目路径（仅 scope=project）"
    )
    category: Mapped[str] = mapped_column(
        Enum(*MEMORY_CATEGORIES, native_enum=False, length=20),
        nullable=False,
        default="preference",
        comment="preference / fact / habit / rule / note",
    )
    content: Mapped[str] = mapped_column(Text, nullable=False, comment="记忆正文")
    source: Mapped[str] = mapped_column(
        Enum(*MEMORY_SOURCES, native_enum=False, length=10),
        nullable=False,
        default="user",
        comment="user=用户手动 / ai=AI 写入",
    )
    weight: Mapped[int] = mapped_column(
        Integer, nullable=False, default=50, comment="权重 0-100，越高越优先注入"
    )
    enabled: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=True, comment="禁用后不注入上下文"
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime, nullable=False, server_default=func.now()
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, nullable=False, server_default=func.now(), onupdate=func.now()
    )
