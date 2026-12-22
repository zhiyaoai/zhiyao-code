"""管理端：模型配置与 API Key 池（平台管理员专属）。

对应 docs/05-API规范.md §7.2。

C 端化后的权限模型：
- **模型池与 Key 由平台管理员维护**，普通用户无权增删改
- 普通用户通过 `/api/client/models` 只读选用平台模型
- 普通用户想自带 Key，走桌面端本地自定义模型（BYOK，不扣积分）

为什么不是「工作区管理员」：C 端一个用户一个工作区，注册即 owner，
用 owner/admin 判权等于对所有用户开放。真正的边界是 `is_platform_admin`。

B 端 C 化后的权限模型：
- 每个人/团队都能看平台池模型（只读）并**挂自己的 Key**（自动切 BYOK 计费）
- 自有模型可增删改
- 平台池模型由平台管理员维护，工作区管理员不能改

安全红线：
1. Key 明文只在创建请求中出现一次，落库前立即 Fernet 加密
2. 任何查询接口只返回 key_hint（末 4 位），永不返回明文或密文
3. 所有操作强制租户隔离（TenantSession）
"""

from __future__ import annotations

from datetime import datetime, timezone

from fastapi import APIRouter
from sqlalchemy import select

from app.api.deps import CurrentTenantSession, DbSession, PlatformAdminContext
from app.core.response import BadRequestError, ConflictError, NotFoundError, ok
from app.core.security import encrypt_secret
from app.models.model_config import ApiKey, ModelConfig
from app.models.tenant import Tenant
from app.schemas.common import (
    ApiKeyCreateRequest,
    ModelCreateRequest,
    ModelUpdateRequest,
)
from app.services.audit import write_audit
from app.services.keypool import key_pool
from app.services.model_scope import resolve_pool_tenant_id

router = APIRouter(tags=["admin-models"])


def _now() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


def _key_hint(plaintext: str) -> str:
    """取末 4 位作为提示（不足以泄露密钥）。"""
    return plaintext[-4:] if len(plaintext) >= 4 else ""


def _model_dict(m: ModelConfig, *, owned: bool = True) -> dict:
    """模型对外表示（不含任何敏感字段）。

    平台池模型不返回 `base_url`：地址属于平台内部架构信息，
    观察者只需要知道"该模型可用"，配 Key 也不需要知道上游地址。
    """
    return {
        "id": m.id,
        "name": m.name,
        "provider": m.provider,
        "protocol": m.protocol,
        "model_name": m.model_name,
        "base_url": m.base_url if owned else "",
        "capabilities": m.capabilities,
        "max_tokens": m.max_tokens,
        "temperature": (m.temperature or 0) / 100,
        "context_window": m.context_window,
        "credit_multiplier": (m.credit_multiplier or 100) / 100,
        "max_iterations": m.max_iterations or 200,
        "thinking_param": m.thinking_param,
        "thinking_values": m.thinking_values or [],
        "is_default": m.is_default,
        "status": m.status,
        "owned": owned,
    }


def _key_dict(k: ApiKey) -> dict:
    """Key 对外表示：只含 hint，绝不含 key_cipher。"""
    return {
        "id": k.id,
        "model_config_id": k.model_config_id,
        "key_hint": k.key_hint,
        "weight": k.weight,
        "status": k.status,
        "fail_count": k.fail_count,
        "last_used_at": k.last_used_at.isoformat() if k.last_used_at else None,
    }


# ==================== 模型 ====================


@router.get("/models")
async def list_models(
    ts: CurrentTenantSession,
    db: DbSession,
    _ctx: PlatformAdminContext,
) -> dict:
    """模型列表（含已停用，便于后台管理）。平台管理员专属。

    平台管理员位于平台租户，展示的就是模型池本体；
    `resolve_pool_tenant_id` 在此返回 None，`owned` 恒为 True。
    """
    tenant = (
        await db.execute(select(Tenant).where(Tenant.id == ts.ctx.tenant_id))
    ).scalars().first()
    if tenant is None:
        raise NotFoundError("租户不存在")

    own = await ts.scalars(select(ModelConfig).order_by(ModelConfig.id))

    platform_id = await resolve_pool_tenant_id(db, tenant)
    shared: list[ModelConfig] = []
    if platform_id is not None:
        shared = list(
            (
                await db.execute(
                    select(ModelConfig)
                    .where(ModelConfig.tenant_id == platform_id)
                    .order_by(ModelConfig.id)
                )
            )
            .scalars()
            .all()
        )

    own_names = {m.name for m in own}
    merged = [(m, True) for m in own] + [(m, False) for m in shared if m.name not in own_names]

    return ok(
        {
            "items": [_model_dict(m, owned=owned) for m, owned in merged],
            "total": len(merged),
        }
    )


