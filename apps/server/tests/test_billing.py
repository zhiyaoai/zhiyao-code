"""C 端计费链路测试。

重点验证：
1. 注册赠额度
2. 下单 → 沙箱支付 → 额度到账
3. 回调幂等（重复支付不重复发额度）
4. 跨用户不可见他人订单
"""

from __future__ import annotations

import pytest
from sqlalchemy import select

from app.models.billing import Order, Plan
from app.models.tenant import Tenant, UserRole
from tests.conftest import make_tenant, make_user


async def _login(client, slug: str, username: str, password: str) -> dict:
    resp = await client.post(
        "/api/client/auth/login",
        json={"username": username, "password": password, "tenant_slug": slug},
    )
    assert resp.status_code == 200, resp.text
    return {"Authorization": f"Bearer {resp.json()['data']['access_token']}"}


async def _make_plan(db, code: str = "pro_month", price: int = 4900, quota: int = 20_000) -> Plan:
    from datetime import datetime, timezone

    now = datetime.now(timezone.utc).replace(tzinfo=None)
    plan = Plan(
        code=code,
        name="专业版 · 月付",
        price_cents=price,
        currency="CNY",
        period="month",
        quota_credits=quota,
        features={},
        is_active=True,
        sort_order=1,
        created_at=now,
        updated_at=now,
    )
    db.add(plan)
    await db.commit()
    await db.refresh(plan)
    return plan


async def _make_platform_tenant(db) -> Tenant:
    """C 端注册需要 slug=default 的平台租户。"""
    return await make_tenant(db, slug="default")


@pytest.mark.asyncio
async def test_list_plans_public(client, db) -> None:
    await _make_plan(db)
    resp = await client.get("/api/client/plans")
    assert resp.status_code == 200
    assert len(resp.json()["data"]["items"]) == 1


@pytest.mark.asyncio
async def test_order_and_sandbox_pay_grants_quota(client, db) -> None:
    """下单 → 沙箱支付 → 额度到账。"""
    tenant = await _make_platform_tenant(db)
    await make_user(db, tenant, username="buyer", password="password123", role=UserRole.MEMBER)
    headers = await _login(client, "default", "buyer", "password123")
    plan = await _make_plan(db)

    # 下单
    resp = await client.post(
        "/api/client/orders", headers=headers, json={"plan_id": plan.id}
    )
    assert resp.status_code == 200, resp.text
    order = resp.json()["data"]["order"]
    assert order["status"] == "pending"
    assert resp.json()["data"]["pay"]["provider"] == "sandbox"

    # 沙箱支付
    resp = await client.post(
        f"/api/client/orders/{order['order_no']}/sandbox-pay", headers=headers
    )
    assert resp.status_code == 200
    assert resp.json()["data"]["order"]["status"] == "paid"

    # 额度到账
    resp = await client.get("/api/client/account/overview", headers=headers)
    assert resp.json()["data"]["balance"] == 20_000


@pytest.mark.asyncio
async def test_repeated_pay_is_idempotent(client, db) -> None:
    """重复支付同一订单，额度只发一次。"""
    tenant = await _make_platform_tenant(db)
    await make_user(db, tenant, username="buyer2", password="password123", role=UserRole.MEMBER)
    headers = await _login(client, "default", "buyer2", "password123")
    plan = await _make_plan(db)

    order_no = (
        await client.post("/api/client/orders", headers=headers, json={"plan_id": plan.id})
    ).json()["data"]["order"]["order_no"]

    await client.post(f"/api/client/orders/{order_no}/sandbox-pay", headers=headers)
    balance_first = (
        await client.get("/api/client/account/overview", headers=headers)
    ).json()["data"]["balance"]

    # 重复支付
    await client.post(f"/api/client/orders/{order_no}/sandbox-pay", headers=headers)
    balance_second = (
        await client.get("/api/client/account/overview", headers=headers)
    ).json()["data"]["balance"]

    assert balance_first == balance_second == 20_000


@pytest.mark.asyncio
async def test_order_isolated_across_users(client, db) -> None:
    """A 用户看不到 B 用户的订单。"""
    tenant = await _make_platform_tenant(db)
    await make_user(db, tenant, username="alice", password="password123", role=UserRole.MEMBER)
    await make_user(db, tenant, username="bob", password="password123", role=UserRole.MEMBER)
    plan = await _make_plan(db)

    headers_a = await _login(client, "default", "alice", "password123")
    order_no = (
        await client.post("/api/client/orders", headers=headers_a, json={"plan_id": plan.id})
    ).json()["data"]["order"]["order_no"]

    headers_b = await _login(client, "default", "bob", "password123")

    # B 的订单列表为空
    resp = await client.get("/api/client/orders", headers=headers_b)
    assert resp.json()["data"]["items"] == []

    # B 直接查 A 的订单 → 404
    resp = await client.get(f"/api/client/orders/{order_no}", headers=headers_b)
    assert resp.status_code == 404


@pytest.mark.asyncio
async def test_invalid_plan_rejected(client, db) -> None:
    tenant = await _make_platform_tenant(db)
    await make_user(db, tenant, username="c", password="password123", role=UserRole.MEMBER)
    headers = await _login(client, "default", "c", "password123")

    resp = await client.post("/api/client/orders", headers=headers, json={"plan_id": 9999})
    assert resp.status_code == 404


@pytest.mark.asyncio
async def test_sms_register_grants_bonus(client, db) -> None:
    """短信注册赠送免费额度。"""
    await _make_platform_tenant(db)

    # 发送验证码
    resp = await client.post(
        "/api/client/auth/sms-code", json={"phone": "13812345678", "scene": "register"}
    )
    assert resp.status_code == 200, resp.text
    code = resp.json()["data"].get("debug_code")
    assert code is not None, "mock 模式应返回 debug_code"

    # 注册
    resp = await client.post(
        "/api/client/auth/register-sms",
        json={"phone": "13812345678", "code": code, "password": "user12345678"},
    )
    assert resp.status_code == 200, resp.text
    headers = {"Authorization": f"Bearer {resp.json()['data']['access_token']}"}

    # 赠额度
    resp = await client.get("/api/client/account/overview", headers=headers)
    assert resp.json()["data"]["balance"] == 500


@pytest.mark.asyncio
async def test_wrong_sms_code_rejected(client, db) -> None:
    await _make_platform_tenant(db)
    await client.post(
        "/api/client/auth/sms-code", json={"phone": "13811112222", "scene": "register"}
    )

    resp = await client.post(
        "/api/client/auth/register-sms",
        json={"phone": "13811112222", "code": "000000", "password": "user12345678"},
    )
    assert resp.status_code == 400
