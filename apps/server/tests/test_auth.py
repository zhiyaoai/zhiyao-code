"""认证接口测试。"""

from __future__ import annotations

import pytest

from tests.conftest import make_tenant, make_user


@pytest.mark.asyncio
async def test_login_success(client, db) -> None:
    tenant = await make_tenant(db, slug="acme")
    await make_user(db, tenant, username="alice", password="password123")

    resp = await client.post(
        "/api/client/auth/login",
        json={"username": "alice", "password": "password123", "tenant_slug": "acme"},
    )

    assert resp.status_code == 200
    body = resp.json()
    assert body["code"] == 200
    assert body["data"]["access_token"]
    assert body["data"]["user"]["username"] == "alice"
    assert body["data"]["tenant"]["slug"] == "acme"


@pytest.mark.asyncio
async def test_login_wrong_password(client, db) -> None:
    tenant = await make_tenant(db, slug="acme")
    await make_user(db, tenant, username="alice", password="password123")

    resp = await client.post(
        "/api/client/auth/login",
        json={"username": "alice", "password": "wrong", "tenant_slug": "acme"},
    )

    assert resp.status_code == 401
    assert "用户名或密码错误" in resp.json()["message"]


@pytest.mark.asyncio
async def test_login_unknown_user_does_not_leak(client, db) -> None:
    """不存在的用户与密码错误返回相同信息，避免账号枚举。"""
    await make_tenant(db, slug="acme")

    resp = await client.post(
        "/api/client/auth/login",
        json={"username": "ghost", "password": "whatever", "tenant_slug": "acme"},
    )

    assert resp.status_code == 401
    assert "用户名或密码错误" in resp.json()["message"]


@pytest.mark.asyncio
async def test_me_requires_token(client) -> None:
    resp = await client.get("/api/client/auth/me")
    assert resp.status_code == 401


@pytest.mark.asyncio
async def test_me_returns_profile(client, db) -> None:
    tenant = await make_tenant(db, slug="acme")
    await make_user(db, tenant, username="alice", password="password123")

    login = await client.post(
        "/api/client/auth/login",
        json={"username": "alice", "password": "password123", "tenant_slug": "acme"},
    )
    token = login.json()["data"]["access_token"]

    resp = await client.get(
        "/api/client/auth/me", headers={"Authorization": f"Bearer {token}"}
    )

    assert resp.status_code == 200
    data = resp.json()["data"]
    assert data["user"]["username"] == "alice"
    assert data["tenant"]["slug"] == "acme"


@pytest.mark.asyncio
async def test_register_creates_personal_tenant(client) -> None:
    """C 端注册：自动创建 personal 租户 + 发放额度。"""
    resp = await client.post(
        "/api/client/auth/register",
        json={"email": "dev@example.com", "password": "password123", "display_name": "开发者"},
    )

    assert resp.status_code == 200
    data = resp.json()["data"]
    assert data["tenant"]["type"] == "personal"
    assert data["user"]["role"] == "owner"
    assert data["quota"]["balance"] == 500

    # 注册签发的 token 必须立即可用（曾因未写 UserSession 而全部 401）
    headers = {"Authorization": f"Bearer {data['access_token']}"}
    me = await client.get("/api/client/auth/me", headers=headers)
    assert me.status_code == 200


@pytest.mark.asyncio
async def test_logout_invalidates_token_immediately(client, db) -> None:
    """退出登录后旧 token 立即失效（不能等它自然过期）。"""
    tenant = await make_tenant(db, slug="acme")
    await make_user(db, tenant, username="alice", password="password123")

    login = await client.post(
        "/api/client/auth/login",
        json={"username": "alice", "password": "password123", "tenant_slug": "acme"},
    )
    token = login.json()["data"]["access_token"]
    headers = {"Authorization": f"Bearer {token}"}

    # 登出前可用
    assert (await client.get("/api/client/auth/me", headers=headers)).status_code == 200

    assert (await client.post("/api/client/auth/logout", headers=headers)).status_code == 200

    # 登出后立即失效
    resp = await client.get("/api/client/auth/me", headers=headers)
    assert resp.status_code == 401


