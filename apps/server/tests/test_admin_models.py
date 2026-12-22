"""管理端模型与 Key 接口测试（平台管理员专属）。

重点验证四条红线：
1. Key 明文永不返回（只返回 hint）
2. 落库的是密文，可解密回原文
3. 跨租户不可见、不可改
4. 非平台管理员（含普通 owner）一律 403

模型与 Key 是平台级资源：C 端一个用户一个工作区、注册即 owner，
若按 owner/admin 判权等于对所有用户开放，故边界必须是 is_platform_admin。
"""

from __future__ import annotations

import pytest

from app.core.security import decrypt_secret
from app.models.tenant import UserRole
from tests.conftest import make_tenant, make_user


async def _login(client, slug: str, username: str, password: str) -> dict:
    resp = await client.post(
        "/api/client/auth/login",
        json={"username": username, "password": password, "tenant_slug": slug},
    )
    assert resp.status_code == 200, resp.text
    return {"Authorization": f"Bearer {resp.json()['data']['access_token']}"}


MODEL_PAYLOAD = {
    "name": "DeepSeek Chat",
    "provider": "deepseek",
    "protocol": "openai",
    "model_name": "deepseek-chat",
    "base_url": "https://api.deepseek.com/v1",
}


async def _setup_platform(db, slug: str = "default") -> dict:
    """创建平台租户 + 平台管理员并返回登录头。

    模型池归属平台租户，因此管理端操作必须以平台管理员身份进行。
    """
    tenant = await make_tenant(db, slug=slug)
    user = await make_user(db, tenant, username="ops", password="password123", role=UserRole.OWNER)
    user.is_platform_admin = True
    await db.commit()
    return {"tenant": tenant, "user": user}


@pytest.mark.asyncio
async def test_create_and_list_model(client, db) -> None:
    await _setup_platform(db)
    headers = await _login(client, "default", "ops", "password123")

    resp = await client.post("/api/admin/models", headers=headers, json=MODEL_PAYLOAD)
    assert resp.status_code == 200, resp.text
    created = resp.json()["data"]
    assert created["name"] == "DeepSeek Chat"
    # 首个模型自动成为默认
    assert created["is_default"] is True

    resp = await client.get("/api/admin/models", headers=headers)
    assert resp.status_code == 200
    items = resp.json()["data"]["items"]
    assert len(items) == 1
    assert items[0]["model_name"] == "deepseek-chat"


@pytest.mark.asyncio
async def test_duplicate_model_name_rejected(client, db) -> None:
    await _setup_platform(db)
    headers = await _login(client, "default", "ops", "password123")

    await client.post("/api/admin/models", headers=headers, json=MODEL_PAYLOAD)
    resp = await client.post("/api/admin/models", headers=headers, json=MODEL_PAYLOAD)

    assert resp.status_code == 409


@pytest.mark.asyncio
async def test_add_key_returns_only_hint_and_stores_cipher(client, db) -> None:
    """核心安全测试：响应不含明文，库内存的是可解密的密文。"""
    await _setup_platform(db)
    headers = await _login(client, "default", "ops", "password123")

    model_resp = await client.post("/api/admin/models", headers=headers, json=MODEL_PAYLOAD)
    model_id = model_resp.json()["data"]["id"]

    plaintext = "sk-test-1234567890abcdef"
    resp = await client.post(
        f"/api/admin/models/{model_id}/keys",
        headers=headers,
        json={"api_key": plaintext, "weight": 100},
    )
    assert resp.status_code == 200, resp.text

    body = resp.text
    data = resp.json()["data"]

    # 红线 1：响应体任何位置都不得出现明文
    assert plaintext not in body
    assert "key_cipher" not in data
    # 只返回末 4 位
    assert data["key_hint"] == plaintext[-4:]

    # 红线 2：库里存的是密文，且能解密回原文
    from sqlalchemy import select

    from app.models.model_config import ApiKey

    key = (await db.execute(select(ApiKey).where(ApiKey.id == data["id"]))).scalars().first()
    assert key is not None
    assert key.key_cipher != plaintext
    assert decrypt_secret(key.key_cipher) == plaintext


