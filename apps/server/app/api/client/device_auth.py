"""浏览器授权登录接口（设备码流程，RFC 8628）。

四个接口分两类调用方：

1. 客户端（桌面端 / CLI，无登录态）
   - POST /auth/device/code   发起，拿到 user_code 与验证地址
   - POST /auth/device/token  轮询，确认后换取 access_token

2. 浏览器（Console，已登录）
   - GET  /auth/device/lookup  按 user_code 查客户端信息，供确认页展示
   - POST /auth/device/authorize  确认或拒绝

为什么不复用 /auth/login：
/login 要求用户名密码直接出现在客户端，而设备码的整个意义就是
**密码只在浏览器里输入，客户端从不接触**。两者是并列的登录方式。
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Request
from sqlalchemy import select

from app.api.deps import CurrentContext, DbSession
from app.core.config import get_settings
from app.core.response import BadRequestError, ForbiddenError, NotFoundError, ok
from app.core.security import create_access_token, hash_token
from app.models.tenant import (
    DeviceCodeStatus,
    Tenant,
    TenantStatus,
    TenantType,
    User,
    UserRole,
    UserSession,
)
from app.schemas.common import (
    DeviceAuthorizeRequest,
    DeviceCodeRequest,
    DeviceTokenRequest,
)
from app.services.device_auth import (
    DEFAULT_POLL_INTERVAL,
    DEVICE_CODE_EXPIRE_MINUTES,
    DeviceCodeService,
)

router = APIRouter(prefix="/auth/device", tags=["auth-device"])


def _verification_base() -> str:
    """浏览器验证页地址。

    生产环境同源部署，验证页在 Console 根路径下；
    开发环境指向 5174（Console dev server）。
    """
    settings = get_settings()
    if settings.app_env == "production":
        return f"{settings.server_url.rstrip('/')}/authorize"
    return "http://localhost:5174/authorize"


@router.post("/code")
async def issue_device_code(
    payload: DeviceCodeRequest,
    request: Request,
    db: DbSession,
) -> dict:
    """发起设备授权，返回短码与验证地址。"""
    service = DeviceCodeService(db)
    device_code, record = await service.issue(
        client_name=payload.client_name,
        ip=request.client.host if request.client else None,
        user_agent=request.headers.get("user-agent"),
    )

    base = _verification_base()
    return ok(
        {
            "device_code": device_code,
            "user_code": record.user_code,
            "verification_uri": base,
            # 带上短码的完整地址，客户端可直接打开，用户无需手输
            "verification_uri_complete": f"{base}?user_code={record.user_code}",
            "expires_in": DEVICE_CODE_EXPIRE_MINUTES * 60,
            "interval": DEFAULT_POLL_INTERVAL,
        }
    )


@router.post("/token")
async def poll_device_token(payload: DeviceTokenRequest, db: DbSession) -> dict:
    """客户端轮询换取令牌。

    返回值遵循 RFC 8628：未确认时不是 HTTP 错误，而是
    `authorization_pending` 业务状态，让客户端按 interval 继续轮询。
    """
    service = DeviceCodeService(db)
    record = await service.get_by_device_code(payload.device_code)
    if record is None:
        raise BadRequestError("授权码无效", error_code="invalid_device_code")

    if service.is_expired(record):
        raise BadRequestError("授权码已过期，请重新发起登录", error_code="expired_token")

    if record.status == DeviceCodeStatus.DENIED:
        raise BadRequestError("授权已被拒绝", error_code="access_denied")

    if record.status == DeviceCodeStatus.CONSUMED:
        raise BadRequestError("授权码已使用，请重新发起登录", error_code="invalid_device_code")

    if record.status == DeviceCodeStatus.PENDING:
        # 轮询过快时递增间隔，避免客户端高频打满
        await service.touch_poll(record)
        return ok(
            {
                "status": "authorization_pending",
                "interval": record.interval_seconds,
            }
        )

    # APPROVED：签发令牌
    if record.user_id is None or record.tenant_id is None:  # pragma: no cover - 状态机保证
        raise BadRequestError("授权信息不完整", error_code="invalid_device_code")

    user = (
        await db.execute(
            select(User).where(User.id == record.user_id, User.deleted_at.is_(None))
        )
    ).scalars().first()
    if user is None:
        raise BadRequestError("用户不存在或已删除", error_code="access_denied")
    if user.status != "active":
        raise ForbiddenError("账号已被禁用")

    tenant = (
        await db.execute(select(Tenant).where(Tenant.id == record.tenant_id))
    ).scalars().first()
    if tenant is None:
        raise BadRequestError("工作区不存在", error_code="access_denied")
    if tenant.status == TenantStatus.SUSPENDED:
        raise ForbiddenError("工作区已被停用")

    settings = get_settings()
    token = create_access_token(
        user_id=user.id,
        tenant_id=tenant.id,
        role=user.role.value if isinstance(user.role, UserRole) else str(user.role),
        expires_minutes=settings.access_token_expire_minutes,
        is_platform_admin=user.is_platform_admin,
    )

    now = datetime.now(timezone.utc).replace(tzinfo=None)
    db.add(
        UserSession(
            tenant_id=tenant.id,
            user_id=user.id,
            token_hash=hash_token(token),
            ip=record.ip,
            user_agent=record.user_agent,
            expires_at=now + timedelta(minutes=settings.access_token_expire_minutes),
            created_at=now,
        )
    )
    user.last_login_at = now
    await service.consume(record)
    await db.commit()

    return ok(
        {
            "status": "authorized",
            "access_token": token,
            "token_type": "bearer",
            "expires_in": settings.access_token_expire_minutes * 60,
            "user": {
                "id": user.id,
                "username": user.username,
                "display_name": user.display_name,
                "role": user.role.value if isinstance(user.role, UserRole) else str(user.role),
                "is_platform_admin": user.is_platform_admin,
            },
            "tenant": {
                "id": tenant.id,
                "name": tenant.name,
                "slug": tenant.slug,
                "type": tenant.type.value
                if isinstance(tenant.type, TenantType)
                else str(tenant.type),
            },
        }
    )


@router.get("/lookup")
async def lookup_device_code(user_code: str, db: DbSession) -> dict:
    """按用户短码查询待授权信息（供浏览器确认页展示）。"""
    service = DeviceCodeService(db)
    record = await service.get_by_user_code(user_code)

    if service.is_expired(record):
        raise BadRequestError("授权码已过期，请重新发起登录", error_code="expired_token")

    return ok(
        {
            "user_code": record.user_code,
            "client_name": record.client_name,
            "status": record.status.value,
            "expires_at": record.expires_at.isoformat(),
        }
    )


@router.post("/authorize")
async def authorize_device_code(
    payload: DeviceAuthorizeRequest,
    ctx: CurrentContext,
    db: DbSession,
) -> dict:
    """用户在浏览器里确认或拒绝授权（需已登录）。"""
    service = DeviceCodeService(db)
    record = await service.get_by_user_code(payload.user_code)

    if service.is_expired(record):
        raise BadRequestError("授权码已过期，请重新发起登录", error_code="expired_token")
    if record.status != DeviceCodeStatus.PENDING:
        raise BadRequestError("该授权码已被处理", error_code="invalid_device_code")

    if not payload.approve:
        await service.deny(record)
        return ok({"status": "denied"})

    # 确认前再校验一次用户状态，避免已封禁账号通过旧会话授权
    user = (
        await db.execute(
            select(User).where(User.id == ctx.user_id, User.deleted_at.is_(None))
        )
    ).scalars().first()
    if user is None:
        raise NotFoundError("用户不存在")
    if user.status != "active":
        raise ForbiddenError("账号已被禁用")

    await service.approve(record, user_id=ctx.user_id, tenant_id=ctx.tenant_id)
    return ok({"status": "approved"})
