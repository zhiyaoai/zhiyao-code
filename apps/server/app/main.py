"""FastAPI 应用工厂。"""

from __future__ import annotations

import logging
from contextlib import asynccontextmanager
from typing import AsyncGenerator

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from app.api import api_router
from app.core.config import get_settings
from app.core.database import dispose_engines
from app.core.init_db import init_database
from app.core.response import AppError
from app.middleware.errors import UnhandledExceptionMiddleware
from app.middleware.rate_limit import RateLimitMiddleware

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger(__name__)


@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncGenerator[None, None]:
    """启动与关闭钩子。"""
    settings = get_settings()

    # 启动期安全校验（测试环境跳过）
    settings.validate_security()

    # 建表 + 种子数据
    init_database()

    logger.info("服务启动完成: %s (%s)", settings.app_name, settings.app_env)
    yield

    await dispose_engines()
    logger.info("服务已关闭")


def create_app() -> FastAPI:
    """创建应用实例。"""
    settings = get_settings()

    app = FastAPI(
        title=f"{settings.app_name} API",
        version="0.1.0",
        docs_url="/docs" if settings.debug else None,
        redoc_url=None,
        lifespan=lifespan,
    )

    # 中间件（后注册的在外层）
    # 由内到外的实际顺序：路由 → 限流 → 未捕获异常兜底 → CORS
    #
    # 异常兜底必须放在 CORS 内层：它自己返回 JSON 后，响应还要经过 CORS
    # 补上跨域头。若依赖 Starlette 的 ServerErrorMiddleware（最外层），
    # 500 响应会缺少跨域头，浏览器判为跨域失败，前端只能报「无法连接后端」。
    app.add_middleware(RateLimitMiddleware)
    app.add_middleware(UnhandledExceptionMiddleware)
    app.add_middleware(
        CORSMiddleware,
        allow_origins=settings.cors_origin_list,
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    # 路由
    app.include_router(api_router)

    # 业务异常处理
    @app.exception_handler(AppError)
    async def _app_error_handler(_: Request, exc: AppError) -> JSONResponse:
        from app.core.response import fail

        return JSONResponse(
            status_code=exc.code,
            content=fail(exc.code, exc.message, exc.error_code, **exc.extra),
        )

    # 说明：未捕获异常由 UnhandledExceptionMiddleware 兜底（见上方中间件注释），
    # 这里不再注册 `@app.exception_handler(Exception)`——它挂在 ServerErrorMiddleware
    # 上位于 CORS 外层，返回的 500 会缺少跨域头，前端误判为网络故障。

    @app.get("/", tags=["health"])
    async def health() -> dict:
        return {
            "code": 200,
            "message": "ok",
            "data": {"service": settings.app_name, "env": settings.app_env},
        }

    return app


app = create_app()
