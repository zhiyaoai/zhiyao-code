"""API 公共依赖：认证、租户上下文、租户会话。"""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Annotated

import jwt
from fastapi import Depends, Header
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.database import get_async_db
from app.core.response import ForbiddenError, UnauthorizedError
from app.core.security import decode_access_token, hash_token
from app.core.tenant import TenantContext, TenantSession
from app.models.tenant import User, UserSession

DbSession = Annotated[AsyncSession, Depends(get_async_db)]


async def get_current_context(
    db: DbSession,
    authorization: Annotated[str | None, Header()] = None,
) -> TenantContext:
    """从 Authorization 头解析租户上下文，并校验账号与会话状态。

    为什么必须查库，而不是只验签名：
    JWT 是无状态的，签发后在有效期内永远"合法"。若不查库，
    以下三种情况全部失效——
    1. 用户点「退出登录」（只是把 UserSession.revoked_at 置位）
    2. 管理员禁用账号（User.status 改为非 active）
    3. 管理员强制下线（把该用户所有会话置 revoked）

    代价是每个请求多一次索引查询（token_hash 有索引），
    对当前规模完全可接受；要彻底免查库需引入 Redis 黑名单，属过度设计。
    """
    if not authorization or not authorization.startswith("Bearer "):
        raise UnauthorizedError("缺少访问令牌")

    token = authorization.removeprefix("Bearer ").strip()
    if not token:
        raise UnauthorizedError("访问令牌为空")

    try:
        payload = decode_access_token(token)
    except jwt.ExpiredSignatureError as exc:
        raise UnauthorizedError("访问令牌已过期") from exc
    except jwt.InvalidTokenError as exc:
        raise UnauthorizedError("访问令牌无效") from exc

    try:
        user_id = int(payload["sub"])
        tenant_id = int(payload["tenant_id"])
        role = str(payload["role"])
    except (KeyError, TypeError, ValueError) as exc:
        raise UnauthorizedError("访问令牌载荷不完整") from exc

    # 1. 会话必须存在、未撤销、未过期
    #
    # expires_at 必须参与判断：JWT 自带 exp，但两者是独立写入的，
    # 若只信 JWT 就会出现「会话行还活着但早已该失效」的情况，
    # 也让「会话有效期」这个字段形同虚设。
    session = (
        await db.execute(
            select(UserSession).where(
                UserSession.token_hash == hash_token(token),
                UserSession.user_id == user_id,
                UserSession.revoked_at.is_(None),
                UserSession.expires_at > datetime.now(timezone.utc).replace(tzinfo=None),
            )
        )
    ).scalars().first()
    if session is None:
        raise UnauthorizedError("登录已失效，请重新登录")

    # 2. 账号必须存在、未删除、未被禁用
    user = (
        await db.execute(
            select(User).where(
                User.id == user_id,
                User.tenant_id == tenant_id,
                User.deleted_at.is_(None),
            )
        )
    ).scalars().first()
    if user is None:
        raise UnauthorizedError("用户不存在或已删除")
    if user.status != "active":
        raise ForbiddenError("账号已被禁用")

    return TenantContext(
        tenant_id=tenant_id,
        user_id=user_id,
        role=role,
        is_platform_admin=bool(payload.get("is_platform_admin", False)),
    )


CurrentContext = Annotated[TenantContext, Depends(get_current_context)]


async def get_tenant_session(
    db: DbSession,
    ctx: CurrentContext,
) -> TenantSession:
    """提供带租户隔离的会话。"""
    return TenantSession(db, ctx)


CurrentTenantSession = Annotated[TenantSession, Depends(get_tenant_session)]


async def require_admin(ctx: CurrentContext) -> TenantContext:
    """要求工作区管理员（owner / admin）。"""
    if ctx.role not in ("owner", "admin"):
        raise ForbiddenError("需要管理员权限")
    return ctx


AdminContext = Annotated[TenantContext, Depends(require_admin)]


async def require_platform_admin(ctx: CurrentContext, db: DbSession) -> TenantContext:
    """要求平台运营管理员（跨租户）。

    权限以**数据库为准**而非 JWT 载荷：
    - 避免降权后旧令牌在有效期内仍能做跨租户操作
    - 避免历史令牌（未携带该字段）被误判为无权限
    """
    user = (
        await db.execute(
            select(User).where(User.id == ctx.user_id, User.deleted_at.is_(None))
        )
    ).scalars().first()
    if user is None or not user.is_platform_admin:
        raise ForbiddenError("需要平台管理员权限")
    if user.status != "active":
        raise ForbiddenError("账号已被禁用")
    return ctx


PlatformAdminContext = Annotated[TenantContext, Depends(require_platform_admin)]


async def get_current_user(db: DbSession, ctx: CurrentContext) -> User:
    """加载当前用户实体。"""
    stmt = select(User).where(
        User.id == ctx.user_id,
        User.tenant_id == ctx.tenant_id,
        User.deleted_at.is_(None),
    )
    user = (await db.execute(stmt)).scalars().first()
    if user is None:
        raise UnauthorizedError("用户不存在或已删除")
    if user.status != "active":
        raise ForbiddenError("账号已被禁用")
    return user


CurrentUser = Annotated[User, Depends(get_current_user)]
