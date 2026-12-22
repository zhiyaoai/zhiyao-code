"""模型接口测试（含跨租户越权与密钥不外泄验证）。"""

from __future__ import annotations

from datetime import datetime, timezone

import pytest

from tests.conftest import make_tenant, make_user


async def _login(client, slug: str, username: str, password: str) -> dict:
    resp = await client.post(
        "/api/client/auth/login",
        json={"username": username, "password": password, "tenant_slug": slug},
    )
    assert resp.status_code == 200, resp.text
    return {"Authorization": f"Bearer {resp.json()['data']['access_token']}"}


@pytest.mark.asyncio
async def test_list_models_hides_secrets(client, db) -> None:
    """模型列表不得包含 base_url 与任何 Key 字段。"""
    from datetime import datetime, timezone

    from app.models.model_config import ModelConfig

    tenant = await make_tenant(db, slug="acme")
    await make_user(db, tenant, username="alice", password="password123")

    now = datetime.now(timezone.utc).replace(tzinfo=None)
    db.add(
        ModelConfig(
            tenant_id=tenant.id,
            name="Claude Sonnet",
            provider="anthropic",
            protocol="anthropic",
            model_name="claude-sonnet-4-5",
            base_url="https://secret-internal-endpoint.example.com",
            capabilities={"fc": True},
            context_window=200_000,
            is_default=True,
            created_at=now,
            updated_at=now,
        )
    )
    await db.commit()

    headers = await _login(client, "acme", "alice", "password123")
    resp = await client.get("/api/client/models", headers=headers)

    assert resp.status_code == 200
    items = resp.json()["data"]["items"]
    assert len(items) == 1
    assert "base_url" not in items[0]
    assert "key" not in str(items[0]).lower()
    assert items[0]["name"] == "Claude Sonnet"


@pytest.mark.asyncio
async def test_quota_endpoint_byok_unlimited(client, db) -> None:
    """全部模型都挂自有 Key 时视为不限额度。

    新口径：`unlimited` 由"模型是否全走 BYOK"决定。
    """
    from app.core.security import encrypt_secret
    from app.models.model_config import ApiKey, ModelConfig

    tenant = await make_tenant(db, slug="acme")
    user = await make_user(db, tenant, username="alice", password="password123")

    now = datetime.now(timezone.utc).replace(tzinfo=None)
    model = ModelConfig(
        tenant_id=tenant.id,
        name="自有模型",
        provider="deepseek",
        protocol="openai",
        model_name="deepseek-chat",
        base_url="https://api.deepseek.com/v1",
        capabilities={"fc": True},
        context_window=64000,
        is_default=True,
        status="active",
        created_at=now,
        updated_at=now,
    )
    db.add(model)
    await db.flush()
    db.add(
        ApiKey(
            tenant_id=tenant.id,
            model_config_id=model.id,
            key_cipher=encrypt_secret("sk-own-key"),
            key_hint="own1",
            status="active",
            created_at=now,
            updated_at=now,
        )
    )
    await db.commit()

    headers = await _login(client, "acme", "alice", "password123")
    resp = await client.get("/api/client/account/quota", headers=headers)

    assert resp.status_code == 200
    data = resp.json()["data"]
    assert data["unlimited"] is True
    assert data["byok_models"] == 1
    assert data["platform_models"] == 0
    assert data["total_models"] == 1


@pytest.mark.asyncio
async def test_quota_endpoint_mixed_billing(client, db) -> None:
    """有模型没挂自有 Key 时不算不限额度。"""
    from app.models.model_config import ModelConfig

    tenant = await make_tenant(db, slug="acme2")
    await make_user(db, tenant, username="alice", password="password123")

    now = datetime.now(timezone.utc).replace(tzinfo=None)
    db.add(
        ModelConfig(
            tenant_id=tenant.id,
            name="无 Key 模型",
            provider="deepseek",
            protocol="openai",
            model_name="deepseek-chat",
            base_url="https://api.deepseek.com/v1",
            capabilities={"fc": True},
            context_window=64000,
            is_default=True,
            status="active",
            created_at=now,
            updated_at=now,
        )
    )
    await db.commit()

    headers = await _login(client, "acme2", "alice", "password123")
    resp = await client.get("/api/client/account/quota", headers=headers)

    assert resp.status_code == 200
    data = resp.json()["data"]
    assert data["unlimited"] is False
    assert data["platform_models"] == 1


