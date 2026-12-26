"""设备授权登录（浏览器授权）接口测试。"""

from __future__ import annotations

import pytest

from app.models.tenant import DeviceCodeStatus
from tests.conftest import make_tenant, make_user


async def _issue(client) -> dict:
    resp = await client.post(
        "/api/client/auth/device/code",
        json={"client_name": "Zhiyao Code 桌面端"},
    )
    assert resp.status_code == 200
    return resp.json()["data"]


async def _login(client, db, *, slug="acme", username="alice", password="password123") -> str:
    tenant = await make_tenant(db, slug=slug)
    await make_user(db, tenant, username=username, password=password)
    resp = await client.post(
        "/api/client/auth/login",
        json={"username": username, "password": password, "tenant_slug": slug},
    )
    assert resp.status_code == 200
    return resp.json()["data"]["access_token"]


@pytest.mark.asyncio
async def test_issue_returns_code_and_uri(client) -> None:
    data = await _issue(client)

    assert data["device_code"]
    assert data["user_code"]
    # 短码形如 XXXX-XXXX，便于用户朗读
    assert len(data["user_code"]) == 9
    assert data["user_code"][4] == "-"
    assert data["verification_uri"].endswith("/authorize")
    assert data["user_code"] in data["verification_uri_complete"]
    assert data["expires_in"] > 0
    assert data["interval"] > 0


@pytest.mark.asyncio
async def test_poll_pending_then_approved(client, db) -> None:
    data = await _issue(client)
    token = await _login(client, db)

    # 1. 用户尚未确认 → authorization_pending（不是 HTTP 错误）
    resp = await client.post(
        "/api/client/auth/device/token", json={"device_code": data["device_code"]}
    )
    assert resp.status_code == 200
    assert resp.json()["data"]["status"] == "authorization_pending"

    # 2. 用户在浏览器确认
    resp = await client.post(
        "/api/client/auth/device/authorize",
        json={"user_code": data["user_code"], "approve": True},
        headers={"Authorization": f"Bearer {token}"},
    )
    assert resp.status_code == 200
    assert resp.json()["data"]["status"] == "approved"

    # 3. 客户端再次轮询拿到令牌
    resp = await client.post(
        "/api/client/auth/device/token", json={"device_code": data["device_code"]}
    )
    assert resp.status_code == 200
    body = resp.json()["data"]
    assert body["status"] == "authorized"
    assert body["access_token"]
    assert body["user"]["username"] == "alice"
    assert body["tenant"]["slug"] == "acme"


@pytest.mark.asyncio
async def test_token_is_single_use(client, db) -> None:
    """换取一次后授权码作废，防止重放。"""
    data = await _issue(client)
    token = await _login(client, db)
    await client.post(
        "/api/client/auth/device/authorize",
        json={"user_code": data["user_code"], "approve": True},
        headers={"Authorization": f"Bearer {token}"},
    )

    first = await client.post(
        "/api/client/auth/device/token", json={"device_code": data["device_code"]}
    )
    assert first.json()["data"]["status"] == "authorized"

    second = await client.post(
        "/api/client/auth/device/token", json={"device_code": data["device_code"]}
    )
    assert second.status_code == 400
    assert second.json()["data"]["error_code"] == "invalid_device_code"


@pytest.mark.asyncio
async def test_deny_blocks_token(client, db) -> None:
    data = await _issue(client)
    token = await _login(client, db)

    resp = await client.post(
        "/api/client/auth/device/authorize",
        json={"user_code": data["user_code"], "approve": False},
        headers={"Authorization": f"Bearer {token}"},
    )
    assert resp.status_code == 200
    assert resp.json()["data"]["status"] == "denied"

    resp = await client.post(
        "/api/client/auth/device/token", json={"device_code": data["device_code"]}
    )
    assert resp.status_code == 400
    assert resp.json()["data"]["error_code"] == "access_denied"


@pytest.mark.asyncio
async def test_lookup_returns_client_name(client) -> None:
    data = await _issue(client)

    resp = await client.get(
        "/api/client/auth/device/lookup", params={"user_code": data["user_code"]}
    )
    assert resp.status_code == 200
    body = resp.json()["data"]
    assert body["client_name"] == "Zhiyao Code 桌面端"
    assert body["status"] == "pending"


@pytest.mark.asyncio
async def test_lookup_accepts_lowercase_without_dash(client) -> None:
    """用户手输时可能不带连字符、大小写混用，要能归一化。"""
    data = await _issue(client)
    raw = data["user_code"].replace("-", "").lower()

    resp = await client.get("/api/client/auth/device/lookup", params={"user_code": raw})
    assert resp.status_code == 200
    assert resp.json()["data"]["user_code"] == data["user_code"]


@pytest.mark.asyncio
async def test_lookup_unknown_code(client) -> None:
    resp = await client.get(
        "/api/client/auth/device/lookup", params={"user_code": "ZZZZ-ZZZZ"}
    )
    assert resp.status_code == 404


@pytest.mark.asyncio
async def test_authorize_requires_login(client) -> None:
    data = await _issue(client)

    resp = await client.post(
        "/api/client/auth/device/authorize",
        json={"user_code": data["user_code"], "approve": True},
    )
    assert resp.status_code == 401


@pytest.mark.asyncio
async def test_authorize_twice_rejected(client, db) -> None:
    data = await _issue(client)
    token = await _login(client, db)

    first = await client.post(
        "/api/client/auth/device/authorize",
        json={"user_code": data["user_code"], "approve": True},
        headers={"Authorization": f"Bearer {token}"},
    )
    assert first.status_code == 200

    second = await client.post(
        "/api/client/auth/device/authorize",
        json={"user_code": data["user_code"], "approve": True},
        headers={"Authorization": f"Bearer {token}"},
    )
    assert second.status_code == 400


@pytest.mark.asyncio
async def test_expired_code_rejected(client, db) -> None:
    """过期的授权码不能换取令牌。"""
    from datetime import datetime, timedelta

    from sqlalchemy import select

    from app.models.tenant import DeviceCode

    data = await _issue(client)
    record = (
        await db.execute(
            select(DeviceCode).where(DeviceCode.user_code == data["user_code"])
        )
    ).scalars().first()
    assert record is not None
    record.expires_at = datetime.utcnow() - timedelta(minutes=1)
    await db.commit()

    resp = await client.post(
        "/api/client/auth/device/token", json={"device_code": data["device_code"]}
    )
    assert resp.status_code == 400
    assert resp.json()["data"]["error_code"] == "expired_token"


@pytest.mark.asyncio
async def test_poll_records_slow_down(client, db) -> None:
    """连续快速轮询会被要求放慢，间隔递增。"""
    data = await _issue(client)

    first = await client.post(
        "/api/client/auth/device/token", json={"device_code": data["device_code"]}
    )
    second = await client.post(
        "/api/client/auth/device/token", json={"device_code": data["device_code"]}
    )

    assert first.json()["data"]["interval"] == 5
    # 第二次轮询与第一次几乎同时发生，间隔应被抬高
    assert second.json()["data"]["interval"] > 5
