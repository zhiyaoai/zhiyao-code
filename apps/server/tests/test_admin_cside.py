"""C 端运营接口测试。

重点验证：
1. 仅平台管理员可访问（工作区管理员 403）
2. 套餐增改与审计
3. 订单退款：扣回额度 + 关闭订阅 + 状态流转
4. 工作区列表覆盖个人与团队，额度可调
5. 收入看板统计（ARPU 按工作区算）
6. 用户管理：权限授予/取消、封禁/解封、重置密码、详情聚合
"""

from __future__ import annotations

from datetime import datetime, timezone

import pytest
from sqlalchemy import select

from app.models.billing import Order, Plan
from app.models.tenant import TenantType, User, UserSession
from app.services.quota import QuotaService
from tests.conftest import make_tenant, make_user


async def _platform_headers(client, db) -> dict:
    """平台管理员（default 租户 + is_platform_admin）。"""
    tenant = await make_tenant(db, slug="default")
    user = await make_user(db, tenant, username="ops", role="owner")
    user.is_platform_admin = True
    await db.commit()

    resp = await client.post(
        "/api/client/auth/login",
        json={"username": "ops", "password": "password123", "tenant_slug": "default"},
    )
    assert resp.status_code == 200, resp.text
    return {"Authorization": f"Bearer {resp.json()['data']['access_token']}"}


async def _tenant_admin_headers(client, db) -> dict:
    """普通工作区管理员（非平台管理员）。"""
    tenant = await make_tenant(db, slug="acme")
    await make_user(db, tenant, username="boss", role="owner")
    resp = await client.post(
        "/api/client/auth/login",
        json={"username": "boss", "password": "password123", "tenant_slug": "acme"},
    )
    assert resp.status_code == 200, resp.text
    return {"Authorization": f"Bearer {resp.json()['data']['access_token']}"}


