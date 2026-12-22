"""C 端积分接口：余额、流水、兑换码、邀请。

与 billing.py 的分工：
- billing.py 负责「钱 → 积分」的购买链路（套餐、订单、支付回调）
- 本文件负责「积分本身」的查询与免费获取（兑换码、邀请）

积分账本按用户记账（见 services/quota.py）。
"""

from __future__ import annotations

from fastapi import APIRouter
from sqlalchemy import select

from app.api.deps import CurrentContext, DbSession
from app.core.response import NotFoundError, ok
from app.models.billing import InviteRelation
from app.models.tenant import Tenant, User
from app.services.credits import InviteService, RedemptionService
from app.services.quota import QuotaService
from app.utils.invite import encode_invite_code

router = APIRouter(prefix="/credits", tags=["credits"])


async def _load_user(db: DbSession, ctx: CurrentContext) -> tuple[User, Tenant]:
    user = (
        await db.execute(
            select(User).where(User.id == ctx.user_id, User.deleted_at.is_(None))
        )
    ).scalars().first()
    if user is None:
        raise NotFoundError("用户不存在")
    tenant = (
        await db.execute(select(Tenant).where(Tenant.id == user.tenant_id))
    ).scalars().first()
    if tenant is None:
        raise NotFoundError("工作区不存在")
    return user, tenant


@router.get("/balance")
async def get_balance(db: DbSession, ctx: CurrentContext) -> dict:
    """我的积分余额。

    顺带补发月度免费积分：用户来查余额时是最自然的补发时机，
    不需要额外定时任务。
    """
    user, _ = await _load_user(db, ctx)
    quota = QuotaService(db)
    granted = await quota.grant_monthly_if_due(user)
    balance = await quota.get_balance(user.id)
    await db.commit()

    return ok(
        {
            "balance": balance,
            "monthly": user.quota_monthly,
            "monthly_granted_now": granted,
        }
    )


@router.get("/ledger")
async def list_ledger(
    db: DbSession,
    ctx: CurrentContext,
    limit: int = 50,
    offset: int = 0,
) -> dict:
    """我的积分流水（时间倒序）。"""
    user, _ = await _load_user(db, ctx)
    quota = QuotaService(db)
    rows = await quota.list_ledger(
        user.id, limit=max(1, min(limit, 200)), offset=max(0, offset)
    )
    return ok(
        {
            "items": [
                {
                    "id": r.id,
                    "change_type": r.change_type,
                    "amount": r.amount,
                    "balance_after": r.balance_after,
                    "remark": r.remark,
                    "created_at": r.created_at.isoformat() if r.created_at else None,
                }
                for r in rows
            ]
        }
    )


@router.post("/redeem")
async def redeem(payload: dict, db: DbSession, ctx: CurrentContext) -> dict:
    """兑换码兑换。"""
    code = str(payload.get("code") or "").strip()
    user, tenant = await _load_user(db, ctx)
    credits = await RedemptionService(db).redeem(user=user, tenant=tenant, code=code)
    quota = QuotaService(db)
    balance = await quota.get_balance(user.id)
    await db.commit()
    return ok({"credits": credits, "balance": balance})


@router.get("/invite")
async def invite_info(db: DbSession, ctx: CurrentContext) -> dict:
    """我的邀请码与邀请记录。

    邀请码由 user_id 编码而来，不落库；这里实时算出来返回。
    """
    user, _ = await _load_user(db, ctx)

    relations = list(
        (
            await db.execute(
                select(InviteRelation)
                .where(InviteRelation.inviter_user_id == user.id)
                .order_by(InviteRelation.id.desc())
                .limit(50)
            )
        ).scalars().all()
    )

    invited_ids = [r.invited_user_id for r in relations]
    invited_users: dict[int, User] = {}
    if invited_ids:
        rows = (
            await db.execute(select(User).where(User.id.in_(invited_ids)))
        ).scalars().all()
        invited_users = {u.id: u for u in rows}

    total_rewarded = sum(r.credits_granted for r in relations)

    return ok(
        {
            "code": encode_invite_code(user.id),
            "total_rewarded": total_rewarded,
            "items": [
                {
                    "invited_user_id": r.invited_user_id,
                    "invited_name": (
                        invited_users[r.invited_user_id].display_name
                        if r.invited_user_id in invited_users
                        else "已注销用户"
                    ),
                    "status": r.status,
                    "credits_granted": r.credits_granted,
                    "created_at": r.created_at.isoformat() if r.created_at else None,
                }
                for r in relations
            ],
        }
    )
