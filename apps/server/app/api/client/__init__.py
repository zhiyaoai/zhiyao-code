"""客户端路由聚合。"""

from fastapi import APIRouter

from app.api.client import (
    auth,
    billing,
    chat,
    credits,
    device_auth,
    memory,
    models,
    skills,
    tasks,
    tools,
)

router = APIRouter(prefix="/api/client")
router.include_router(auth.router)
router.include_router(device_auth.router)
router.include_router(memory.router)
router.include_router(billing.router)
router.include_router(chat.router)
router.include_router(credits.router)
router.include_router(models.router)
router.include_router(skills.router)
router.include_router(tasks.router)
router.include_router(tools.router)

__all__ = ["router"]
