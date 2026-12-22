"""租户隔离测试。

这是多租户安全的强制门禁：租户 A 绝不能读到或写到租户 B 的数据。
"""

from __future__ import annotations

import pytest
from sqlalchemy import select

from app.core.response import ForbiddenError
from app.core.tenant import TenantContext, TenantSession
from app.models.tenant import TenantType, User
from tests.conftest import make_tenant, make_user


@pytest.mark.asyncio
async def test_query_is_scoped_to_tenant(db) -> None:
    """查询自动隔离：A 只能看到自己的成员。"""
    tenant_a = await make_tenant(db, slug="tenant-a")
    tenant_b = await make_tenant(db, slug="tenant-b")
    await make_user(db, tenant_a, username="alice")
    await make_user(db, tenant_b, username="bob")

    ctx_a = TenantContext(tenant_id=tenant_a.id, user_id=1, role="owner")
    ts_a = TenantSession(db, ctx_a)

    users = await ts_a.scalars(select(User))
    assert len(users) == 1
    assert users[0].username == "alice"

    ctx_b = TenantContext(tenant_id=tenant_b.id, user_id=2, role="owner")
    ts_b = TenantSession(db, ctx_b)
    users_b = await ts_b.scalars(select(User))
    assert len(users_b) == 1
    assert users_b[0].username == "bob"


@pytest.mark.asyncio
async def test_get_other_tenant_record_returns_none(db) -> None:
    """跨租户按主键获取返回 None（而非泄露数据）。"""
    tenant_a = await make_tenant(db, slug="tenant-a")
    tenant_b = await make_tenant(db, slug="tenant-b")
    user_b = await make_user(db, tenant_b, username="bob")

    ctx_a = TenantContext(tenant_id=tenant_a.id, user_id=1, role="owner")
    ts_a = TenantSession(db, ctx_a)

    result = await ts_a.get(User, user_b.id)
    assert result is None


@pytest.mark.asyncio
async def test_add_auto_fills_tenant_id(db) -> None:
    """新增时自动填充 tenant_id。"""
    tenant = await make_tenant(db, slug="tenant-x")
    ctx = TenantContext(tenant_id=tenant.id, user_id=1, role="owner")
    ts = TenantSession(db, ctx)

    from datetime import datetime, timezone

    now = datetime.now(timezone.utc).replace(tzinfo=None)
    user = User(
        username="newbie",
        password_hash="x",
        display_name="newbie",
        role="member",
        status="active",
        created_at=now,
        updated_at=now,
    )
    ts.add(user)
    await ts.commit()

    assert user.tenant_id == tenant.id


@pytest.mark.asyncio
async def test_add_rejects_foreign_tenant_id(db) -> None:
    """禁止向其他租户写入（越权拦截）。"""
    tenant_a = await make_tenant(db, slug="tenant-a")
    tenant_b = await make_tenant(db, slug="tenant-b")

    ctx_a = TenantContext(tenant_id=tenant_a.id, user_id=1, role="owner")
    ts_a = TenantSession(db, ctx_a)

    from datetime import datetime, timezone

    now = datetime.now(timezone.utc).replace(tzinfo=None)
    malicious = User(
        tenant_id=tenant_b.id,  # 伪造为 B 租户
        username="hacker",
        password_hash="x",
        display_name="hacker",
        role="member",
        status="active",
        created_at=now,
        updated_at=now,
    )

    with pytest.raises(ForbiddenError):
        ts_a.add(malicious)


@pytest.mark.asyncio
async def test_delete_rejects_foreign_record(db) -> None:
    """禁止删除其他租户的数据。"""
    tenant_a = await make_tenant(db, slug="tenant-a")
    tenant_b = await make_tenant(db, slug="tenant-b")
    user_b = await make_user(db, tenant_b, username="bob")

    ctx_a = TenantContext(tenant_id=tenant_a.id, user_id=1, role="owner")
    ts_a = TenantSession(db, ctx_a)

    with pytest.raises(ForbiddenError):
        await ts_a.delete(user_b)


@pytest.mark.asyncio
async def test_count_is_scoped(db) -> None:
    """计数也带租户隔离。"""
    tenant_a = await make_tenant(db, slug="tenant-a")
    tenant_b = await make_tenant(db, slug="tenant-b")
    await make_user(db, tenant_a, username="a1")
    await make_user(db, tenant_a, username="a2")
    await make_user(db, tenant_b, username="b1")

    ctx_a = TenantContext(tenant_id=tenant_a.id, user_id=1, role="owner")
    ts_a = TenantSession(db, ctx_a)
    assert await ts_a.count(select(User)) == 2

    ctx_b = TenantContext(tenant_id=tenant_b.id, user_id=2, role="owner")
    ts_b = TenantSession(db, ctx_b)
    assert await ts_b.count(select(User)) == 1


@pytest.mark.asyncio
async def test_scoped_rejects_model_without_tenant_id(db) -> None:
    """对无 tenant_id 的表做隔离查询必须报错（防止误用）。"""
    from app.models.billing import Plan

    tenant = await make_tenant(db, slug="tenant-x")
    ctx = TenantContext(tenant_id=tenant.id, user_id=1, role="owner")
    ts = TenantSession(db, ctx)

    with pytest.raises(ForbiddenError):
        ts.scoped(select(Plan))
