"""管理端：平台运营（平台运营方视角）。

对应 docs/01-PRD.md §4.2 的「平台运营」分区，路由前缀 `/api/admin/cside`。

与其他管理接口的区别：
- 这些接口跨工作区（每个个人用户是一个独立的 personal 工作区，团队客户是 team 工作区）
- 必须要求 `is_platform_admin`（平台运营管理员），工作区管理员无权访问
- 用于：工作区列表与额度调整、套餐定义、订单查询与退款、收入看板

> 语义是「平台侧运营」，覆盖所有工作区；`type` 只作展示，不用于筛选。

安全红线：
- 不得返回支付密钥
- 退款必须写审计
"""

from __future__ import annotations

import secrets
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Query
from sqlalchemy import func, select

from app.api.deps import DbSession, PlatformAdminContext
from app.core.response import BadRequestError, ConflictError, NotFoundError, ok
from app.models.billing import InviteRelation, Order, Plan, QuotaLedger, Subscription
from app.models.tenant import Tenant, User, UserSession
from app.services.audit import write_audit
from app.services.quota import QuotaService

router = APIRouter(prefix="/cside", tags=["admin-cside"])


def _now() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


async def _tenant_balance(db: DbSession, tenant_id: int) -> int:
    """工作区余额 = 该工作区所有用户余额之和。

    积分账本按用户记账（C 端语义），所以工作区维度需要聚合。
    用子查询取每个用户最后一条流水，再求和，避免 N+1。
    """
    latest = (
        select(
            QuotaLedger.user_id,
            func.max(QuotaLedger.id).label("last_id"),
        )
        .where(QuotaLedger.tenant_id == tenant_id)
        .group_by(QuotaLedger.user_id)
        .subquery()
    )
    stmt = select(func.coalesce(func.sum(QuotaLedger.balance_after), 0)).join(
        latest, QuotaLedger.id == latest.c.last_id
    )
    value = (await db.execute(stmt)).scalar()
    return int(value or 0)


def _plan_dict(p: Plan) -> dict:
    return {
        "id": p.id,
        "code": p.code,
        "name": p.name,
        "price_cents": p.price_cents,
        "currency": p.currency,
        "period": p.period,
        "quota_credits": p.quota_credits,
        "features": p.features,
        "is_active": p.is_active,
        "sort_order": p.sort_order,
    }


def _order_dict(o: Order, username: str | None = None) -> dict:
    return {
        "id": o.id,
        "order_no": o.order_no,
        "user_id": o.user_id,
        "username": username,
        "tenant_id": o.tenant_id,
        "plan_id": o.plan_id,
        "amount_cents": o.amount_cents,
        "currency": o.currency,
        "status": o.status,
        "pay_channel": o.pay_channel,
        "paid_at": o.paid_at.isoformat() if o.paid_at else None,
        "refunded_at": o.refunded_at.isoformat() if o.refunded_at else None,
        "created_at": o.created_at.isoformat() if o.created_at else None,
    }


# ==================== 套餐管理 ====================


@router.get("/plans")
async def list_plans(_ctx: PlatformAdminContext, db: DbSession) -> dict:
    """全部套餐（含已下架）。"""
    plans = list(
        (await db.execute(select(Plan).order_by(Plan.sort_order, Plan.id))).scalars().all()
    )
    return ok({"items": [_plan_dict(p) for p in plans], "total": len(plans)})