@pytest.mark.asyncio
async def test_platform_admin_sees_real_balance_not_unlimited(client, db) -> None:
    """平台管理员必须看到真实余额，不能被判成「不限量」。

    回归：后台给 admin 发放积分后，前台仍显示「不限量」。
    根因是 `_billing_marks` 把「当前租户在该模型下有 active Key」判成 BYOK，
    而平台租户（slug=default）持有的 Key 就是平台池本身——
    于是平台管理员的所有模型都被判成 byok，`unlimited` 恒为 True，
    前端用「不限量」替换掉了真实余额。

    BYOK 的语义是「工作区自带 Key 绕过平台计费」，平台租户自己不是 BYOK。
    """
    from app.models.billing import QuotaLedger
    from app.models.model_config import ApiKey, ModelConfig

    platform = await make_tenant(db, slug="default")
    user = await make_user(db, platform, username="admin", password="password123")
    user.is_platform_admin = True

    now = datetime.now(timezone.utc).replace(tzinfo=None)
    model = ModelConfig(
        tenant_id=platform.id,
        name="平台模型",
        provider="deepseek",
        protocol="openai",
        model_name="deepseek-chat",
        base_url="https://api.deepseek.com/v1",
        capabilities={"fc": True},
        context_window=64000,
        is_default=True,
        status="active",
        created_at=now,
        updated_at=now,
    )
    db.add(model)
    await db.flush()

    # 平台 Key 池挂在平台租户下——这正是被误判成 BYOK 的那批 Key
    db.add(
        ApiKey(
            tenant_id=platform.id,
            model_config_id=model.id,
            key_cipher="encrypted-placeholder",
            key_hint="0000",
            status="active",
        )
    )
    # 后台发放 500 积分
    db.add(
        QuotaLedger(
            tenant_id=platform.id,
            user_id=user.id,
            change_type="grant",
            amount=500,
            balance_after=500,
            ref_type="manual",
            ref_id="admin-grant",
            remark="后台发放",
            created_at=now,
        )
    )
    await db.commit()

    headers = await _login(client, "default", "admin", "password123")
    resp = await client.get("/api/client/account/quota", headers=headers)

    assert resp.status_code == 200, resp.text
    data = resp.json()["data"]
    assert data["unlimited"] is False
    assert data["balance"] == 500
    assert data["platform_models"] == 1
    assert data["byok_models"] == 0


@pytest.mark.asyncio
async def test_team_workspace_also_sees_platform_pool(client, db) -> None:
    """团队工作区没有自有模型时，也能用平台池——平台池不是个人用户专属。"""
    from app.models.model_config import ModelConfig
    from app.models.tenant import TenantType

    platform = await make_tenant(db, slug="default")
    team = await make_tenant(db, slug="acme-team", type_=TenantType.TEAM)
    await make_user(db, team, username="boss", password="password123")

    now = datetime.now(timezone.utc).replace(tzinfo=None)
    db.add(
        ModelConfig(
            tenant_id=platform.id,
            name="平台池模型",
            provider="deepseek",
            protocol="openai",
            model_name="deepseek-chat",
            base_url="https://api.deepseek.com/v1",
            capabilities={"fc": True},
            context_window=64000,
            is_default=True,
            status="active",
            created_at=now,
            updated_at=now,
        )
    )
    await db.commit()

    headers = await _login(client, "acme-team", "boss", "password123")

    resp = await client.get("/api/client/models", headers=headers)
    assert resp.status_code == 200, resp.text
    items = resp.json()["data"]["items"]
    assert [m["name"] for m in items] == ["平台池模型"]
    assert items[0]["owned"] is False
    # 没有自有 Key → 走平台额度
    assert items[0]["billing"] == "platform"

    # 但普通用户无权进入平台模型管理（模型池由平台管理员独占维护）
    admin_resp = await client.get("/api/admin/models", headers=headers)
    assert admin_resp.status_code == 403
