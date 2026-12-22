"""数据库引擎与会话。

双引擎设计（沿用旧版已验证方案）：
- 同步引擎（pymysql）：仅用于启动期建表与迁移
- 异步引擎（aiomysql）：所有请求处理使用

测试环境可用 SQLite（aiosqlite），通过 DATABASE_URL 覆盖。
"""

from __future__ import annotations

from collections.abc import AsyncGenerator

from sqlalchemy import create_engine
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.orm import DeclarativeBase, sessionmaker

from app.core.config import get_settings


class Base(DeclarativeBase):
    """所有 ORM 模型的基类。"""


_settings = get_settings()

# 同步引擎：仅启动期使用
sync_engine = create_engine(
    _settings.sync_database_url,
    pool_pre_ping=True,
    future=True,
    echo=False,
)

SyncSessionLocal = sessionmaker(bind=sync_engine, autoflush=False, expire_on_commit=False)

# 异步引擎：请求处理使用
_async_kwargs: dict = {"echo": False, "future": True}
if not _settings.async_database_url.startswith("sqlite"):
    _async_kwargs.update({"pool_size": 10, "max_overflow": 20, "pool_pre_ping": True})

async_engine = create_async_engine(_settings.async_database_url, **_async_kwargs)

AsyncSessionLocal = async_sessionmaker(
    bind=async_engine,
    class_=AsyncSession,
    autoflush=False,
    expire_on_commit=False,
)


async def get_async_db() -> AsyncGenerator[AsyncSession, None]:
    """FastAPI 依赖：提供异步数据库会话。

    注意：业务代码不应直接使用此会话做租户内查询，
    应通过 TenantSession 包装（见 app/core/tenant.py）。
    """
    async with AsyncSessionLocal() as session:
        try:
            yield session
        except Exception:
            await session.rollback()
            raise


async def dispose_engines() -> None:
    """关闭异步引擎连接池。"""
    await async_engine.dispose()