@router.post("/plans")
async def create_plan(payload: dict, ctx: PlatformAdminContext, db: DbSession) -> dict:
    """新增套餐。"""
    code = str(payload.get("code") or "").strip()
    name = str(payload.get("name") or "").strip()
    if not code or not name:
        raise BadRequestError("套餐编码与名称必填")

    exists = (
        await db.execute(select(Plan).where(Plan.code == code))
    ).scalars().first()
    if exists is not None:
        raise ConflictError("套餐编码已存在")

    now = _now()
    plan = Plan(
        code=code,
        name=name,
        price_cents=int(payload.get("price_cents") or 0),
        currency=str(payload.get("currency") or "CNY"),
        period=str(payload.get("period") or "month"),
        quota_credits=int(payload.get("quota_credits") or 0),
        features=payload.get("features") or {},
        is_active=bool(payload.get("is_active", True)),
        sort_order=int(payload.get("sort_order") or 0),
        created_at=now,
        updated_at=now,
    )
    db.add(plan)
    await db.flush()

    await write_audit(
        db,
        tenant_id=ctx.tenant_id,
        user_id=ctx.user_id,
        action="plan.create",
        target_type="plan",
        target_id=str(plan.id),
        after=_plan_dict(plan),
    )
    await db.commit()
    return ok(_plan_dict(plan))


@router.patch("/plans/{plan_id}")
async def update_plan(plan_id: int, payload: dict, ctx: PlatformAdminContext, db: DbSession) -> dict:
    """修改套餐（价格、额度、上下架）。"""
    plan = (await db.execute(select(Plan).where(Plan.id == plan_id))).scalars().first()
    if plan is None:
        raise NotFoundError("套餐不存在")

    before = _plan_dict(plan)

    for field in ("name", "currency", "period", "features"):
        if field in payload:
            setattr(plan, field, payload[field])
    for field in ("price_cents", "quota_credits", "sort_order"):
        if field in payload:
            setattr(plan, field, int(payload[field] or 0))
    if "is_active" in payload:
        plan.is_active = bool(payload["is_active"])

    plan.updated_at = _now()

    await write_audit(
        db,
        tenant_id=ctx.tenant_id,
        user_id=ctx.user_id,
        action="plan.update",
        target_type="plan",
        target_id=str(plan.id),
        before=before,
        after=_plan_dict(plan),
    )
    await db.commit()
    return ok(_plan_dict(plan))


# ==================== 订单管理 ====================


@router.get("/orders")
async def list_orders(
    _ctx: PlatformAdminContext,
    db: DbSession,
    status: str | None = None,
    limit: int = Query(default=100, ge=1, le=500),
) -> dict:
    """全部订单（跨租户）。"""
    stmt = select(Order).order_by(Order.id.desc()).limit(limit)
    if status:
        stmt = stmt.where(Order.status == status)

    orders = list((await db.execute(stmt)).scalars().all())

    # 批量取用户名，避免 N+1
    user_ids = {o.user_id for o in orders}
    usernames: dict[int, str] = {}
    if user_ids:
        rows = (
            await db.execute(select(User.id, User.username).where(User.id.in_(user_ids)))
        ).all()
        usernames = {int(r[0]): str(r[1]) for r in rows}

    return ok(
        {
            "items": [_order_dict(o, usernames.get(o.user_id)) for o in orders],
            "total": len(orders),
        }
    )


@router.post("/orders/{order_no}/refund")
async def refund_order(
    order_no: str,
    ctx: PlatformAdminContext,
    db: DbSession,
    payload: dict | None = None,
) -> dict:
    """手动退款：扣回已发放额度并将订单置为 refunded。

    说明：真实资金退款需调用支付渠道退款接口（沙箱环境下仅做账务处理）。
    """
    order = (
        await db.execute(select(Order).where(Order.order_no == order_no))
    ).scalars().first()
    if order is None:
        raise NotFoundError("订单不存在")
    if order.status != "paid":
        raise BadRequestError(f"只有已支付订单可退款，当前状态：{order.status}")

    reason = str((payload or {}).get("reason") or "")

    plan = (
        await db.execute(select(Plan).where(Plan.id == order.plan_id))
    ).scalars().first()
    tenant = (
        await db.execute(select(Tenant).where(Tenant.id == order.tenant_id))
    ).scalars().first()
    if tenant is None:
        raise NotFoundError("订单归属租户不存在")

    now = _now()
    order.status = "refunded"
    order.refunded_at = now
    order.updated_at = now

    # 扣回积分（若用户已消耗导致不足，扣到 0 为止）
    if plan is not None and plan.quota_credits > 0:
        quota = QuotaService(db)
        # 积分按用户记账：扣回的是下单用户的钱包
        balance = await quota.get_balance(order.user_id)
        deduct = min(plan.quota_credits, balance)
        if deduct > 0:
            await quota.consume(
                tenant,
                user_id=order.user_id,
                amount=deduct,
                ref_type="refund",
                ref_id=order.order_no,
                remark=f"订单退款扣回额度{('：' + reason) if reason else ''}",
            )

    # 关闭订阅
    subscription = (
        await db.execute(
            select(Subscription).where(
                Subscription.tenant_id == order.tenant_id,
                Subscription.plan_id == order.plan_id,
                Subscription.status == "active",
            )
        )
    ).scalars().first()
    if subscription is not None:
        subscription.status = "canceled"
        subscription.updated_at = now

    await write_audit(
        db,
        tenant_id=ctx.tenant_id,
        user_id=ctx.user_id,
        action="order.refund",
        target_type="order",
        target_id=order.order_no,
        before={"status": "paid", "amount_cents": order.amount_cents},
        after={"status": "refunded", "reason": reason},
    )
    await db.commit()

    return ok(_order_dict(order))


