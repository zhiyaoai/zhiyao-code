"""C 端业务接口：套餐、订单、支付、个人中心。

对应 docs/01-PRD.md §3.5 场景 E。

设计：
- 支付渠道由后台配置决定（真实渠道 / 沙箱）
- 订单状态机：pending → paid → (refunded / failed / closed)
- 回调必须幂等，额度到账与订单状态同事务
"""

from __future__ import annotations

import logging
from datetime import datetime, timezone

from fastapi import APIRouter, Request
from sqlalchemy import select

from app.api.deps import CurrentContext, DbSession
from app.core.response import BadRequestError, ForbiddenError, NotFoundError, ok
from app.models.billing import Order, Plan, Subscription, UsageLog
from app.models.tenant import Tenant, User
from app.schemas.billing import OrderCreateRequest, PlanFeatures
from app.services.model_scope import get_platform_tenant, resolve_config_tenant_id
from app.services.payment import PaymentService
from app.services.quota import QuotaService

logger = logging.getLogger(__name__)

router = APIRouter(tags=["billing"])


def _now() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


def _plan_dict(p: Plan) -> dict:
    """套餐输出。

    `features` 统一走 PlanFeatures 规范化：历史数据只有 `{desc, support}`，
    新数据多了 `highlights / badge / original_price_cents`。
    规范化后前端永远拿到完整字段，不用判空也不用猜。
    用 `model_validate` 而不是手工 get：脏数据（比如 highlights 写成字符串）
    会在这里被 Pydantic 拦下并给默认值，而不是把坏结构透到前端。
    """
    features = PlanFeatures.model_validate(p.features or {})
    return {
        "id": p.id,
        "code": p.code,
        "name": p.name,
        "price_cents": p.price_cents,
        "currency": p.currency,
        "period": p.period,
        "quota_credits": p.quota_credits,
        "features": features.model_dump(),
    }


def _order_dict(o: Order) -> dict:
    return {
        "id": o.id,
        "order_no": o.order_no,
        "plan_id": o.plan_id,
        "amount_cents": o.amount_cents,
        "currency": o.currency,
        "status": o.status,
        "pay_channel": o.pay_channel,
        "paid_at": o.paid_at.isoformat() if o.paid_at else None,
        "created_at": o.created_at.isoformat() if o.created_at else None,
    }


# ==================== 套餐 ====================


@router.get("/plans")
async def list_plans(db: DbSession) -> dict:
    """套餐列表（公开接口，供落地页展示）。"""
    plans = list(
        (
            await db.execute(
                select(Plan).where(Plan.is_active.is_(True)).order_by(Plan.sort_order, Plan.id)
            )
        ).scalars().all()
    )
    return ok({"items": [_plan_dict(p) for p in plans]})


# ==================== 订单 ====================


@router.post("/orders")
async def create_order(
    payload: OrderCreateRequest,
    db: DbSession,
    ctx: CurrentContext,
) -> dict:
    """创建订单并返回支付参数。

    订单与额度记在用户自己的租户；支付渠道配置从平台租户读取。
    """
    platform = await get_platform_tenant(db)
    service = PaymentService(
        db,
        ctx.tenant_id,
        config_tenant_id=platform.id if platform else ctx.tenant_id,
    )
    order = await service.create_order(user_id=ctx.user_id, plan_id=payload.plan_id)
    pay_params = await service.build_pay_params(order)
    await db.commit()

    return ok({"order": _order_dict(order), "pay": pay_params})


@router.get("/orders")
async def list_orders(db: DbSession, ctx: CurrentContext) -> dict:
    """我的订单列表。"""
    orders = list(
        (
            await db.execute(
                select(Order)
                .where(Order.tenant_id == ctx.tenant_id, Order.user_id == ctx.user_id)
                .order_by(Order.id.desc())
                .limit(50)
            )
        ).scalars().all()
    )
    return ok({"items": [_order_dict(o) for o in orders]})


@router.get("/orders/{order_no}")
async def get_order(order_no: str, db: DbSession, ctx: CurrentContext) -> dict:
    """订单详情。"""
    order = (
        await db.execute(
            select(Order).where(
                Order.order_no == order_no,
                Order.tenant_id == ctx.tenant_id,
                Order.user_id == ctx.user_id,
            )
        )
    ).scalars().first()
    if order is None:
        raise NotFoundError("订单不存在")
    return ok(_order_dict(order))


@router.post("/orders/{order_no}/sandbox-pay")
async def sandbox_pay(order_no: str, db: DbSession, ctx: CurrentContext) -> dict:
    """沙箱支付：模拟支付成功。

    仅在未配置真实支付渠道时可用，生产环境应禁用。
    """
    from app.core.config import get_settings

    settings = get_settings()
    if settings.app_env == "production":
        raise ForbiddenError("生产环境禁止使用沙箱支付")

    platform = await get_platform_tenant(db)
    service = PaymentService(
        db,
        ctx.tenant_id,
        config_tenant_id=platform.id if platform else ctx.tenant_id,
    )
    channel = await service.get_active_channel()
    if channel is not None:
        raise BadRequestError("已配置真实支付渠道，请使用真实支付")

    order = await service.mark_paid(
        order_no=order_no,
        trade_no=f"SANDBOX-{order_no}",
        channel="manual",
    )
    await db.commit()

    return ok({"order": _order_dict(order), "message": "沙箱支付成功，额度已到账"})