@pytest.mark.asyncio
async def test_logout_only_revokes_current_session(client, db) -> None:
    """多端登录时，在 A 端登出不影响 B 端。

    这是「动不动又要重新登录」的根因修复：早期实现里 logout 会吊销
    该用户的所有会话，导致「管理端点退出、桌面端被踢下线」。
    桌面端与管理端同时登录同一账号是正常形态，退出只应影响当前这一端。
    """
    tenant = await make_tenant(db, slug="acme")
    await make_user(db, tenant, username="alice", password="password123")

    payload = {"username": "alice", "password": "password123", "tenant_slug": "acme"}

    # 模拟两端各登录一次
    token_a = (await client.post("/api/client/auth/login", json=payload)).json()["data"][
        "access_token"
    ]
    token_b = (await client.post("/api/client/auth/login", json=payload)).json()["data"][
        "access_token"
    ]
    assert token_a != token_b

    headers_a = {"Authorization": f"Bearer {token_a}"}
    headers_b = {"Authorization": f"Bearer {token_b}"}

    # A 端登出
    resp = await client.post("/api/client/auth/logout", headers=headers_a)
    assert resp.status_code == 200
    assert resp.json()["data"]["revoked"] == 1

    # A 端失效
    assert (await client.get("/api/client/auth/me", headers=headers_a)).status_code == 401
    # B 端不受影响
    assert (await client.get("/api/client/auth/me", headers=headers_b)).status_code == 200


@pytest.mark.asyncio
async def test_expired_session_row_rejected(client, db) -> None:
    """会话行过期后即使 JWT 仍在有效期内也要拒绝。

    UserSession.expires_at 之前写了但从不校验，是个死字段。
    现在两者必须同时有效：JWT 的 exp 与会话行的 expires_at。
    """
    from datetime import datetime, timedelta, timezone

    from sqlalchemy import select

    from app.models.tenant import UserSession

    tenant = await make_tenant(db, slug="acme")
    await make_user(db, tenant, username="alice", password="password123")

    login = await client.post(
        "/api/client/auth/login",
        json={"username": "alice", "password": "password123", "tenant_slug": "acme"},
    )
    token = login.json()["data"]["access_token"]
    headers = {"Authorization": f"Bearer {token}"}

    assert (await client.get("/api/client/auth/me", headers=headers)).status_code == 200

    # 手动把会话行改成已过期（JWT 本身仍然有效）
    row = (await db.execute(select(UserSession))).scalars().first()
    row.expires_at = datetime.now(timezone.utc).replace(tzinfo=None) - timedelta(minutes=1)
    await db.commit()

    assert (await client.get("/api/client/auth/me", headers=headers)).status_code == 401


@pytest.mark.asyncio
async def test_disabled_user_token_rejected(client, db) -> None:
    """管理员禁用账号后，旧 token 立即不可用。"""
    tenant = await make_tenant(db, slug="acme")
    user = await make_user(db, tenant, username="alice", password="password123")

    login = await client.post(
        "/api/client/auth/login",
        json={"username": "alice", "password": "password123", "tenant_slug": "acme"},
    )
    token = login.json()["data"]["access_token"]
    headers = {"Authorization": f"Bearer {token}"}

    assert (await client.get("/api/client/auth/me", headers=headers)).status_code == 200

    # 模拟管理员禁用
    user.status = "disabled"
    await db.commit()

    resp = await client.get("/api/client/auth/me", headers=headers)
    assert resp.status_code in (401, 403)


@pytest.mark.asyncio
async def test_register_duplicate_email(client) -> None:
    payload = {"email": "dup@example.com", "password": "password123"}

    first = await client.post("/api/client/auth/register", json=payload)
    assert first.status_code == 200

    second = await client.post("/api/client/auth/register", json=payload)
    assert second.status_code == 409


@pytest.mark.asyncio
async def test_logout_revokes_sessions(client, db) -> None:
    tenant = await make_tenant(db, slug="acme")
    await make_user(db, tenant, username="alice", password="password123")

    login = await client.post(
        "/api/client/auth/login",
        json={"username": "alice", "password": "password123", "tenant_slug": "acme"},
    )
    token = login.json()["data"]["access_token"]
    headers = {"Authorization": f"Bearer {token}"}

    resp = await client.post("/api/client/auth/logout", headers=headers)
    assert resp.status_code == 200
    assert resp.json()["data"]["revoked"] >= 1