# ==================== 工作区 ====================


@router.get("/workspaces")
async def list_workspaces(
    _ctx: PlatformAdminContext,
    db: DbSession,
    keyword: str | None = None,
    limit: int = Query(default=100, ge=1, le=500),
) -> dict:
    """工作区列表（个人与团队都列出来，`type` 仅作展示）。

    平台运营需要看到全部工作区：团队客户的价值远高于个人，
    按类型过滤会让运营面板看不到最该维护的那批客户。
    """
    stmt = (
        select(Tenant, func.count(User.id))
        .outerjoin(User, (User.tenant_id == Tenant.id) & User.deleted_at.is_(None))
        .group_by(Tenant.id)
        .order_by(Tenant.id.desc())
        .limit(limit)
    )
    if keyword:
        like = f"%{keyword}%"
        stmt = stmt.where((Tenant.name.like(like)) | (Tenant.slug.like(like)))

    rows = (await db.execute(stmt)).all()

    items = []
    for tenant, member_count in rows:
        balance = await _tenant_balance(db, tenant.id)
        items.append(
            {
                "id": tenant.id,
                "name": tenant.name,
                "slug": tenant.slug,
                "type": str(tenant.type.value if hasattr(tenant.type, "value") else tenant.type),
                "status": str(tenant.status.value if hasattr(tenant.status, "value") else tenant.status),
                "license_type": tenant.license_type,
                "member_count": int(member_count or 0),
                "balance": balance,
                "created_at": tenant.created_at.isoformat() if tenant.created_at else None,
            }
        )

    return ok({"items": items, "total": len(items)})


@router.post("/workspaces/{tenant_id}/quota")
async def adjust_workspace_quota(
    tenant_id: int,
    payload: dict,
    ctx: PlatformAdminContext,
    db: DbSession,
) -> dict:
    """手动调整工作区额度（正数赠送，负数扣减）。"""
    amount = int(payload.get("amount") or 0)
    if amount == 0:
        raise BadRequestError("调整额度不能为 0")

    tenant = (await db.execute(select(Tenant).where(Tenant.id == tenant_id))).scalars().first()
    if tenant is None:
        raise NotFoundError("工作区不存在")

    # 积分账本按用户记账，工作区维度调整统一落到 owner 名下
    owner = (
        await db.execute(
            select(User)
            .where(User.tenant_id == tenant_id, User.deleted_at.is_(None))
            .order_by(User.id)
            .limit(1)
        )
    ).scalars().first()
    if owner is None:
        raise NotFoundError("工作区下没有可用用户")

    quota = QuotaService(db)
    remark = str(payload.get("remark") or "平台手动调整")
    if amount > 0:
        balance = await quota.grant(
            tenant,
            user_id=owner.id,
            amount=amount,
            change_type="adjust",
            ref_type="admin",
            ref_id=str(ctx.user_id),
            remark=remark,
        )
    else:
        balance = await quota.consume(
            tenant,
            user_id=owner.id,
            amount=abs(amount),
            ref_type="admin",
            ref_id=str(ctx.user_id),
            remark=remark,
        )

    await write_audit(
        db,
        tenant_id=ctx.tenant_id,
        user_id=ctx.user_id,
        action="workspace.quota",
        target_type="tenant",
        target_id=str(tenant.id),
        after={"amount": amount, "balance": balance, "remark": remark, "user_id": owner.id},
    )
    await db.commit()
    return ok({"tenant_id": tenant.id, "user_id": owner.id, "balance": balance})


