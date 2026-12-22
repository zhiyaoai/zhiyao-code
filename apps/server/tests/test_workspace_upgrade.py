"""套餐购买到账测试（C 端核心链路）。

验证：下单 → 沙箱支付 → 套餐积分记到下单用户账本。
"""

from __future__ import annotations

from datetime import datetime, timezone

import pytest

from app.models.billing import Plan
from app.models.tenant import TenantType
from tests.conftest import make_tenant, make_user


async def _login(client, slug: str, username: str, password: str = "password123") -> dict:
    resp = await client.post(
        "/api/client/auth/login",
        json={"username": username, "password": password, "tenant_slug": slug},
    )
    assert resp.status_code == 200, resp.text
    return {"Authorization": f"Bearer {resp.json()['data']['access_token']}"}


async def _make_plan(db, *, code: str = "pro_month", quota: int = 100_000) -> Plan:
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    plan = Plan(
        code=code,
        name="专业版 · 月付",
        price_cents=19900,
        currency="CNY",
        period="month",
        quota_credits=quota,
        features={"desc": "适合个人开发者"},
        is_active=True,
        sort_order=1,
        created_at=now,
        updated_at=now,
    )
    db.add(plan)
    await db.commit()
    await db.refresh(plan)
    return plan


@pytest.mark.asyncio
async def test_purchase_grants_credits(client, db) -> None:
    """购买套餐后积分发放到下单用户账本。"""
    from app.services.quota import QuotaService

    tenant = await make_tenant(
        db,
        slug="u13800003333",
        type_=TenantType.PERSONAL,
    )
    owner = await make_user(db, tenant, username="owner3", role="owner")
    headers = await _login(client, "u13800003333", "owner3")

    plan = await _make_plan(db)
    created = await client.post("/api/client/orders", json={"plan_id": plan.id}, headers=headers)
    assert created.status_code == 200, created.text
    order_no = created.json()["data"]["order"]["order_no"]

    paid = await client.post(
        f"/api/client/orders/{order_no}/sandbox-pay", headers=headers
    )
    assert paid.status_code == 200, paid.text

    quota = QuotaService(db)
    assert await quota.get_balance(owner.id) == plan.quota_credits