async def _make_plan(db, code: str = "pro_month", quota: int = 20_000) -> Plan:
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    plan = Plan(
        code=code,
        name="专业版 · 月付",
        price_cents=4900,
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


async def _make_c_user(db) -> tuple[Tenant, object]:
    """创建一个 C 端 personal 租户与其用户。"""
    tenant = await make_tenant(
        db,
        slug="u13800001111",
        type_=TenantType.PERSONAL,
    )
    user = await make_user(db, tenant, username="u00001111", role="owner")
    return tenant, user


@pytest.mark.asyncio
async def test_tenant_admin_forbidden(client, db) -> None:
    headers = await _tenant_admin_headers(client, db)
    resp = await client.get("/api/admin/cside/plans", headers=headers)
    assert resp.status_code == 403

    resp2 = await client.get("/api/admin/cside/workspaces", headers=headers)
    assert resp2.status_code == 403


@pytest.mark.asyncio
async def test_plan_crud(client, db) -> None:
    headers = await _platform_headers(client, db)

    created = await client.post(
        "/api/admin/cside/plans",
        json={
            "code": "starter",
            "name": "入门版",
            "price_cents": 1900,
            "period": "month",
            "quota_credits": 5_000,
            "features": {"desc": "适合尝鲜"},
        },
        headers=headers,
    )
    assert created.status_code == 200, created.text
    plan_id = created.json()["data"]["id"]
    assert created.json()["data"]["price_cents"] == 1900

    # 编码重复
    dup = await client.post(
        "/api/admin/cside/plans",
        json={"code": "starter", "name": "重复", "price_cents": 100},
        headers=headers,
    )
    assert dup.status_code == 409

    updated = await client.patch(
        f"/api/admin/cside/plans/{plan_id}",
        json={"price_cents": 2900, "is_active": False},
        headers=headers,
    )
    assert updated.status_code == 200
    assert updated.json()["data"]["price_cents"] == 2900
    assert updated.json()["data"]["is_active"] is False

    listing = await client.get("/api/admin/cside/plans", headers=headers)
    assert listing.json()["data"]["total"] == 1


@pytest.mark.asyncio
async def test_refund_order_deducts_quota(client, db) -> None:
    headers = await _platform_headers(client, db)
    plan = await _make_plan(db)
    tenant, user = await _make_c_user(db)

    # 造一笔已支付订单
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    order = Order(
        tenant_id=tenant.id,
        order_no="ZY-REFUND-1",
        user_id=user.id,
        plan_id=plan.id,
        amount_cents=4900,
        currency="CNY",
        status="paid",
        pay_channel="manual",
        paid_at=now,
        created_at=now,
        updated_at=now,
    )
    db.add(order)
    await db.commit()

    # 给用户加积分（模拟支付到账，与套餐面值一致）
    from app.services.quota import QuotaService

    quota = QuotaService(db)
    await quota.grant(tenant, user_id=user.id, amount=20_000, change_type="package")
    await db.commit()

    resp = await client.post(
        "/api/admin/cside/orders/ZY-REFUND-1/refund",
        json={"reason": "用户申请退款"},
        headers=headers,
    )
    assert resp.status_code == 200, resp.text
    assert resp.json()["data"]["status"] == "refunded"

    balance = await quota.get_balance(user.id)
    assert balance == 0


@pytest.mark.asyncio
async def test_refund_requires_paid_status(client, db) -> None:
    headers = await _platform_headers(client, db)
    plan = await _make_plan(db)
    tenant, user = await _make_c_user(db)

    now = datetime.now(timezone.utc).replace(tzinfo=None)
    db.add(
        Order(
            tenant_id=tenant.id,
            order_no="ZY-PENDING-1",
            user_id=user.id,
            plan_id=plan.id,
            amount_cents=4900,
            currency="CNY",
            status="pending",
            created_at=now,
            updated_at=now,
        )
    )
    await db.commit()

    resp = await client.post("/api/admin/cside/orders/ZY-PENDING-1/refund", json={}, headers=headers)
    assert resp.status_code == 400


@pytest.mark.asyncio
async def test_list_workspaces_includes_personal_and_team(client, db) -> None:
    """运营面板必须看到全部工作区。"""
    headers = await _platform_headers(client, db)
    await _make_c_user(db)
    team = await make_tenant(db, slug="acme-team")
    await make_user(db, team, username="boss", role="owner")

    resp = await client.get("/api/admin/cside/workspaces", headers=headers)
    assert resp.status_code == 200, resp.text
    items = resp.json()["data"]["items"]

    by_slug = {i["slug"]: i for i in items}
    assert "u13800001111" in by_slug
    assert "acme-team" in by_slug

    personal = by_slug["u13800001111"]
    assert personal["type"] == "personal"
    assert personal["member_count"] == 1
    assert personal["balance"] == 0

    team_row = by_slug["acme-team"]
    assert team_row["type"] == "team"


@pytest.mark.asyncio
async def test_adjust_workspace_quota(client, db) -> None:
    headers = await _platform_headers(client, db)
    tenant, _user = await _make_c_user(db)

    resp = await client.post(
        f"/api/admin/cside/workspaces/{tenant.id}/quota",
        json={"amount": 1_000_000, "remark": "客服补偿"},
        headers=headers,
    )
    assert resp.status_code == 200, resp.text
    assert resp.json()["data"]["balance"] == 1_000_000

    # 负数扣减
    resp2 = await client.post(
        f"/api/admin/cside/workspaces/{tenant.id}/quota",
        json={"amount": -400_000},
        headers=headers,
    )
    assert resp2.status_code == 200
    assert resp2.json()["data"]["balance"] == 600_000


@pytest.mark.asyncio
async def test_update_workspace_status(client, db) -> None:
    headers = await _platform_headers(client, db)
    tenant, _user = await _make_c_user(db)

    resp = await client.patch(
        f"/api/admin/cside/workspaces/{tenant.id}",
        json={"status": "suspended"},
        headers=headers,
    )
    assert resp.status_code == 200, resp.text
    data = resp.json()["data"]
    assert data["status"] == "suspended"

    # 非法状态
    bad = await client.patch(
        f"/api/admin/cside/workspaces/{tenant.id}",
        json={"status": "disabled"},
        headers=headers,
    )
    assert bad.status_code == 400


@pytest.mark.asyncio
async def test_revenue_overview(client, db) -> None:
    headers = await _platform_headers(client, db)
    plan = await _make_plan(db)
    tenant, user = await _make_c_user(db)

    now = datetime.now(timezone.utc).replace(tzinfo=None)
    for i in range(2):
        db.add(
            Order(
                tenant_id=tenant.id,
                order_no=f"ZY-REV-{i}",
                user_id=user.id,
                plan_id=plan.id,
                amount_cents=4900,
                currency="CNY",
                status="paid",
                pay_channel="manual",
                paid_at=now,
                created_at=now,
                updated_at=now,
            )
        )
    await db.commit()

    resp = await client.get("/api/admin/cside/revenue?days=30", headers=headers)
    assert resp.status_code == 200, resp.text
    data = resp.json()["data"]
    assert data["orders"] == 2
    assert data["gmv_cents"] == 9800
    assert data["paying_users"] == 1
    assert data["paying_workspaces"] == 1
    assert data["arpu_cents"] == 9800
    assert len(data["by_plan"]) == 1


# ==================== 用户管理：权限 / 状态 / 密码 / 详情 ====================


@pytest.mark.asyncio
async def test_grant_and_revoke_platform_admin(client, db) -> None:
    """授予/取消平台管理员。"""
    headers = await _platform_headers(client, db)
    _tenant, user = await _make_c_user(db)

    resp = await client.patch(
        f"/api/admin/cside/users/{user.id}",
        json={"is_platform_admin": True},
        headers=headers,
    )
    assert resp.status_code == 200, resp.text
    assert resp.json()["data"]["is_platform_admin"] is True

    await db.refresh(user)
    assert user.is_platform_admin is True

    # 取消
    resp = await client.patch(
        f"/api/admin/cside/users/{user.id}",
        json={"is_platform_admin": False},
        headers=headers,
    )
    assert resp.status_code == 200
    assert resp.json()["data"]["is_platform_admin"] is False


@pytest.mark.asyncio
async def test_cannot_revoke_own_platform_admin(client, db) -> None:
    """不能取消自己的平台管理员权限，避免把自己锁在外面。"""
    headers = await _platform_headers(client, db)
    me = (
        await db.execute(select(User).where(User.username == "ops"))
    ).scalars().first()

    resp = await client.patch(
        f"/api/admin/cside/users/{me.id}",
        json={"is_platform_admin": False},
        headers=headers,
    )
    assert resp.status_code == 400
    assert "自己" in resp.json()["message"]


@pytest.mark.asyncio
async def test_disable_user_blocks_login(client, db) -> None:
    """封禁后拒绝登录；解封后恢复。"""
    headers = await _platform_headers(client, db)
    tenant, user = await _make_c_user(db)

    resp = await client.patch(
        f"/api/admin/cside/users/{user.id}",
        json={"status": "disabled"},
        headers=headers,
    )
    assert resp.status_code == 200, resp.text

    login = await client.post(
        "/api/client/auth/login",
        json={"username": "u00001111", "password": "password123", "tenant_slug": tenant.slug},
    )
    assert login.status_code == 403

    # 解封后可登录
    await client.patch(
        f"/api/admin/cside/users/{user.id}",
        json={"status": "active"},
        headers=headers,
    )
    login2 = await client.post(
        "/api/client/auth/login",
        json={"username": "u00001111", "password": "password123", "tenant_slug": tenant.slug},
    )
    assert login2.status_code == 200


@pytest.mark.asyncio
async def test_cannot_disable_self(client, db) -> None:
    headers = await _platform_headers(client, db)
    me = (await db.execute(select(User).where(User.username == "ops"))).scalars().first()

    resp = await client.patch(
        f"/api/admin/cside/users/{me.id}",
        json={"status": "disabled"},
        headers=headers,
    )
    assert resp.status_code == 400


@pytest.mark.asyncio
async def test_reset_password_revokes_sessions(client, db) -> None:
    """重置密码后旧密码失效，且在线会话被吊销。"""
    headers = await _platform_headers(client, db)
    tenant, user = await _make_c_user(db)

    # 先登录一次，产生会话
    old_login = await client.post(
        "/api/client/auth/login",
        json={"username": "u00001111", "password": "password123", "tenant_slug": tenant.slug},
    )
    assert old_login.status_code == 200

    # 记录重置前的会话 id，用于验证被吊销
    before_ids = {
        s.id
        for s in (
            await db.execute(select(UserSession).where(UserSession.user_id == user.id))
        ).scalars().all()
    }
    assert before_ids

    resp = await client.patch(
        f"/api/admin/cside/users/{user.id}",
        json={"new_password": "newpassword456"},
        headers=headers,
    )
    assert resp.status_code == 200, resp.text
    assert resp.json()["data"]["password_reset"] is True

    # 旧密码失效
    bad = await client.post(
        "/api/client/auth/login",
        json={"username": "u00001111", "password": "password123", "tenant_slug": tenant.slug},
    )
    assert bad.status_code == 401

    # 新密码可登录
    good = await client.post(
        "/api/client/auth/login",
        json={"username": "u00001111", "password": "newpassword456", "tenant_slug": tenant.slug},
    )
    assert good.status_code == 200

    # 重置前存在的会话必须全部被吊销（新登录产生的会话不受影响）
    rows = (
        await db.execute(
            select(UserSession.id, UserSession.revoked_at).where(
                UserSession.user_id == user.id
            )
        )
    ).all()
    old_rows = [(sid, revoked) for sid, revoked in rows if sid in before_ids]
    assert old_rows
    assert all(revoked is not None for _sid, revoked in old_rows)


@pytest.mark.asyncio
async def test_reset_password_rejects_short(client, db) -> None:
    headers = await _platform_headers(client, db)
    _tenant, user = await _make_c_user(db)

    resp = await client.patch(
        f"/api/admin/cside/users/{user.id}",
        json={"new_password": "short"},
        headers=headers,
    )
    assert resp.status_code == 400


@pytest.mark.asyncio
async def test_user_detail_aggregates(client, db) -> None:
    """用户详情聚合：资料 + 流水 + 订单 + 邀请。"""
    headers = await _platform_headers(client, db)
    tenant, user = await _make_c_user(db)

    # 造一笔流水与一笔订单
    quota = QuotaService(db)
    await quota.grant(tenant, user_id=user.id, amount=1000, change_type="adjust")
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    db.add(
        Order(
            tenant_id=tenant.id,
            order_no="ZY-DETAIL-1",
            user_id=user.id,
            plan_id=1,
            amount_cents=4900,
            currency="CNY",
            status="paid",
            pay_channel="manual",
            paid_at=now,
            created_at=now,
            updated_at=now,
        )
    )
    await db.commit()

    resp = await client.get(f"/api/admin/cside/users/{user.id}/detail", headers=headers)
    assert resp.status_code == 200, resp.text
    data = resp.json()["data"]

    assert data["user"]["id"] == user.id
    assert data["user"]["balance"] == 1000
    assert len(data["ledger"]) == 1
    assert data["ledger"][0]["change_type"] == "adjust"
    assert len(data["orders"]) == 1
    assert data["orders"][0]["order_no"] == "ZY-DETAIL-1"
    assert data["invites"]["inviter"] is None


@pytest.mark.asyncio
async def test_update_user_requires_platform_admin(client, db) -> None:
    """普通工作区 owner 无权改用户权限/状态。"""
    headers = await _tenant_admin_headers(client, db)
    _tenant, user = await _make_c_user(db)

    resp = await client.patch(
        f"/api/admin/cside/users/{user.id}",
        json={"is_platform_admin": True},
        headers=headers,
    )
    assert resp.status_code == 403


@pytest.mark.asyncio
async def test_platform_settings_require_platform_admin(client, db) -> None:
    """回归：平台级配置（支付/短信/SSO）的**读接口**也必须校验平台管理员。

    这些是只读接口，早期容易漏加权限——但泄露支付商户号、短信服务商配置
    同样是安全事故，不能因为「只是 GET」就放行。
    """
    headers = await _tenant_admin_headers(client, db)

    for path in (
        "/api/admin/settings/payment",
        "/api/admin/settings/sms",
        "/api/admin/settings/sso",
    ):
        resp = await client.get(path, headers=headers)
        assert resp.status_code == 403, f"{path} 应拒绝工作区管理员，实际 {resp.status_code}"