@router.post("/models")
async def create_model(
    payload: ModelCreateRequest,
    ts: CurrentTenantSession,
    _ctx: PlatformAdminContext,
) -> dict:
    """新增模型配置。"""
    existing = await ts.scalar_one_or_none(select(ModelConfig).where(ModelConfig.name == payload.name))
    if existing is not None:
        raise ConflictError("同名模型已存在")

    model = ModelConfig(
        name=payload.name,
        provider=payload.provider,
        protocol=payload.protocol,
        model_name=payload.model_name,
        base_url=payload.base_url,
        capabilities=payload.capabilities,
        max_tokens=payload.max_tokens,
        temperature=int(round(payload.temperature * 100)),
        context_window=payload.context_window,
        credit_multiplier=int(round(payload.credit_multiplier * 100)),
        max_iterations=payload.max_iterations,
        thinking_param=payload.thinking_param,
        thinking_values=payload.thinking_values,
        is_default=False,
        status="active",
    )
    ts.add(model)
    await ts.flush()

    # 首个模型自动设为默认
    count = await ts.count(select(ModelConfig))
    if count == 1:
        model.is_default = True
    elif payload.is_default:
        await _clear_default(ts)
        model.is_default = True

    await write_audit(
        ts.raw,
        tenant_id=ts.ctx.tenant_id,
        user_id=ts.ctx.user_id,
        action="model.create",
        target_type="model_config",
        target_id=str(model.id),
        after={"name": model.name, "model_name": model.model_name, "base_url": model.base_url},
    )

    await ts.commit()
    return ok(_model_dict(model))


@router.patch("/models/{model_id}")
async def update_model(
    model_id: int,
    payload: ModelUpdateRequest,
    ts: CurrentTenantSession,
    _ctx: PlatformAdminContext,
) -> dict:
    """修改模型配置。"""
    model = await ts.get(ModelConfig, model_id)
    if model is None:
        raise NotFoundError("模型不存在")

    if payload.name is not None and payload.name != model.name:
        dup = await ts.scalar_one_or_none(select(ModelConfig).where(ModelConfig.name == payload.name))
        if dup is not None:
            raise ConflictError("同名模型已存在")
        model.name = payload.name

    if payload.provider is not None:
        model.provider = payload.provider
    if payload.protocol is not None:
        model.protocol = payload.protocol
    if payload.model_name is not None:
        model.model_name = payload.model_name
    if payload.base_url is not None:
        model.base_url = payload.base_url
    if payload.max_tokens is not None:
        model.max_tokens = payload.max_tokens
    if payload.temperature is not None:
        model.temperature = int(round(payload.temperature * 100))
    if payload.context_window is not None:
        model.context_window = payload.context_window
    if payload.credit_multiplier is not None:
        model.credit_multiplier = int(round(payload.credit_multiplier * 100))
    if payload.max_iterations is not None:
        model.max_iterations = payload.max_iterations
    if payload.thinking_param is not None:
        model.thinking_param = payload.thinking_param
    if payload.thinking_values is not None:
        model.thinking_values = payload.thinking_values
    if payload.capabilities is not None:
        model.capabilities = payload.capabilities
    if payload.status is not None:
        model.status = payload.status

    if payload.is_default is True:
        await _clear_default(ts)
        model.is_default = True
    elif payload.is_default is False:
        model.is_default = False

    model.updated_at = _now()
    await ts.commit()
    return ok(_model_dict(model))


@router.delete("/models/{model_id}")
async def delete_model(
    model_id: int,
    ts: CurrentTenantSession,
    _ctx: PlatformAdminContext,
) -> dict:
    """删除模型（同时清理其 Key 池）。"""
    model = await ts.get(ModelConfig, model_id)
    if model is None:
        raise NotFoundError("模型不存在")

    keys = await ts.scalars(select(ApiKey).where(ApiKey.model_config_id == model_id))
    for k in keys:
        await ts.delete(k)

    await ts.delete(model)
    await ts.commit()
    key_pool.reset(model_id)

    return ok({"id": model_id})


async def _clear_default(ts: CurrentTenantSession) -> None:
    """清除当前租户的默认标记。"""
    models = await ts.scalars(select(ModelConfig).where(ModelConfig.is_default.is_(True)))
    for m in models:
        m.is_default = False


