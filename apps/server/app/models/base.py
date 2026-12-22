"""模型公共基类与混入。

所有业务表必须包含 tenant_id（平台级配置表除外），并带时间戳。
"""

from __future__ import annotations

from datetime import datetime

from sqlalchemy import BigInteger, DateTime, func
from sqlalchemy.orm import Mapped, mapped_column


class TimestampMixin:
    """创建/更新时间。"""

    created_at: Mapped[datetime] = mapped_column(
        DateTime, nullable=False, server_default=func.now(), comment="创建时间"
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, nullable=False, server_default=func.now(), onupdate=func.now(), comment="更新时间"
    )


class TenantMixin:
    """租户隔离字段。

    红线：所有租户级业务表必须继承此混入，并在 TenantSession 中强制过滤。
    """

    tenant_id: Mapped[int] = mapped_column(
        BigInteger, nullable=False, index=True, comment="所属租户"
    )
