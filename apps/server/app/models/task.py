"""任务同步与审批模型。

对应 docs/03-数据模型.md §4.6。

背景：Agent 在客户端本地执行，服务端不持有执行状态。
桌面端在任务完成后主动同步结果，移动端才能查看与审批。

隐私红线：diff 只存变更片段（hunks），不存完整文件内容；路径只存相对路径。
"""

from __future__ import annotations

from datetime import datetime

from sqlalchemy import (
    BigInteger,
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


class Task(Base, TenantMixin, TimestampMixin):
    """同步到服务端的任务记录。"""

    __tablename__ = "tasks"
    __table_args__ = (UniqueConstraint("tenant_id", "task_id", name="uq_tasks_task_id"),)

    id: Mapped[int] = mapped_column(BigIntPK, primary_key=True, autoincrement=True)
    user_id: Mapped[int] = mapped_column(BigInteger, nullable=False, index=True)
    task_id: Mapped[str] = mapped_column(String(64), nullable=False, comment="客户端任务标识")
    conversation_id: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    title: Mapped[str] = mapped_column(String(200), nullable=False, default="")
    status: Mapped[str] = mapped_column(
        Enum(
            "running",
            "completed",
            "failed",
            "pending_approval",
            "approved",
            "rejected",
            native_enum=False,
            length=20,
        ),
        nullable=False,
        default="completed",
    )
    duration_ms: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    model_config_id: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    diff: Mapped[dict | None] = mapped_column(
        JSON, nullable=True, comment="变更片段（仅 hunks，不含完整文件）"
    )
    test_result: Mapped[dict | None] = mapped_column(
        JSON, nullable=True, comment="{passed, failed, summary}"
    )
    risk_assessment: Mapped[str | None] = mapped_column(Text, nullable=True)
    synced_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, index=True)

    def __repr__(self) -> str:  # pragma: no cover
        return f"<Task id={self.id} task_id={self.task_id} status={self.status}>"


class TaskDecision(Base, TenantMixin):
    """移动端（或管理端）对任务的审批决策。"""

    __tablename__ = "task_decisions"

    id: Mapped[int] = mapped_column(BigIntPK, primary_key=True, autoincrement=True)
    task_id: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
    decided_by: Mapped[int] = mapped_column(BigInteger, nullable=False)
    decision: Mapped[str] = mapped_column(
        Enum("approve", "reject", "request_changes", native_enum=False, length=20),
        nullable=False,
    )
    comment: Mapped[str | None] = mapped_column(Text, nullable=True)
    applied_at: Mapped[datetime | None] = mapped_column(
        DateTime, nullable=True, comment="桌面端应用时间（NULL=未应用）"
    )
    created_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, index=True)