@router.patch("/workspaces/{tenant_id}")
async def update_workspace(
    tenant_id: int,
    payload: dict,
    ctx: PlatformAdminContext,
    db: DbSession,
) -> dict:
    """启用 / 禁用工作区。"""
    tenant = (await db.execute(select(Tenant).where(Tenant.id == tenant_id))).scalars().first()
    if tenant is None:
        raise NotFoundError("工作区不存在")

    before = {"status": str(tenant.status)}
    if "status" in payload:
        status = str(payload["status"])
        if status not in ("active", "suspended"):
            raise BadRequestError("状态只能是 active 或 suspended")
        tenant.status = status
    tenant.updated_at = _now()

    await write_audit(
        db,
        tenant_id=ctx.tenant_id,
        user_id=ctx.user_id,
        action="workspace.update",
        target_type="tenant",
        target_id=str(tenant.id),
        before=before,
        after={"status": str(tenant.status)},
    )
    await db.commit()
    return ok({"id": tenant.id, "status": str(tenant.status)})


# ==================== 用户维度（C 端用户管理） ====================


@router.get("/users")
async def list_users(
    _ctx: PlatformAdminContext,
    db: DbSession,
    keyword: str | None = None,
    limit: int = Query(default=50, ge=1, le=500),
    offset: int = Query(default=0, ge=0),
) -> dict:
    """跨工作区的用户列表（平台运营用）。

    与 `/workspaces` 的区别：那个按工作区聚合，这个按人展开。
    C 端化之后「一个用户一个工作区」，运营真正要操作的是人，不是工作区。
    """
    stmt = (
        select(User)
        .where(User.deleted_at.is_(None))
        .order_by(User.id.desc())
        .limit(limit)
        .offset(offset)
    )
    if keyword:
        like = f"%{keyword}%"
        stmt = stmt.where(
            (User.username.like(like))
            | (User.display_name.like(like))
            | (User.email.like(like))
            | (User.phone.like(like))
        )

    users = list((await db.execute(stmt)).scalars().all())
    quota = QuotaService(db)

    items = []
    for u in users:
        items.append(
            {
                "id": u.id,
                "tenant_id": u.tenant_id,
                "username": u.username,
                "display_name": u.display_name,
                "email": u.email,
                "phone": u.phone,
                "status": u.status,
                "role": str(u.role.value if hasattr(u.role, "value") else u.role),
                "is_platform_admin": u.is_platform_admin,
                "quota_monthly": u.quota_monthly,
                "balance": await quota.get_balance(u.id),
                "last_credit_grant_at": (
                    u.last_credit_grant_at.isoformat() if u.last_credit_grant_at else None
                ),
                "created_at": u.created_at.isoformat() if u.created_at else None,
            }
        )

    return ok({"items": items, "total": len(items)})