@pytest.mark.asyncio
async def test_list_keys_never_leaks_secret(client, db) -> None:
    await _setup_platform(db)
    headers = await _login(client, "default", "ops", "password123")

    model_resp = await client.post("/api/admin/models", headers=headers, json=MODEL_PAYLOAD)
    model_id = model_resp.json()["data"]["id"]
    plaintext = "sk-secret-should-never-appear"
    await client.post(
        f"/api/admin/models/{model_id}/keys",
        headers=headers,
        json={"api_key": plaintext},
    )

    resp = await client.get(f"/api/admin/models/{model_id}/keys", headers=headers)
    assert resp.status_code == 200
    assert plaintext not in resp.text
    assert "key_cipher" not in resp.text
    assert len(resp.json()["data"]["items"]) == 1


@pytest.mark.asyncio
async def test_platform_tenant_isolation(client, db) -> None:
    """平台管理员只能看到自己租户（平台租户）的模型与 Key。

    非平台租户无法通过本接口读取平台池的 Key 明细，
    这是「模型池由平台独占维护」的边界。
    """
    await _setup_platform(db)
    headers = await _login(client, "default", "ops", "password123")

    model_resp = await client.post("/api/admin/models", headers=headers, json=MODEL_PAYLOAD)
    model_id = model_resp.json()["data"]["id"]
    await client.post(
        f"/api/admin/models/{model_id}/keys",
        headers=headers,
        json={"api_key": "sk-platform-only"},
    )

    # 另一个租户的 owner（非平台管理员）完全无法进入管理端
    other = await make_tenant(db, slug="tenant-b")
    await make_user(db, other, username="bob", password="password123", role=UserRole.OWNER)
    headers_b = await _login(client, "tenant-b", "bob", "password123")

    assert (await client.get("/api/admin/models", headers=headers_b)).status_code == 403
    assert (
        await client.get(f"/api/admin/models/{model_id}/keys", headers=headers_b)
    ).status_code == 403
    assert (await client.get("/api/admin/keys/health", headers=headers_b)).status_code == 403


@pytest.mark.asyncio
async def test_member_cannot_manage_models(client, db) -> None:
    """普通成员无管理权限。"""
    tenant = await make_tenant(db, slug="acme")
    await make_user(db, tenant, username="member1", password="password123", role=UserRole.MEMBER)
    headers = await _login(client, "acme", "member1", "password123")

    resp = await client.post("/api/admin/models", headers=headers, json=MODEL_PAYLOAD)
    assert resp.status_code == 403


@pytest.mark.asyncio
async def test_tenant_owner_cannot_manage_models(client, db) -> None:
    """回归：C 端用户注册即 owner，但 owner 不等于平台管理员。

    这是本轮权限修正的核心：此前用 owner/admin 判权，
    导致每个普通用户都能增删平台模型、查看 Key 池。
    """
    tenant = await make_tenant(db, slug="u13800000001")
    await make_user(db, tenant, username="u00000001", password="password123", role=UserRole.OWNER)
    headers = await _login(client, "u13800000001", "u00000001", "password123")

    assert (await client.get("/api/admin/models", headers=headers)).status_code == 403
    assert (
        await client.post("/api/admin/models", headers=headers, json=MODEL_PAYLOAD)
    ).status_code == 403
    assert (await client.get("/api/admin/keys/health", headers=headers)).status_code == 403
    assert (await client.get("/api/admin/audit-logs", headers=headers)).status_code == 403


@pytest.mark.asyncio
async def test_delete_key_and_reset_cooldown(client, db) -> None:
    await _setup_platform(db)
    headers = await _login(client, "default", "ops", "password123")

    model_resp = await client.post("/api/admin/models", headers=headers, json=MODEL_PAYLOAD)
    model_id = model_resp.json()["data"]["id"]
    key_resp = await client.post(
        f"/api/admin/models/{model_id}/keys",
        headers=headers,
        json={"api_key": "sk-to-be-deleted"},
    )
    key_id = key_resp.json()["data"]["id"]

    resp = await client.post(f"/api/admin/keys/{key_id}/reset-cooldown", headers=headers)
    assert resp.status_code == 200

    resp = await client.delete(f"/api/admin/keys/{key_id}", headers=headers)
    assert resp.status_code == 200

    resp = await client.get(f"/api/admin/models/{model_id}/keys", headers=headers)
    assert resp.json()["data"]["total"] == 0


