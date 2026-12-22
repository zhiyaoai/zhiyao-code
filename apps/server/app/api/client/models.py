"""模型与额度查询接口。"""

from __future__ import annotations

from fastapi import APIRouter
from sqlalchemy import select

from app.api.deps import CurrentTenantSession, DbSession
from app.core.response import NotFoundError, ok
from app.models.model_config import ApiKey, ModelConfig
from app.models.tenant import Tenant, User
from app.services.model_scope import get_platform_tenant, resolve_pool_tenant_id
from app.services.quota import QuotaService

router = APIRouter(tags=["models"])


async def _visible_models(ts: CurrentTenantSession, db: DbSession) -> list[ModelConfig]:
    """当前工作区可见的模型：自有模型 + 平台池模型。

    B 端 C 化后不再按租户类型二选一：
    - 有自有模型的团队能看到自己的
    - 个人工作区能看到平台池的
    - 两者都有时合并展示（个人租户升级为团队时会出现）
    """
    tenant = (
        await db.execute(select(Tenant).where(Tenant.id == ts.ctx.tenant_id))
    ).scalars().first()
    if tenant is None:
        return []

    own = list(
        (
            await db.execute(
                select(ModelConfig)
                .where(
                    ModelConfig.tenant_id == ts.ctx.tenant_id,
                    ModelConfig.status == "active",
                )
                .order_by(ModelConfig.id)
            )
        )
        .scalars()
        .all()
    )

    platform_id = await resolve_pool_tenant_id(db, tenant)
    if platform_id is None:
        return own

    shared = list(
        (
            await db.execute(
                select(ModelConfig)
                .where(
                    ModelConfig.tenant_id == platform_id,
                    ModelConfig.status == "active",
                )
                .order_by(ModelConfig.id)
            )
        )
        .scalars()
        .all()
    )

    # 去重（同名以自有为准）
    own_names = {m.name for m in own}
    return own + [m for m in shared if m.name not in own_names]


async def _billing_marks(
    ts: CurrentTenantSession,
    db: DbSession,
    models: list[ModelConfig],
) -> dict[int, str]:
    """每个模型的计费方式：有自有 Key → byok；否则 platform。

    **关键边界：平台租户自己不算 BYOK**。
    BYOK 的语义是「工作区自带 Key，绕过平台计费」；而平台租户
    （slug=default）持有的 Key 就是平台 Key 池本身，把它算成 byok
    会让平台管理员看到「不限量」，掩盖后台刚设置的真实余额
    （用户反馈：后台给 admin 设了积分，前台却显示不限量）。

    之前这里只判断「当前租户在该模型下有 active Key」，对普通工作区
    是正确的，对平台租户则恒为真——平台模型与平台 Key 同属 default。
    """
    if not models:
        return {}

    platform = await get_platform_tenant(db)
    if platform is not None and platform.id == ts.ctx.tenant_id:
        return {m.id: "platform" for m in models}

    rows = (
        await db.execute(
            select(ApiKey.model_config_id)
            .where(
                ApiKey.tenant_id == ts.ctx.tenant_id,
                ApiKey.status == "active",
                ApiKey.model_config_id.in_([m.id for m in models]),
            )
            .distinct()
        )
    ).all()
    own_with_key = {int(r[0]) for r in rows}

    return {m.id: ("byok" if m.id in own_with_key else "platform") for m in models}


@router.get("/models")
async def list_models(ts: CurrentTenantSession, db: DbSession) -> dict:
    """当前工作区可用模型列表。

    附加 `billing` 字段告诉前端本次调用是扣额度还是走自有 Key。
    红线：绝不返回 base_url 与任何 Key 信息。
    """
    models = await _visible_models(ts, db)
    marks = await _billing_marks(ts, db, models)

    return ok(
        {
            "items": [
                {
                    "id": m.id,
                    "name": m.name,
                    "provider": m.provider,
                    "protocol": m.protocol,
                    "model_name": m.model_name,
                    "capabilities": m.capabilities,
                    "context_window": m.context_window,
                    # 与 /api/admin/models 保持同一口径（1.0 = 标准速度）。
                    # 库内存的是 ×100 的整数，对外一律还原成倍率，
                    # 否则前端要各自 /100，口径分裂必然出错。
                    "credit_multiplier": (m.credit_multiplier or 100) / 100,
                    "max_iterations": m.max_iterations or 200,
                    "thinking_param": m.thinking_param,
                    "thinking_values": m.thinking_values or [],
                    "is_default": m.is_default,
                    "billing": marks.get(m.id, "platform"),
                    "owned": m.tenant_id == ts.ctx.tenant_id,
                }
                for m in models
            ]
        }
    )


@router.get("/models/default")
async def default_model(ts: CurrentTenantSession, db: DbSession) -> dict:
    """默认模型。"""
    models = await _visible_models(ts, db)
    if not models:
        return ok({"default_model": None})

    model = next((m for m in models if m.is_default), models[0])
    if model is None:
        return ok({"default_model": None})

    return ok(
        {
            "default_model": {
                "id": model.id,
                "name": model.name,
                "model_name": model.model_name,
            }
        }
    )


@router.get("/account/quota")
async def my_quota(ts: CurrentTenantSession, db: DbSession) -> dict:
    """我的积分余额。

    计费方式下沉到模型级后，不再有"整个租户无限额度"的概念；
    `platform_models` / `byok_models` 告诉前端当前有多少模型走哪条路径。

    余额按**用户**记账（C 端语义），同时顺带补发月度免费积分。
    """
    service = QuotaService(db)

    user = (
        await db.execute(
            select(User).where(User.id == ts.ctx.user_id, User.deleted_at.is_(None))
        )
    ).scalars().first()
    if user is None:
        raise NotFoundError("用户不存在")

    await service.grant_monthly_if_due(user)
    balance = await service.get_balance(user.id)
    await db.commit()

    models = await _visible_models(ts, db)
    marks = await _billing_marks(ts, db, models)
    byok_count = sum(1 for v in marks.values() if v == "byok")

    # 兼容旧字段：仅当全部模型都走自有 Key 时才视为"不限"
    unlimited = len(models) > 0 and byok_count == len(models)

    return ok(
        {
            "balance": balance,
            "unlimited": unlimited,
            "total_models": len(models),
            "byok_models": byok_count,
            "platform_models": len(models) - byok_count,
            "platform_tenant": (await get_platform_tenant(db)) is not None,
        }
    )
