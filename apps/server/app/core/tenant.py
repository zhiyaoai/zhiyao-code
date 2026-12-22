"""租户隔离层。

这是多租户安全的唯一防线。红线：
1. 业务代码禁止直接使用原始 AsyncSession 做租户内查询
2. 所有查询强制注入 tenant_id 过滤
3. 写入时强制填充 tenant_id
4. 跨租户访问必须显式声明并写审计

对应 docs/03-数据模型.md §2.3。
"""

from __future__ import annotations

from typing import Any, TypeVar

from sqlalchemy import Select, delete, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.response import ForbiddenError

T = TypeVar("T")


class TenantContext:
    """当前请求的租户上下文（从 JWT 解析而来）。"""

    __slots__ = ("tenant_id", "user_id", "role", "is_platform_admin")

    def __init__(
        self,
        *,
        tenant_id: int,
        user_id: int,
        role: str,
        is_platform_admin: bool = False,
    ) -> None:
        self.tenant_id = tenant_id
        self.user_id = user_id
        self.role = role
        self.is_platform_admin = is_platform_admin

    def __repr__(self) -> str:  # pragma: no cover
        return f"<TenantContext tenant={self.tenant_id} user={self.user_id} role={self.role}>"


class TenantSession:
    """带租户隔离的会话封装。

    用法：
        ts = TenantSession(session, ctx)
        users = await ts.scalars(select(User))          # 自动加 tenant_id 过滤
        user = await ts.get(User, 1)                    # 自动校验归属
        ts.add(User(...))                               # 自动填充 tenant_id
    """

    __slots__ = ("_session", "_ctx")

    def __init__(self, session: AsyncSession, ctx: TenantContext) -> None:
        self._session = session
        self._ctx = ctx

    @property
    def ctx(self) -> TenantContext:
        return self._ctx

    @property
    def raw(self) -> AsyncSession:
        """原始会话。仅供平台级操作使用，调用方必须自行保证隔离。"""
        return self._session

    # ---------- 查询 ----------

    def scoped(self, stmt: Select) -> Select:
        """给查询语句注入租户过滤。

        要求目标模型必须有 tenant_id 字段。
        """
        entity = stmt.column_descriptions[0].get("entity")
        if entity is None or not hasattr(entity, "tenant_id"):
            raise ForbiddenError("该表不支持租户隔离查询，请使用平台级会话")
        return stmt.where(entity.tenant_id == self._ctx.tenant_id)

    async def scalars(self, stmt: Select) -> list[Any]:
        """执行查询并返回结果列表（自动隔离）。"""
        result = await self._session.execute(self.scoped(stmt))
        return list(result.scalars().all())

    async def scalar_one_or_none(self, stmt: Select) -> Any | None:
        """执行查询并返回单条（自动隔离）。"""
        result = await self._session.execute(self.scoped(stmt))
        return result.scalars().first()

    async def get(self, model: type[T], pk: int) -> T | None:
        """按主键获取，并校验租户归属。"""
        if not hasattr(model, "tenant_id"):
            raise ForbiddenError("该表不支持租户隔离查询")

        stmt = select(model).where(
            model.id == pk,  # type: ignore[attr-defined]
            model.tenant_id == self._ctx.tenant_id,  # type: ignore[attr-defined]
        )
        result = await self._session.execute(stmt)
        return result.scalars().first()

    async def count(self, stmt: Select) -> int:
        """计数（自动隔离）。"""
        from sqlalchemy import func

        scoped = self.scoped(stmt).subquery()
        result = await self._session.execute(select(func.count()).select_from(scoped))
        return int(result.scalar() or 0)

    # ---------- 写入 ----------

    def add(self, instance: Any) -> None:
        """加入会话，强制填充 tenant_id。

        红线：如果实例已有不同的 tenant_id，直接拒绝（防止越权写入）。
        """
        if hasattr(instance, "tenant_id"):
            existing = getattr(instance, "tenant_id", None)
            if existing is not None and existing != self._ctx.tenant_id:
                raise ForbiddenError("禁止向其他租户写入数据")
            instance.tenant_id = self._ctx.tenant_id
        self._session.add(instance)

    async def delete(self, instance: Any) -> None:
        """删除前校验归属。"""
        if hasattr(instance, "tenant_id"):
            if instance.tenant_id != self._ctx.tenant_id:
                raise ForbiddenError("禁止删除其他租户的数据")
        await self._session.delete(instance)

    def update(self, model: type[T]) -> Any:
        """构造带租户过滤的更新语句。"""
        if not hasattr(model, "tenant_id"):
            raise ForbiddenError("该表不支持租户隔离更新")
        return (
            update(model)
            .where(model.tenant_id == self._ctx.tenant_id)  # type: ignore[attr-defined]
        )

    def delete_stmt(self, model: type[T]) -> Any:
        """构造带租户过滤的删除语句。"""
        if not hasattr(model, "tenant_id"):
            raise ForbiddenError("该表不支持租户隔离删除")
        return delete(model).where(model.tenant_id == self._ctx.tenant_id)  # type: ignore[attr-defined]

    # ---------- 事务 ----------

    async def commit(self) -> None:
        await self._session.commit()

    async def flush(self) -> None:
        await self._session.flush()

    async def rollback(self) -> None:
        await self._session.rollback()