async def _resolve_visible_model(
    db: DbSession,
    ts: CurrentTenantSession,
    model_id: int,
) -> ModelConfig | None:
    """解析"当前工作区可见的模型"：自有优先，回落平台池（只读）。"""
    model = await ts.get(ModelConfig, model_id)
    if model is not None:
        return model

    tenant = (
        await db.execute(select(Tenant).where(Tenant.id == ts.ctx.tenant_id))
    ).scalars().first()
    if tenant is None:
        return None

    platform_id = await resolve_pool_tenant_id(db, tenant)
    if platform_id is None:
        return None

    return (
        await db.execute(
            select(ModelConfig).where(
                ModelConfig.id == model_id,
                ModelConfig.tenant_id == platform_id,
            )
        )
    ).scalars().first()


# ==================== Key 池 ====================


@router.get("/models/{model_id}/keys")
async def list_keys(
    model_id: int,
    ts: CurrentTenantSession,
    db: DbSession,
    _ctx: PlatformAdminContext,
) -> dict:
    """Key 列表（只返回 hint，永不返回明文/密文）。平台管理员专属。"""
    model = await _resolve_visible_model(db, ts, model_id)
    if model is None:
        raise NotFoundError("模型不存在")

    keys = await ts.scalars(
        select(ApiKey).where(ApiKey.model_config_id == model_id).order_by(ApiKey.id)
    )
    return ok({"items": [_key_dict(k) for k in keys], "total": len(keys)})


@router.post("/models/{model_id}/keys")
async def add_key(
    model_id: int,
    payload: ApiKeyCreateRequest,
    ts: CurrentTenantSession,
    db: DbSession,
    _ctx: PlatformAdminContext,
) -> dict:
    """添加 Key：明文立即加密落库，返回仅含 hint。平台管理员专属。"""
    model = await _resolve_visible_model(db, ts, model_id)
    if model is None:
        raise NotFoundError("模型不存在")

    plaintext = payload.api_key.strip()
    if not plaintext:
        raise BadRequestError("API Key 不能为空")

    key = ApiKey(
        model_config_id=model_id,
        key_cipher=encrypt_secret(plaintext),
        key_hint=_key_hint(plaintext),
        weight=payload.weight,
        status="active",
        fail_count=0,
    )
    ts.add(key)
    await ts.flush()

    # 审计：只记录 hint，绝不记录明文
    await write_audit(
        ts.raw,
        tenant_id=ts.ctx.tenant_id,
        user_id=ts.ctx.user_id,
        action="key.create",
        target_type="api_key",
        target_id=str(key.id),
        after={"model_config_id": model_id, "key_hint": key.key_hint, "weight": payload.weight},
    )

    await ts.commit()

    # 新增 Key 后清除熔断状态，使其立即可用
    key_pool.reset(model_id)

    return ok(_key_dict(key))


@router.delete("/keys/{key_id}")
async def delete_key(
    key_id: int,
    ts: CurrentTenantSession,
    _ctx: PlatformAdminContext,
) -> dict:
    """删除 Key。"""
    key = await ts.get(ApiKey, key_id)
    if key is None:
        raise NotFoundError("Key 不存在")

    model_id = key.model_config_id
    key_hint = key.key_hint
    await ts.delete(key)

    await write_audit(
        ts.raw,
        tenant_id=ts.ctx.tenant_id,
        user_id=ts.ctx.user_id,
        action="key.delete",
        target_type="api_key",
        target_id=str(key_id),
        before={"model_config_id": model_id, "key_hint": key_hint},
    )

    await ts.commit()
    key_pool.reset(model_id)

    return ok({"id": key_id})


@router.post("/keys/{key_id}/reset-cooldown")
async def reset_key_cooldown(
    key_id: int,
    ts: CurrentTenantSession,
    _ctx: PlatformAdminContext,
) -> dict:
    """手动解除熔断冷却。"""
    key = await ts.get(ApiKey, key_id)
    if key is None:
        raise NotFoundError("Key 不存在")

    key.fail_count = 0
    key.cooldown_until = None
    key.status = "active"
    await ts.commit()
    key_pool.reset(key.model_config_id)

    return ok(_key_dict(key))


@router.get("/keys/health")
async def key_health(ts: CurrentTenantSession, _ctx: PlatformAdminContext) -> dict:
    """Key 健康看板：数据库状态 + 进程内熔断状态。平台管理员专属。"""
    keys = await ts.scalars(select(ApiKey).order_by(ApiKey.model_config_id, ApiKey.id))

    items = []
    for k in keys:
        runtime = key_pool.get_state(k.model_config_id).get(k.id, {})
        total = runtime.get("total_calls", 0)
        success = runtime.get("success_calls", 0)
        items.append(
            {
                **_key_dict(k),
                "available": runtime.get("available", True),
                "total_calls": total,
                "success_calls": success,
                "success_rate": round(success / total, 3) if total else None,
                "cooldown_remaining": round(runtime.get("cooldown_remaining", 0.0), 1),
            }
        )

    return ok({"items": items, "total": len(items)})