@router.post("/users/{user_id}/credits")
async def adjust_user_credits(
    user_id: int,
    payload: dict,
    ctx: PlatformAdminContext,
    db: DbSession,
) -> dict:
    """调整单个用户积分（正数发放，负数扣减）。"""
    amount = int(payload.get("amount") or 0)
    if amount == 0:
        raise BadRequestError("调整积分不能为 0")

    user = (
        await db.execute(select(User).where(User.id == user_id, User.deleted_at.is_(None)))
    ).scalars().first()
    if user is None:
        raise NotFoundError("用户不存在")

    tenant = (
        await db.execute(select(Tenant).where(Tenant.id == user.tenant_id))
    ).scalars().first()
    if tenant is None:
        raise NotFoundError("工作区不存在")

    quota = QuotaService(db)
    remark = str(payload.get("remark") or "平台手动调整")
    if amount > 0:
        balance = await quota.grant(
            tenant,
            user_id=user.id,
            amount=amount,
            change_type="adjust",
            ref_type="admin",
            ref_id=str(ctx.user_id),
            remark=remark,
        )
    else:
        balance = await quota.consume(
            tenant,
            user_id=user.id,
            amount=abs(amount),
            ref_type="admin",
            ref_id=str(ctx.user_id),
            remark=remark,
        )

    await write_audit(
        db,
        tenant_id=ctx.tenant_id,
        user_id=ctx.user_id,
        action="user.credits",
        target_type="user",
        target_id=str(user.id),
        after={"amount": amount, "balance": balance, "remark": remark},
    )
    await db.commit()
    return ok({"user_id": user.id, "balance": balance})


@router.post("/users/batch-credits")
async def batch_grant_credits(
    payload: dict,
    ctx: PlatformAdminContext,
    db: DbSession,
) -> dict:
    """批量给用户发放积分。

    参数：
    - user_ids: 用户 ID 列表（与 `all_users=true` 二选一）
    - all_users: 为真时给全部活跃用户发放（用于月度统一发放）
    - amount: 每人发放量（必须为正）
    - remark: 备注

    设计取舍：**不做全量事务**。上千个用户一个事务会长时间持锁，
    而且一个用户失败就整体回滚，运营无法判断谁到账了。
    改为逐个发放并收集结果，返回成功数与失败明细——
    批量发放是运营动作，可重试、可核对，比「全成功或全失败」更实用。
    """
    amount = int(payload.get("amount") or 0)
    if amount <= 0:
        raise BadRequestError("批量发放的积分必须为正数")

    all_users = bool(payload.get("all_users"))
    user_ids = payload.get("user_ids") or []
    if not all_users and not user_ids:
        raise BadRequestError("请指定 user_ids 或 all_users")
    if not isinstance(user_ids, list):
        raise BadRequestError("user_ids 必须是数组")

    remark = str(payload.get("remark") or "平台批量发放")

    stmt = select(User).where(User.deleted_at.is_(None), User.status == "active")
    if not all_users:
        try:
            ids = [int(x) for x in user_ids]
        except (TypeError, ValueError) as exc:
            raise BadRequestError("user_ids 必须是整数数组") from exc
        stmt = stmt.where(User.id.in_(ids))

    users = list((await db.execute(stmt)).scalars().all())
    if not users:
        raise NotFoundError("没有匹配的用户")

    tenant_ids = {u.tenant_id for u in users}
    tenants = {
        t.id: t
        for t in (
            await db.execute(select(Tenant).where(Tenant.id.in_(tenant_ids)))
        ).scalars().all()
    }

    quota = QuotaService(db)
    granted = 0
    failed: list[dict] = []
    for u in users:
        tenant = tenants.get(u.tenant_id)
        if tenant is None:
            failed.append({"user_id": u.id, "reason": "工作区不存在"})
            continue
        try:
            await quota.grant(
                tenant,
                user_id=u.id,
                amount=amount,
                change_type="grant",
                ref_type="admin_batch",
                ref_id=str(ctx.user_id),
                remark=remark,
            )
            granted += 1
        except Exception as exc:  # noqa: BLE001
            failed.append({"user_id": u.id, "reason": str(exc)})

    await write_audit(
        db,
        tenant_id=ctx.tenant_id,
        user_id=ctx.user_id,
        action="user.batch_credits",
        target_type="user",
        target_id="batch",
        after={
            "amount": amount,
            "granted": granted,
            "failed": len(failed),
            "remark": remark,
        },
    )
    await db.commit()
    return ok({"granted": granted, "failed": failed, "amount": amount})