# ==================== 支付回调 ====================


@router.post("/payments/notify/{provider}")
async def payment_notify(provider: str, request: Request, db: DbSession) -> dict:
    """支付回调（第三方服务器调用，无需 JWT）。

    安全：
    1. 必须验签，验签失败直接拒绝
    2. 幂等：重复回调不重复发额度
    3. 从订单号反查租户，做租户隔离
    """
    raw_body = await request.body()

    try:
        payload = await request.json()
    except Exception as exc:  # noqa: BLE001
        raise BadRequestError("回调报文格式错误") from exc

    order_no = payload.get("out_trade_no") or payload.get("order_no")
    if not order_no:
        raise BadRequestError("回调缺少订单号")

    # 从订单号反查订单（平台级查询，回调无 JWT）
    order = (
        await db.execute(select(Order).where(Order.order_no == order_no))
    ).scalars().first()
    if order is None:
        raise NotFoundError("订单不存在")

    service = PaymentService(db, order.tenant_id, config_tenant_id=order.tenant_id)

    # 验签
    if provider == "wechat":
        signature = payload.get("sign") or request.headers.get("Wechatpay-Signature", "")
        timestamp = payload.get("time_stamp") or request.headers.get("Wechatpay-Timestamp", "")
        nonce = payload.get("nonce_str") or request.headers.get("Wechatpay-Nonce", "")
        from app.models.settings import PaymentConfig

        # 渠道配置归属平台租户（所有工作区共用同一套渠道）
        order_tenant = (
            await db.execute(select(Tenant).where(Tenant.id == order.tenant_id))
        ).scalars().first()
        config_tenant_id = (
            await resolve_config_tenant_id(db, order_tenant)
            if order_tenant is not None
            else order.tenant_id
        )

        config = (
            await db.execute(
                select(PaymentConfig).where(
                    PaymentConfig.tenant_id == config_tenant_id,
                    PaymentConfig.provider == "wechat",
                    PaymentConfig.enabled.is_(True),
                )
            )
        ).scalars().first()

        if config is None or not config.secret_cipher:
            raise BadRequestError("微信支付未配置，拒绝回调")

        from app.core.security import decrypt_secret

        api_key = decrypt_secret(config.secret_cipher)
        if not PaymentService.verify_wechat_signature(
            body=raw_body,
            timestamp=timestamp,
            nonce=nonce,
            signature=signature,
            api_key=api_key,
        ):
            logger.warning("微信回调验签失败: order=%s", order_no)
            raise ForbiddenError("签名校验失败")
    else:
        # 支付宝等：未接入 RSA 验签前一律拒绝，避免伪造回调
        logger.warning("未支持的支付渠道回调: %s", provider)
        raise BadRequestError(f"不支持的支付渠道: {provider}")

    trade_no = payload.get("transaction_id") or payload.get("trade_no")
    await service.mark_paid(order_no=order_no, trade_no=trade_no, channel=provider)
    await db.commit()

    return ok({"message": "success"})


# ==================== 个人中心 ====================


@router.get("/account/overview")
async def account_overview(db: DbSession, ctx: CurrentContext) -> dict:
    """个人中心概览：余额、订阅、近期用量。"""
    tenant = (
        await db.execute(select(Tenant).where(Tenant.id == ctx.tenant_id))
    ).scalars().first()
    user = (
        await db.execute(
            select(User).where(User.id == ctx.user_id, User.tenant_id == ctx.tenant_id)
        )
    ).scalars().first()
    if tenant is None or user is None:
        raise NotFoundError("用户不存在")

    quota = QuotaService(db)
    # 余额按用户记账（C 端语义），同时把后台配置的月度免费积分补发一次
    await quota.grant_monthly_if_due(user)
    balance = await quota.get_balance(ctx.user_id)

    subscription = (
        await db.execute(
            select(Subscription)
            .where(
                Subscription.tenant_id == ctx.tenant_id,
                Subscription.status == "active",
            )
            .order_by(Subscription.id.desc())
            .limit(1)
        )
    ).scalars().first()

    plan = None
    if subscription is not None:
        plan = (
            await db.execute(select(Plan).where(Plan.id == subscription.plan_id))
        ).scalars().first()

    # 近 30 天用量
    from datetime import timedelta

    since = _now() - timedelta(days=30)
    usage_rows = list(
        (
            await db.execute(
                select(UsageLog).where(
                    UsageLog.tenant_id == ctx.tenant_id,
                    UsageLog.user_id == ctx.user_id,
                    UsageLog.created_at >= since,
                )
            )
        ).scalars().all()
    )
    total_tokens = sum(r.tokens_input + r.tokens_output for r in usage_rows)
    total_cost = sum(r.cost_credits for r in usage_rows)

    return ok(
        {
            "balance": balance,
            "user": {
                "username": user.username,
                "display_name": user.display_name,
                "email": user.email,
            },
            "subscription": (
                {
                    "plan_id": subscription.plan_id,
                    "plan_name": plan.name if plan else None,
                    "period_end": subscription.current_period_end.isoformat(),
                    "cancel_at_period_end": subscription.cancel_at_period_end,
                }
                if subscription
                else None
            ),
            "usage_30d": {
                "calls": len(usage_rows),
                "tokens": total_tokens,
                "cost": total_cost,
            },
        }
    )
