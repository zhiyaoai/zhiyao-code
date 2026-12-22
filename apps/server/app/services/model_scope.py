"""模型与 Key 的统一解析。

B 端 C 化后的核心抽象：**不再按租户类型分叉，而是按"资源归属"分叉**。

一次对话请求的解析顺序：

1. 模型：先找本工作区自己的模型配置，找不到再回落平台模型池
2. Key：先找本工作区在**该模型**下的 Key（BYOK），找不到再用模型归属方的 Key 池
3. 计费：用了自己的 Key → BYOK（不扣额度，仅记账）；
   用了平台 Key 池 → PLATFORM（扣额度）

这样：
- 个人用户（1 席工作区）默认走平台池，扣自己的额度
- 团队可以随时挂自己的 Key 省钱，不需要改租户类型
- 二者之间可平滑切换，同一套代码
"""

from __future__ import annotations

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.response import BadRequestError, NotFoundError
from app.models.model_config import ApiKey, ModelConfig
from app.models.tenant import Tenant
from app.services.quota import BillingMode

# 平台模型池持有者（模型与 Key 的公共兜底）
PLATFORM_TENANT_SLUG = "default"


async def get_platform_tenant(db: AsyncSession) -> Tenant | None:
    """取平台租户（模型池与平台级配置的持有者）。"""
    stmt = select(Tenant).where(Tenant.slug == PLATFORM_TENANT_SLUG)
    return (await db.execute(stmt)).scalars().first()


async def resolve_pool_tenant_id(db: AsyncSession, tenant: Tenant) -> int | None:
    """解析"共享模型池"的持有租户 id。

    **所有工作区都能用平台池**，与 `type` 无关：
    - 个人工作区：自己没有模型时用它，可用平台额度
    - 团队工作区：自有模型优先，平台池作为补充；自有 Key 走 BYOK，平台 Key 走 PLATFORM

    返回 None 表示当前工作区就是平台租户（或平台租户不存在），无需合并。
    """
    platform = await get_platform_tenant(db)
    if platform is None or platform.id == tenant.id:
        return None
    return platform.id


async def resolve_config_tenant_id(db: AsyncSession, tenant: Tenant) -> int:
    """解析"平台级配置（支付 / 短信 / SSO）"的归属租户 id。

    平台级配置统一由平台管理员维护，任何工作区读取时都回落到平台租户。
    私有化部署下平台租户即本部署的唯一租户，行为等价。
    """
    platform = await get_platform_tenant(db)
    return platform.id if platform is not None else tenant.id


async def resolve_model(
    db: AsyncSession,
    *,
    tenant_id: int,
    model_id: int,
) -> ModelConfig:
    """解析请求使用的模型：自有优先，回落平台池。"""
    model = (
        await db.execute(
            select(ModelConfig).where(
                ModelConfig.id == model_id,
                ModelConfig.tenant_id == tenant_id,
                ModelConfig.status == "active",
            )
        )
    ).scalars().first()
    if model is not None:
        return model

    platform = await get_platform_tenant(db)
    if platform is not None and platform.id != tenant_id:
        model = (
            await db.execute(
                select(ModelConfig).where(
                    ModelConfig.id == model_id,
                    ModelConfig.tenant_id == platform.id,
                    ModelConfig.status == "active",
                )
            )
        ).scalars().first()
        if model is not None:
            return model

    raise NotFoundError("模型不存在或不可用")


async def resolve_api_keys(
    db: AsyncSession,
    *,
    tenant_id: int,
    model: ModelConfig,
) -> tuple[list[ApiKey], BillingMode]:
    """解析本次调用使用的 Key 池与计费方式。

    优先级：
    1. 本工作区在该模型下自配的 Key → BYOK
    2. 模型归属方的 Key 池 → PLATFORM
    3. 都没有 → 报错（明确提示，不静默失败）

    **关键边界：平台租户自己不算 BYOK**。

    BYOK 的语义是「工作区自带 Key，绕过平台计费」。而平台租户
    （slug=default）持有的 Key 就是平台 Key 池本身——若把它判成 BYOK，
    平台管理员用平台模型对话时永远不扣积分，后台设置的余额形同虚设
    （用户反馈：后台给 admin 设了积分，对话后积分不动）。

    这与 `/account/quota` 的 `_billing_marks` 必须是同一套判定，
    否则会出现「显示按平台计费、实际按 BYOK 免扣」的自相矛盾。
    """
    platform = await get_platform_tenant(db)
    is_platform_tenant = platform is not None and platform.id == tenant_id

    if not is_platform_tenant:
        own_keys = list(
            (
                await db.execute(
                    select(ApiKey).where(
                        ApiKey.model_config_id == model.id,
                        ApiKey.tenant_id == tenant_id,
                        ApiKey.status == "active",
                    )
                )
            )
            .scalars()
            .all()
        )
        if own_keys:
            return own_keys, BillingMode.BYOK

    # 模型归属方的 Key 池（平台租户自己走这里 → PLATFORM，正常扣积分）
    if model.tenant_id != tenant_id or is_platform_tenant:
        shared_keys = list(
            (
                await db.execute(
                    select(ApiKey).where(
                        ApiKey.model_config_id == model.id,
                        ApiKey.tenant_id == model.tenant_id,
                        ApiKey.status == "active",
                    )
                )
            )
            .scalars()
            .all()
        )
        if shared_keys:
            return shared_keys, BillingMode.PLATFORM

    raise BadRequestError("该模型未配置 API Key，请在模型配置中添加，或联系平台管理员")
