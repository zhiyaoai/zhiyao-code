"""管理端路由聚合（工作区管理 + 平台运营）。

P1 阶段已实现：模型配置与 API Key 池（docs/05-API规范.md §7.2）。
平台运营挂在 /api/admin/cside/*（要求 is_platform_admin）。
"""

from fastapi import APIRouter

from app.api.admin import cside as admin_cside
from app.api.admin import models as admin_models
from app.api.admin import settings as admin_settings
from app.api.admin import skills as admin_skills
from app.api.admin import usage as admin_usage
from app.api.deps import PlatformAdminContext
from app.core.response import ok

router = APIRouter(prefix="/api/admin")

router.include_router(admin_models.router)
router.include_router(admin_settings.router)
router.include_router(admin_usage.router)
router.include_router(admin_cside.router)
router.include_router(admin_skills.router)


@router.get("/system/info")
async def system_info(ctx: PlatformAdminContext) -> dict:
    """系统信息（平台管理员）。"""
    return ok({"platform_admin": True, "tenant_id": ctx.tenant_id})