@pytest.mark.asyncio
async def test_set_default_model_switches(client, db) -> None:
    await _setup_platform(db)
    headers = await _login(client, "default", "ops", "password123")

    first = (
        await client.post("/api/admin/models", headers=headers, json=MODEL_PAYLOAD)
    ).json()["data"]
    assert first["is_default"] is True

    second = (
        await client.post(
            "/api/admin/models",
            headers=headers,
            json={**MODEL_PAYLOAD, "name": "GPT-4o", "provider": "openai", "model_name": "gpt-4o"},
        )
    ).json()["data"]
    assert second["is_default"] is False

    # 切换默认
    await client.patch(
        f"/api/admin/models/{second['id']}", headers=headers, json={"is_default": True}
    )

    items = (await client.get("/api/admin/models", headers=headers)).json()["data"]["items"]
    defaults = [m for m in items if m["is_default"]]
    assert len(defaults) == 1
    assert defaults[0]["id"] == second["id"]


@pytest.mark.asyncio
async def test_base_url_normalized_and_validated(client, db) -> None:
    """地址在写入前规范化，格式不合法直接 422。

    历史事故：base_url 手误写成 localhosy，直到对话时才报 getaddrinfo failed。
    """
    await _setup_platform(db)
    headers = await _login(client, "default", "ops", "password123")

    # 多余空格与尾部斜杠被规范化
    created = await client.post(
        "/api/admin/models",
        headers=headers,
        json={**MODEL_PAYLOAD, "base_url": "  https://api.deepseek.com/v1/  "},
    )
    assert created.status_code == 200, created.text
    assert created.json()["data"]["base_url"] == "https://api.deepseek.com/v1"

    # 缺协议
    bad = await client.post(
        "/api/admin/models",
        headers=headers,
        json={**MODEL_PAYLOAD, "name": "缺协议", "base_url": "api.deepseek.com/v1"},
    )
    assert bad.status_code == 422

    # 非 http(s) 协议
    bad2 = await client.post(
        "/api/admin/models",
        headers=headers,
        json={**MODEL_PAYLOAD, "name": "错协议", "base_url": "ftp://api.deepseek.com/v1"},
    )
    assert bad2.status_code == 422

    # 更新时同样校验
    model_id = created.json()["data"]["id"]
    bad3 = await client.patch(
        f"/api/admin/models/{model_id}",
        headers=headers,
        json={"base_url": "/v1"},
    )
    assert bad3.status_code == 422


@pytest.mark.asyncio
async def test_update_context_and_billing_fields(client, db) -> None:
    """后台必须能改上下文窗口、输出上限、温度、倍率。

    这几项直接决定用户扣多少积分、能塞多少上下文；
    之前后台编辑弹窗缺这几个字段，模型换规格时只能改库。
    """
    await _setup_platform(db)
    headers = await _login(client, "default", "ops", "password123")

    created = await client.post("/api/admin/models", headers=headers, json=MODEL_PAYLOAD)
    model_id = created.json()["data"]["id"]

    resp = await client.patch(
        f"/api/admin/models/{model_id}",
        headers=headers,
        json={
            "context_window": 200_000,
            "max_tokens": 16_384,
            "temperature": 0.3,
            "credit_multiplier": 0.5,
        },
    )
    assert resp.status_code == 200, resp.text
    data = resp.json()["data"]
    assert data["context_window"] == 200_000
    assert data["max_tokens"] == 16_384
    assert data["temperature"] == 0.3
    # 对外统一 1.0 口径
    assert data["credit_multiplier"] == 0.5

    # 重新读取确认已落库（库内 ×100 存整数）
    listed = await client.get("/api/admin/models", headers=headers)
    item = next(m for m in listed.json()["data"]["items"] if m["id"] == model_id)
    assert item["context_window"] == 200_000
    assert item["credit_multiplier"] == 0.5


@pytest.mark.asyncio
async def test_client_model_multiplier_matches_admin_scale(client, db) -> None:
    """客户端与管理端返回的倍率必须是同一口径（1.0 = 标准速度）。

    历史问题：/api/client/models 直接返回库内整数 100，
    而 /api/admin/models 返回 1.0，前端各自 /100 才不出错——
    口径分裂，任何新调用方都会踩坑。
    """
    await _setup_platform(db)
    headers = await _login(client, "default", "ops", "password123")

    created = await client.post(
        "/api/admin/models",
        headers=headers,
        json={**MODEL_PAYLOAD, "credit_multiplier": 1.5},
    )
    assert created.status_code == 200, created.text
    admin_value = created.json()["data"]["credit_multiplier"]
    assert admin_value == 1.5

    resp = await client.get("/api/client/models", headers=headers)
    assert resp.status_code == 200, resp.text
    item = resp.json()["data"]["items"][0]
    assert item["credit_multiplier"] == admin_value