@router.patch("/users/{user_id}")
async def update_user(
    user_id: int,
    payload: dict,
    ctx: PlatformAdminContext,
    db: DbSession,
) -> dict:
    """修改用户：平台管理员权限、启用/禁用状态、重置密码。

    三个字段独立可选，只更新传入的部分：
    - `is_platform_admin`：授予/取消平台运营权限
    - `status`：active / disabled，禁用后拒绝登录
    - `new_password`：重置密码，同时吊销该用户全部在线会话

    安全约束：
    - 不能取消自己的平台管理员权限（避免把自己锁在外面）
    - 不能禁用自己的账号
    """
    user = (
        await db.execute(select(User).where(User.id == user_id, User.deleted_at.is_(None)))
    ).scalars().first()
    if user is None:
        raise NotFoundError("用户不存在")

    before: dict[str, object] = {
        "is_platform_admin": user.is_platform_admin,
        "status": user.status,
    }
    changed: dict[str, object] = {}

    if "is_platform_admin" in payload:
        target = bool(payload["is_platform_admin"])
        if user.id == ctx.user_id and not target:
            raise BadRequestError("不能取消自己的平台管理员权限")
        if target != user.is_platform_admin:
            user.is_platform_admin = target
            changed["is_platform_admin"] = target

    if "status" in payload:
        status = str(payload["status"])
        if status not in ("active", "disabled"):
            raise BadRequestError("状态只能是 active 或 disabled")
        if user.id == ctx.user_id and status != "active":
            raise BadRequestError("不能禁用自己的账号")
        if status != user.status:
            user.status = status
            changed["status"] = status

    if "new_password" in payload:
        new_password = str(payload["new_password"])
        if len(new_password) < 8:
            raise BadRequestError("密码至少 8 位")
        from app.core.security import hash_password

        user.password_hash = hash_password(new_password)
        changed["password_reset"] = True
        # 重置密码后强制下线，避免旧令牌继续可用
        await db.execute(
            UserSession.__table__.update()
            .where(
                UserSession.user_id == user.id,
                UserSession.revoked_at.is_(None),
            )
            .values(revoked_at=_now())
        )

    if not changed:
        raise BadRequestError("没有需要修改的字段")

    user.updated_at = _now()

    await write_audit(
        db,
        tenant_id=ctx.tenant_id,
        user_id=ctx.user_id,
        action="user.role" if "is_platform_admin" in changed else "user.status",
        target_type="user",
        target_id=str(user.id),
        before=before,
        after=changed,
    )
    await db.commit()
    return ok(
        {
            "id": user.id,
            "is_platform_admin": user.is_platform_admin,
            "status": user.status,
            "password_reset": bool(changed.get("password_reset")),
        }
    )


