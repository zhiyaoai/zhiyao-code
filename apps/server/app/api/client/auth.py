"""认证接口：登录、登出、当前用户、C 端注册。"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Request
from sqlalchemy import delete, select

from app.api.deps import CurrentContext, CurrentUser, DbSession
from app.core.config import get_settings
from app.core.response import (
    ConflictError,
    ForbiddenError,
    UnauthorizedError,
    ok,
)
from app.core.security import create_access_token, hash_password, hash_token, verify_password
from app.models.tenant import (
    Tenant,
    TenantStatus,
    TenantType,
    User,
    UserRole,
    UserSession,
)
from app.schemas.common import LoginRequest, RegisterRequest
from app.schemas.settings import SendSmsCodeRequest, SmsRegisterRequest
from app.services.credits import InviteService
from app.services.model_scope import PLATFORM_TENANT_SLUG
from app.services.quota import QuotaService
from app.services.sms import SmsService

router = APIRouter(prefix="/auth", tags=["auth"])

# C 端注册赠送额度
# 注册赠送积分（1 积分 = 1000 token，基础倍率下约 50 万 token）
REGISTER_BONUS_CREDITS = 500


async def _purge_expired_sessions(db: DbSession, user_id: int, now: datetime) -> None:
    """清掉该用户已过期的会话行。

    会话表只增不减，长期运行会堆积大量无效行（每次登录一条）。
    登录是天然的清理时机：此时必然要写新行，顺手删掉死的，
    不需要额外的定时任务。
    """
    await db.execute(
        delete(UserSession).where(
            UserSession.user_id == user_id,
            UserSession.expires_at <= now,
        )
    )


@router.post("/sms-code")
async def send_sms_code(payload: SendSmsCodeRequest, db: DbSession) -> dict:
    """发送短信验证码（注册 / 重置密码）。

    未配置真实短信服务商时走 mock 通道：验证码写入服务端日志，
    并在响应中回显（仅开发环境），方便本地联调。
    """
    settings = get_settings()
    if not settings.enable_c_side:
        raise ForbiddenError("当前部署未开放自助注册")

    tenant = (
        await db.execute(select(Tenant).where(Tenant.slug == PLATFORM_TENANT_SLUG))
    ).scalars().first()
    if tenant is None:
        raise ForbiddenError("平台租户未初始化")

    service = SmsService(db, tenant.id)
    code = await service.send_code(payload.phone, payload.scene)
    await db.commit()

    data: dict = {"sent": True, "expires_in": 300}
    # 仅开发环境回显验证码
    if code is not None and settings.app_env != "production":
        data["debug_code"] = code
    return ok(data)


@router.post("/register-sms")
async def register_by_sms(payload: SmsRegisterRequest, request: Request, db: DbSession) -> dict:
    """手机号 + 短信验证码注册。

    关键：每个新用户创建**独立的 personal 工作区**（docs/05-API规范.md §5A.1），
    额度记在自己工作区下，用户之间互不影响；模型与 Key 共享平台租户的池子。

    注意：席位/成员管理已在 C 端化改造中移除（见 init_db 的
    v20241203_drop_tenant_max_seats 迁移），不存在「扩席转 team」的路径。
    """
    settings = get_settings()
    if not settings.enable_c_side:
        raise ForbiddenError("当前部署未开放自助注册")

    platform = (
        await db.execute(select(Tenant).where(Tenant.slug == PLATFORM_TENANT_SLUG))
    ).scalars().first()
    if platform is None:
        raise ForbiddenError("平台租户未初始化")

    # 校验验证码（验证码记录挂在平台租户下，与模型池同源）
    sms = SmsService(db, platform.id)
    await sms.verify_code(payload.phone, "register", payload.code)

    exists = (
        await db.execute(
            select(User).where(User.phone == payload.phone, User.deleted_at.is_(None))
        )
    ).scalars().first()
    if exists is not None:
        raise ConflictError("该手机号已注册")

    now = datetime.now(timezone.utc).replace(tzinfo=None)

    # 1. 创建个人租户（slug 用手机号，全局唯一）
    tenant = Tenant(
        name=f"用户{payload.phone[-4:]}",
        slug=f"u{payload.phone}",
        type=TenantType.PERSONAL,
        status=TenantStatus.ACTIVE,
        license_type="free",
        created_at=now,
        updated_at=now,
    )
    db.add(tenant)
    await db.flush()

    # 2. 创建用户（personal 租户固定 owner）
    username = f"u{payload.phone[-8:]}"
    conflict = (
        await db.execute(
            select(User).where(User.tenant_id == tenant.id, User.username == username)
        )
    ).scalars().first()
    if conflict is not None:
        username = f"{username}_{int(now.timestamp()) % 100000}"

    user = User(
        tenant_id=tenant.id,
        username=username,
        phone=payload.phone,
        email=None,
        password_hash=hash_password(payload.password),
        display_name=payload.display_name or f"用户{payload.phone[-4:]}",
        role=UserRole.OWNER,
        status="active",
        quota_monthly=0,
        created_at=now,
        updated_at=now,
    )
    db.add(user)
    await db.flush()

    # 3. 发放注册赠送积分到该用户账本
    quota = QuotaService(db)
    await quota.grant(
        tenant,
        user_id=user.id,
        amount=REGISTER_BONUS_CREDITS,
        change_type="grant",
        ref_type="register",
        ref_id=str(user.id),
        remark="新用户注册赠送",
    )
    await db.commit()

    token = create_access_token(
        user_id=user.id,
        tenant_id=tenant.id,
        role=user.role.value if isinstance(user.role, UserRole) else str(user.role),
        expires_minutes=settings.access_token_expire_minutes,
    )

    # 记录会话：认证依赖会校验 token_hash 是否存在于未撤销会话中，
    # 注册后不写这条记录会导致新用户拿着 token 却全部接口 401。
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    db.add(
        UserSession(
            tenant_id=tenant.id,
            user_id=user.id,
            token_hash=hash_token(token),
            ip=request.client.host if request.client else None,
            user_agent=request.headers.get("user-agent"),
            expires_at=now + timedelta(minutes=settings.access_token_expire_minutes),
            created_at=now,
        )
    )
    await db.commit()

    return ok(
        {
            "access_token": token,
            "token_type": "bearer",
            "expires_in": settings.access_token_expire_minutes * 60,
            "user": {
                "id": user.id,
                "username": user.username,
                "display_name": user.display_name,
                "role": user.role.value
                if isinstance(user.role, UserRole)
                else str(user.role),
                "is_platform_admin": user.is_platform_admin,
            },
            "tenant": {
                "id": tenant.id,
                "name": tenant.name,
                "slug": tenant.slug,
                "type": tenant.type.value,
            },
        }
    )


@router.post("/login")
async def login(payload: LoginRequest, request: Request, db: DbSession) -> dict:
    """登录。

    不传 tenant_slug 时按用户名在所有工作区中定位（用户名同名时要求显式传 slug）。
    """
    stmt = select(User).where(User.username == payload.username, User.deleted_at.is_(None))

    if payload.tenant_slug:
        tenant = (
            await db.execute(select(Tenant).where(Tenant.slug == payload.tenant_slug))
        ).scalars().first()
        if tenant is None:
            raise UnauthorizedError("用户名或密码错误")
        stmt = stmt.where(User.tenant_id == tenant.id)

    users = list((await db.execute(stmt)).scalars().all())

    # 统一错误信息，避免泄露账号是否存在
    if not users:
        raise UnauthorizedError("用户名或密码错误")

    matched: User | None = None
    for u in users:
        if verify_password(payload.password, u.password_hash):
            matched = u
            break

    if matched is None:
        raise UnauthorizedError("用户名或密码错误")

    if matched.status != "active":
        raise ForbiddenError("账号已被禁用")

    tenant = (
        await db.execute(select(Tenant).where(Tenant.id == matched.tenant_id))
    ).scalars().first()
    if tenant is None:
        raise UnauthorizedError("租户不存在")
    if tenant.status == TenantStatus.SUSPENDED:
        raise ForbiddenError("租户已被停用")

    settings = get_settings()
    token = create_access_token(
        user_id=matched.id,
        tenant_id=matched.tenant_id,
        role=matched.role.value if isinstance(matched.role, UserRole) else str(matched.role),
        expires_minutes=settings.access_token_expire_minutes,
        # 平台运营管理员需要跨租户权限，必须写进令牌
        is_platform_admin=matched.is_platform_admin,
    )

    # 记录会话（用于强制下线）
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    await _purge_expired_sessions(db, matched.id, now)
    db.add(
        UserSession(
            tenant_id=matched.tenant_id,
            user_id=matched.id,
            token_hash=hash_token(token),
            ip=request.client.host if request.client else None,
            user_agent=request.headers.get("user-agent"),
            expires_at=now + timedelta(minutes=settings.access_token_expire_minutes),
            created_at=now,
        )
    )
    matched.last_login_at = now
    await db.commit()

    return ok(
        {
            "access_token": token,
            "token_type": "bearer",
            "expires_in": settings.access_token_expire_minutes * 60,
            "user": {
                "id": matched.id,
                "username": matched.username,
                "display_name": matched.display_name,
                "role": matched.role.value
                if isinstance(matched.role, UserRole)
                else str(matched.role),
                "is_platform_admin": matched.is_platform_admin,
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


@router.post("/logout")
async def logout(ctx: CurrentContext, request: Request, db: DbSession) -> dict:
    """登出：只吊销**当前这一个**会话。

    为什么不是吊销该用户的全部会话：桌面端与管理端会同时登录同一账号，
    而设备码授权又是每台机器一条会话。吊销全部等于「在管理端点退出，
    桌面端也被踢下线」——用户看到的现象就是「莫名其妙又要重新登录」。
    多端并存是正常形态，退出只应影响当前这一端。

    需要「踢掉所有设备」时走管理端的强制下线（admin/cside.py），
    那是运维动作，语义与普通登出不同。
    """
    authorization = request.headers.get("authorization") or ""
    token = authorization.removeprefix("Bearer ").strip()
    if not token:
        # 走到这里说明 CurrentContext 已通过（带了合法 token），
        # 理论上不会为空；为空时按「无会话可吊销」处理，不报错
        return ok({"revoked": 0})

    session = (
        await db.execute(
            select(UserSession).where(
                UserSession.token_hash == hash_token(token),
                UserSession.user_id == ctx.user_id,
                UserSession.tenant_id == ctx.tenant_id,
                UserSession.revoked_at.is_(None),
            )
        )
    ).scalars().first()

    if session is None:
        return ok({"revoked": 0})

    session.revoked_at = datetime.now(timezone.utc).replace(tzinfo=None)
    await db.commit()
    return ok({"revoked": 1})


@router.get("/me")
async def me(user: CurrentUser, db: DbSession) -> dict:
    """当前用户信息。"""
    tenant = (
        await db.execute(select(Tenant).where(Tenant.id == user.tenant_id))
    ).scalars().first()
    quota = QuotaService(db)
    # 余额按用户记账（C 端语义）
    balance = await quota.get_balance(user.id)

    return ok(
        {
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
                if tenant and isinstance(tenant.type, TenantType)
                else None,
            }
            if tenant
            else None,
            "quota": {"balance": balance},
        }
    )


@router.post("/register")
async def register(payload: RegisterRequest, request: Request, db: DbSession) -> dict:
    """C 端自助注册。

    核心逻辑（docs/03-数据模型.md §2.0）：
    创建 personal 租户 + owner 用户 + 发放免费额度，三步在同一事务内。
    """
    settings = get_settings()
    if not settings.enable_c_side:
        raise ForbiddenError("当前部署未开放自助注册")

    # 邮箱唯一性（跨租户）
    exists = (
        await db.execute(select(User).where(User.email == payload.email, User.deleted_at.is_(None)))
    ).scalars().first()
    if exists is not None:
        raise ConflictError("该邮箱已注册")

    now = datetime.now(timezone.utc).replace(tzinfo=None)
    slug = f"u-{payload.email.split('@')[0]}-{int(now.timestamp())}"

    tenant = Tenant(
        name=payload.display_name or payload.email.split("@")[0],
        slug=slug,
        type=TenantType.PERSONAL,
        status=TenantStatus.ACTIVE,
        license_type="free",
        created_at=now,
        updated_at=now,
    )
    db.add(tenant)
    await db.flush()

    user = User(
        tenant_id=tenant.id,
        username=payload.email,
        email=payload.email,
        password_hash=hash_password(payload.password),
        display_name=payload.display_name or payload.email.split("@")[0],
        role=UserRole.OWNER,
        status="active",
        quota_monthly=0,
        created_at=now,
        updated_at=now,
    )
    db.add(user)
    await db.flush()

    # 发放注册赠送积分
    quota = QuotaService(db)
    await quota.grant(
        tenant,
        user_id=user.id,
        amount=REGISTER_BONUS_CREDITS,
        change_type="grant",
        ref_type="register",
        ref_id=str(user.id),
        remark="注册赠送",
    )

    # 绑定邀请关系（无效码静默忽略，不阻断注册）
    if payload.invite_code:
        await InviteService(db).bind_inviter(new_user=user, invite_code=payload.invite_code)

    token = create_access_token(
        user_id=user.id,
        tenant_id=tenant.id,
        role=UserRole.OWNER.value,
        expires_minutes=settings.access_token_expire_minutes,
    )

    # 记录会话（同 register-sms：不写会让新用户全部接口 401）
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    db.add(
        UserSession(
            tenant_id=tenant.id,
            user_id=user.id,
            token_hash=hash_token(token),
            ip=request.client.host if request.client else None,
            user_agent=request.headers.get("user-agent"),
            expires_at=now + timedelta(minutes=settings.access_token_expire_minutes),
            created_at=now,
        )
    )

    await db.commit()

    return ok(
        {
            "access_token": token,
            "token_type": "bearer",
            "expires_in": settings.access_token_expire_minutes * 60,
            "user": {
                "id": user.id,
                "username": user.username,
                "display_name": user.display_name,
                "role": "owner",
            },
            "tenant": {
                "id": tenant.id,
                "name": tenant.name,
                "slug": tenant.slug,
                "type": "personal",
            },
            "quota": {"balance": REGISTER_BONUS_CREDITS},
        }
    )
