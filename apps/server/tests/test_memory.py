"""记忆与规则接口测试。"""

from __future__ import annotations

import pytest

from tests.conftest import make_tenant, make_user


async def _login(client, db, *, slug="acme", username="alice", password="password123") -> dict:
    tenant = await make_tenant(db, slug=slug)
    await make_user(db, tenant, username=username, password=password)
    resp = await client.post(
        "/api/client/auth/login",
        json={"username": username, "password": password, "tenant_slug": slug},
    )
    assert resp.status_code == 200, resp.text
    token = resp.json()["data"]["access_token"]
    return {"Authorization": f"Bearer {token}"}


@pytest.mark.asyncio
async def test_create_and_list_memory(client, db) -> None:
    headers = await _login(client, db)

    created = await client.post(
        "/api/client/memory",
        headers=headers,
        json={"scope": "user", "category": "preference", "content": "以后都用 TypeScript"},
    )
    assert created.status_code == 200, created.text
    data = created.json()["data"]
    assert data["content"] == "以后都用 TypeScript"
    assert data["scope"] == "user"
    assert data["source"] == "user"
    assert data["enabled"] is True

    listed = await client.get("/api/client/memory", headers=headers)
    assert listed.status_code == 200
    assert listed.json()["data"]["total"] == 1


@pytest.mark.asyncio
async def test_memory_requires_login(client) -> None:
    resp = await client.get("/api/client/memory")
    assert resp.status_code == 401


@pytest.mark.asyncio
async def test_toggle_and_delete_memory(client, db) -> None:
    headers = await _login(client, db)
    created = await client.post(
        "/api/client/memory",
        headers=headers,
        json={"content": "不要用 class 组件"},
    )
    memory_id = created.json()["data"]["id"]

    # 禁用
    patched = await client.patch(
        f"/api/client/memory/{memory_id}", headers=headers, json={"enabled": False}
    )
    assert patched.status_code == 200
    assert patched.json()["data"]["enabled"] is False

    # 删除
    deleted = await client.delete(f"/api/client/memory/{memory_id}", headers=headers)
    assert deleted.status_code == 200

    listed = await client.get("/api/client/memory", headers=headers)
    assert listed.json()["data"]["total"] == 0


@pytest.mark.asyncio
async def test_rules_text_order_and_filter(client, db) -> None:
    """规则拼接：硬性规则 → 用户偏好 → 项目规则，禁用项不注入。"""
    headers = await _login(client, db)

    await client.post(
        "/api/client/memory",
        headers=headers,
        json={"scope": "user", "content": "偏好函数式风格", "weight": 50},
    )
    await client.post(
        "/api/client/memory",
        headers=headers,
        json={"scope": "rule", "content": "禁止引入新依赖", "weight": 90},
    )
    await client.post(
        "/api/client/memory",
        headers=headers,
        json={"scope": "project", "content": "本项目用 pnpm", "project_path": "/proj/a"},
    )
    # 禁用项
    disabled = await client.post(
        "/api/client/memory",
        headers=headers,
        json={"scope": "user", "content": "这条不该出现"},
    )
    await client.patch(
        f"/api/client/memory/{disabled.json()['data']['id']}",
        headers=headers,
        json={"enabled": False},
    )

    resp = await client.get(
        "/api/client/memory/rules", headers=headers, params={"project_path": "/proj/a"}
    )
    assert resp.status_code == 200
    text = resp.json()["data"]["rules_text"]

    assert "禁止引入新依赖" in text
    assert "偏好函数式风格" in text
    assert "本项目用 pnpm" in text
    assert "这条不该出现" not in text

    # 顺序：硬性规则在用户偏好之前
    assert text.index("禁止引入新依赖") < text.index("偏好函数式风格")


@pytest.mark.asyncio
async def test_project_rules_isolated_by_path(client, db) -> None:
    """项目级规则只在路径匹配时注入。"""
    headers = await _login(client, db)
    await client.post(
        "/api/client/memory",
        headers=headers,
        json={"scope": "project", "content": "项目 A 的规则", "project_path": "/proj/a"},
    )

    # 匹配 → 注入
    hit = await client.get(
        "/api/client/memory/rules", headers=headers, params={"project_path": "/proj/a"}
    )
    assert "项目 A 的规则" in hit.json()["data"]["rules_text"]

    # 不匹配 → 不注入
    miss = await client.get(
        "/api/client/memory/rules", headers=headers, params={"project_path": "/proj/b"}
    )
    assert "项目 A 的规则" not in miss.json()["data"]["rules_text"]


@pytest.mark.asyncio
async def test_memory_isolated_between_users(client, db) -> None:
    """A 用户的记忆对 B 用户不可见、不可改。"""
    headers_a = await _login(client, db, slug="acme", username="alice")
    headers_b = await _login(client, db, slug="beta", username="bob")

    created = await client.post(
        "/api/client/memory", headers=headers_a, json={"content": "alice 的偏好"}
    )
    memory_id = created.json()["data"]["id"]

    listed_b = await client.get("/api/client/memory", headers=headers_b)
    assert listed_b.json()["data"]["total"] == 0

    patch_b = await client.patch(
        f"/api/client/memory/{memory_id}", headers=headers_b, json={"content": "篡改"}
    )
    assert patch_b.status_code == 404

    delete_b = await client.delete(f"/api/client/memory/{memory_id}", headers=headers_b)
    assert delete_b.status_code == 404


@pytest.mark.asyncio
async def test_invalid_scope_rejected(client, db) -> None:
    headers = await _login(client, db)
    resp = await client.post(
        "/api/client/memory",
        headers=headers,
        json={"scope": "invalid", "content": "x"},
    )
    assert resp.status_code == 422