@router.get("/users/{user_id}/detail")
async def user_detail(
    user_id: int,
    _ctx: PlatformAdminContext,
    db: DbSession,
) -> dict:
    """用户详情聚合：资料 + 积分流水 + 订单 + 邀请关系。

    运营处理工单时需要一屏看全，避免在多个 Tab 之间来回跳。
    """
    user = (
        await db.execute(select(User).where(User.id == user_id, User.deleted_at.is_(None)))
    ).scalars().first()
    if user is None:
        raise NotFoundError("用户不存在")

    quota = QuotaService(db)
    balance = await quota.get_balance(user.id)
    ledger = await quota.list_ledger(user.id, limit=20)

    orders = list(
        (
            await db.execute(
                select(Order)
                .where(Order.user_id == user.id)
                .order_by(Order.id.desc())
                .limit(20)
            )
        )
        .scalars()
        .all()
    )

    # 邀请关系：该用户邀请了谁、被谁邀请
    invited_rows = list(
        (
            await db.execute(
                select(InviteRelation).where(InviteRelation.inviter_user_id == user.id)
            )
        )
        .scalars()
        .all()
    )
    invited_ids = [r.invited_user_id for r in invited_rows]
    invited_users: dict[int, User] = {}
    if invited_ids:
        rows = (
            await db.execute(select(User).where(User.id.in_(invited_ids)))
        ).scalars().all()
        invited_users = {u.id: u for u in rows}

    inviter = (
        await db.execute(
            select(InviteRelation).where(InviteRelation.invited_user_id == user.id)
        )
    ).scalars().first()
    inviter_user = None
    if inviter is not None:
        inviter_user = (
            await db.execute(select(User).where(User.id == inviter.inviter_user_id))
        ).scalars().first()

    return ok(
        {
            "user": {
                "id": user.id,
                "tenant_id": user.tenant_id,
                "username": user.username,
                "display_name": user.display_name,
                "email": user.email,
                "phone": user.phone,
                "role": str(user.role.value if hasattr(user.role, "value") else user.role),
                "status": user.status,
                "is_platform_admin": user.is_platform_admin,
                "quota_monthly": user.quota_monthly,
                "balance": balance,
                "last_credit_grant_at": (
                    user.last_credit_grant_at.isoformat() if user.last_credit_grant_at else None
                ),
                "last_login_at": (
                    user.last_login_at.isoformat() if user.last_login_at else None
                ),
                "created_at": user.created_at.isoformat() if user.created_at else None,
            },
            "ledger": [
                {
                    "id": row.id,
                    "change_type": row.change_type,
                    "amount": row.amount,
                    "balance_after": row.balance_after,
                    "remark": row.remark,
                    "created_at": row.created_at.isoformat() if row.created_at else None,
                }
                for row in ledger
            ],
            "orders": [
                {
                    "order_no": o.order_no,
                    "amount_cents": o.amount_cents,
                    "status": o.status,
                    "created_at": o.created_at.isoformat() if o.created_at else None,
                }
                for o in orders
            ],
            "invites": {
                "invited": [
                    {
                        "user_id": r.invited_user_id,
                        "username": (
                            invited_users[r.invited_user_id].username
                            if r.invited_user_id in invited_users
                            else None
                        ),
                        "status": r.status,
                        "created_at": r.created_at.isoformat() if r.created_at else None,
                    }
                    for r in invited_rows
                ],
                "inviter": (
                    {
                        "user_id": inviter_user.id,
                        "username": inviter_user.username,
                    }
                    if inviter_user is not None
                    else None
                ),
            },
        }
    )


# ==================== 兑换码 ====================


@router.post("/redemption-codes")
async def create_redemption_codes(
    payload: dict,
    ctx: PlatformAdminContext,
    db: DbSession,
) -> dict:
    """批量生成兑换码。

    参数：credits（每张面值）、count（生成张数）、max_uses（每张可用次数）、
    expires_at（可选，ISO 字符串）、remark。
    """
    from app.models.billing import RedemptionCode
    from app.services.credits import generate_redeem_code

    credits = int(payload.get("credits") or 0)
    count = int(payload.get("count") or 0)
    if credits <= 0:
        raise BadRequestError("积分面值必须为正数")
    if not 1 <= count <= 1000:
        raise BadRequestError("单次生成数量需在 1~1000 之间")

    max_uses = int(payload.get("max_uses") or 1)
    if max_uses < 1:
        raise BadRequestError("每张可用次数至少为 1")

    expires_raw = payload.get("expires_at")
    expires_at: datetime | None = None
    if expires_raw:
        try:
            expires_at = datetime.fromisoformat(str(expires_raw))
        except ValueError as exc:
            raise BadRequestError("expires_at 必须是 ISO 时间字符串") from exc

    batch_id = f"B{_now().strftime('%Y%m%d%H%M%S')}{secrets.token_hex(3).upper()}"
    remark = str(payload.get("remark") or "")
    now = _now()

    codes: list[str] = []
    seen: set[str] = set()
    while len(codes) < count:
        code = generate_redeem_code()
        # 同批次内去重；跨批次重复由数据库唯一约束兜底
        if code in seen:
            continue
        seen.add(code)
        codes.append(code)

    for code in codes:
        db.add(
            RedemptionCode(
                tenant_id=ctx.tenant_id,
                code=code,
                credits=credits,
                batch_id=batch_id,
                max_uses=max_uses,
                used_count=0,
                expires_at=expires_at,
                remark=remark,
                created_at=now,
            )
        )

    await write_audit(
        db,
        tenant_id=ctx.tenant_id,
        user_id=ctx.user_id,
        action="redemption.create",
        target_type="redemption_batch",
        target_id=batch_id,
        after={"credits": credits, "count": count, "max_uses": max_uses},
    )
    await db.commit()
    return ok({"batch_id": batch_id, "codes": codes, "credits": credits, "count": count})


