"""测试配置与公共 fixture。

用 SQLite 内存库替代 MySQL，保证测试无需外部依赖。
"""

from __future__ import annotations

import os
from collections.abc import AsyncGenerator

# 必须在导入 app 之前设置环境变量
os.environ["APP_ENV"] = "test"
os.environ["DATABASE_URL"] = "sqlite:///./test_zhiyao.db"
os.environ["JWT_SECRET_KEY"] = "test-secret-key-at-least-32-bytes-long-ok"
# 测试专用 Fernet key（固定值，仅用于测试）
os.environ["ENCRYPTION_KEY"] = "FbBCJbhOWuuMdIZ-E-5WJ_UJ3W-m3LspNaPAmFTqhGE="
os.environ["ENABLE_C_SIDE"] = "true"

import pytest
import pytest_asyncio
from httpx import ASGITransport, AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.database import Base, AsyncSessionLocal, async_engine, sync_engine
from app.core.security import hash_password
from app.models.tenant import (
    Tenant,
    TenantStatus,
    TenantType,
    User,
    UserRole,
)


@pytest.fixture(scope="session", autouse=True)
def _prepare_db() -> None:
    """建表（会话级，只做一次）。"""
    Base.metadata.create_all(bind=sync_engine)


@pytest_asyncio.fixture(autouse=True)
async def _clean_tables() -> AsyncGenerator[None, None]:
    """每个测试前清空所有表，保证隔离。"""
    async with async_engine.begin() as conn:
        for table in reversed(Base.metadata.sorted_tables):
            await conn.execute(table.delete())
    yield


@pytest_asyncio.fixture
async def db() -> AsyncGenerator[AsyncSession, None]:
    """数据库会话。"""
    async with AsyncSessionLocal() as session:
        yield session


@pytest_asyncio.fixture
async def client() -> AsyncGenerator[AsyncClient, None]:
    """HTTP 客户端（不走真实网络）。"""
    from app.main import create_app

    app = create_app()
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as ac:
        yield ac


# ---------- 数据工厂 ----------


async def make_tenant(
    db: AsyncSession,
    *,
    slug: str = "acme",
    type_: TenantType = TenantType.TEAM,
) -> Tenant:
    from datetime import datetime, timezone

    now = datetime.now(timezone.utc).replace(tzinfo=None)
    tenant = Tenant(
        name=slug,
        slug=slug,
        type=type_,
        status=TenantStatus.ACTIVE,
        license_type="standard",
        created_at=now,
        updated_at=now,
    )
    db.add(tenant)
    await db.commit()
    await db.refresh(tenant)
    return tenant


async def make_user(
    db: AsyncSession,
    tenant: Tenant,
    *,
    username: str = "alice",
    password: str = "password123",
    role: UserRole = UserRole.OWNER,
) -> User:
    from datetime import datetime, timezone

    now = datetime.now(timezone.utc).replace(tzinfo=None)
    user = User(
        tenant_id=tenant.id,
        username=username,
        email=f"{username}@example.com",
        password_hash=hash_password(password),
        display_name=username,
        role=role,
        status="active",
        quota_monthly=0,
        created_at=now,
        updated_at=now,
    )
    db.add(user)
    await db.commit()
    await db.refresh(user)
    return user
