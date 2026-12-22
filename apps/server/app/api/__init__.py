"""API 路由聚合。"""

from fastapi import APIRouter

from app.api import admin
from app.api.client import router as client_router

api_router = APIRouter()
api_router.include_router(client_router)
api_router.include_router(admin.router)

__all__ = ["api_router"]