@router.get("/redemption-codes")
async def list_redemption_codes(
    _ctx: PlatformAdminContext,
    db: DbSession,
    batch_id: str | None = None,
    limit: int = Query(default=100, ge=1, le=500),
) -> dict:
    """兑换码列表（可按批次筛选）。"""
    from app.models.billing import RedemptionCode

    stmt = select(RedemptionCode).order_by(RedemptionCode.id.desc()).limit(limit)
    if batch_id:
        stmt = stmt.where(RedemptionCode.batch_id == batch_id)

    rows = list((await db.execute(stmt)).scalars().all())
    return ok(
        {
            "items": [
                {
                    "id": r.id,
                    "code": r.code,
                    "credits": r.credits,
                    "batch_id": r.batch_id,
                    "max_uses": r.max_uses,
                    "used_count": r.used_count,
                    "expires_at": r.expires_at.isoformat() if r.expires_at else None,
                    "remark": r.remark,
                    "created_at": r.created_at.isoformat() if r.created_at else None,
                }
                for r in rows
            ]
        }
    )


# ==================== 收入看板 ====================


@router.get("/revenue")
async def revenue_overview(
    _ctx: PlatformAdminContext,
    db: DbSession,
    days: int = Query(default=30, ge=1, le=365),
) -> dict:
    """收入看板：GMV、订单数、付费工作区、ARPU、套餐分布。

    ARPU 按**工作区**算（一个团队一次付费 = 一个付费方），同时保留付费人数供参考。
    """
    since = _now() - timedelta(days=days)

    paid_rows = list(
        (
            await db.execute(
                select(Order).where(Order.status == "paid", Order.paid_at >= since)
            )
        ).scalars().all()
    )

    gmv = sum(o.amount_cents for o in paid_rows)
    order_count = len(paid_rows)
    paying_users = len({o.user_id for o in paid_rows})
    paying_workspaces = len({o.tenant_id for o in paid_rows})
    arpu = int(gmv / paying_workspaces) if paying_workspaces > 0 else 0

    # 按套餐分布
    plans = {p.id: p for p in (await db.execute(select(Plan))).scalars().all()}
    by_plan: dict[int, dict] = {}
    for order in paid_rows:
        bucket = by_plan.setdefault(
            order.plan_id,
            {
                "plan_id": order.plan_id,
                "plan_name": plans[order.plan_id].name if order.plan_id in plans else "已删除套餐",
                "orders": 0,
                "revenue_cents": 0,
            },
        )
        bucket["orders"] += 1
        bucket["revenue_cents"] += order.amount_cents

    # 平台发出的额度总量（成本侧指标）
    granted = (
        await db.execute(
            select(func.coalesce(func.sum(QuotaLedger.amount), 0)).where(
                QuotaLedger.amount > 0,
                QuotaLedger.created_at >= since,
            )
        )
    ).scalar()
    consumed = (
        await db.execute(
            select(func.coalesce(func.sum(QuotaLedger.amount), 0)).where(
                QuotaLedger.amount < 0,
                QuotaLedger.created_at >= since,
            )
        )
    ).scalar()

    return ok(
        {
            "days": days,
            "gmv_cents": gmv,
            "orders": order_count,
            "paying_users": paying_users,
            "paying_workspaces": paying_workspaces,
            "arpu_cents": arpu,
            "granted_credits": int(granted or 0),
            "consumed_credits": abs(int(consumed or 0)),
            "by_plan": sorted(by_plan.values(), key=lambda x: -x["revenue_cents"]),
        }
    )
