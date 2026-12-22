"""积分体系测试：邀请码、兑换码、月度免费积分、批量发放。

覆盖旧版移植过来的四块能力，重点验证：
- 邀请码编解码可逆
- 兑换码并发/重复兑换防护
- 月度积分惰性发放的周期判定
- 批量发放的部分失败可观测
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

import pytest
from sqlalchemy import select

from app.models.billing import RedemptionCode
from app.services.credits import (
    INVITED_BONUS_CREDITS,
    INVITE_REWARD_CREDITS,
    InviteService,
    RedemptionService,
    generate_redeem_code,
)
from app.services.quota import MONTHLY_GRANT_INTERVAL, QuotaService
from app.utils.invite import decode_invite_code, encode_invite_code
from tests.conftest import make_tenant, make_user


def _now() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


class TestInviteCode:
    """邀请码编解码。"""

    def test_roundtrip(self) -> None:
        for uid in (1, 42, 999, 12345, 999_999):
            code = encode_invite_code(uid)
            assert len(code) == 6
            assert decode_invite_code(code) == uid

    def test_invalid_code(self) -> None:
        assert decode_invite_code("") is None
        assert decode_invite_code("ABC") is None  # 长度不对
        assert decode_invite_code("AAAAA0") is None  # 含非法字符 0
        assert decode_invite_code("222222") is None  # 全填充字符，解出来 <= 0

    def test_lowercase_accepted(self) -> None:
        code = encode_invite_code(8888)
        assert decode_invite_code(code.lower()) == 8888

    def test_zero_user_id_rejected(self) -> None:
        with pytest.raises(ValueError):
            encode_invite_code(0)


class TestMonthlyGrant:
    """月度免费积分惰性发放。"""

    @pytest.mark.asyncio
    async def test_no_monthly_configured(self, db) -> None:
        tenant = await make_tenant(db, slug="m1")
        user = await make_user(db, tenant, username="m1u")
        assert user.quota_monthly == 0

        service = QuotaService(db)
        assert await service.grant_monthly_if_due(user) is None

    @pytest.mark.asyncio
    async def test_first_grant(self, db) -> None:
        tenant = await make_tenant(db, slug="m2")
        user = await make_user(db, tenant, username="m2u")
        user.quota_monthly = 1000
        await db.commit()

        service = QuotaService(db)
        granted = await service.grant_monthly_if_due(user)

        assert granted == 1000
        assert await service.get_balance(user.id) == 1000
        assert user.last_credit_grant_at is not None

    @pytest.mark.asyncio
    async def test_not_due_within_interval(self, db) -> None:
        tenant = await make_tenant(db, slug="m3")
        user = await make_user(db, tenant, username="m3u")
        user.quota_monthly = 1000
        user.last_credit_grant_at = _now() - timedelta(days=5)
        await db.commit()

        service = QuotaService(db)
        assert await service.grant_monthly_if_due(user) is None
        assert await service.get_balance(user.id) == 0

    @pytest.mark.asyncio
    async def test_due_after_interval(self, db) -> None:
        tenant = await make_tenant(db, slug="m4")
        user = await make_user(db, tenant, username="m4u")
        user.quota_monthly = 800
        user.last_credit_grant_at = _now() - MONTHLY_GRANT_INTERVAL - timedelta(days=1)
        await db.commit()

        service = QuotaService(db)
        assert await service.grant_monthly_if_due(user) == 800
        assert await service.get_balance(user.id) == 800

    @pytest.mark.asyncio
    async def test_grant_accumulates_not_resets(self, db) -> None:
        """月度积分是「补贴累加」，不是「配额重置」——这是 C 端化后的既定语义。"""
        tenant = await make_tenant(db, slug="m5")
        user = await make_user(db, tenant, username="m5u")
        user.quota_monthly = 500
        await db.commit()

        service = QuotaService(db)
        await service.grant_monthly_if_due(user)

        # 隔一个月再发一次：余额应累加
        user.last_credit_grant_at = _now() - MONTHLY_GRANT_INTERVAL - timedelta(days=1)
        await db.commit()
        await service.grant_monthly_if_due(user)

        assert await service.get_balance(user.id) == 1000


class TestInviteService:
    """邀请关系与奖励。"""

    @pytest.mark.asyncio
    async def test_bind_inviter(self, db) -> None:
        tenant = await make_tenant(db, slug="inv1")
        inviter = await make_user(db, tenant, username="inviter")
        invited = await make_user(db, tenant, username="invited")

        code = encode_invite_code(inviter.id)
        relation = await InviteService(db).bind_inviter(new_user=invited, invite_code=code)

        assert relation is not None
        assert relation.inviter_user_id == inviter.id
        assert relation.status == "pending"

    @pytest.mark.asyncio
    async def test_bind_ignores_invalid_code(self, db) -> None:
        tenant = await make_tenant(db, slug="inv2")
        invited = await make_user(db, tenant, username="invited2")

        relation = await InviteService(db).bind_inviter(
            new_user=invited, invite_code="NOTEXIST"
        )
        assert relation is None

    @pytest.mark.asyncio
    async def test_bind_rejects_self_invite(self, db) -> None:
        tenant = await make_tenant(db, slug="inv3")
        user = await make_user(db, tenant, username="self")

        code = encode_invite_code(user.id)
        relation = await InviteService(db).bind_inviter(new_user=user, invite_code=code)
        assert relation is None

    @pytest.mark.asyncio
    async def test_reward_on_first_consume(self, db) -> None:
        tenant = await make_tenant(db, slug="inv4")
        inviter = await make_user(db, tenant, username="inviter4")
        invited = await make_user(db, tenant, username="invited4")

        service = InviteService(db)
        await service.bind_inviter(
            new_user=invited, invite_code=encode_invite_code(inviter.id)
        )
        await service.reward_on_first_consume(invited)

        quota = QuotaService(db)
        assert await quota.get_balance(inviter.id) == INVITE_REWARD_CREDITS
        assert await quota.get_balance(invited.id) == INVITED_BONUS_CREDITS

    @pytest.mark.asyncio
    async def test_reward_is_idempotent(self, db) -> None:
        """重复触发不会重复发放。"""
        tenant = await make_tenant(db, slug="inv5")
        inviter = await make_user(db, tenant, username="inviter5")
        invited = await make_user(db, tenant, username="invited5")

        service = InviteService(db)
        await service.bind_inviter(
            new_user=invited, invite_code=encode_invite_code(inviter.id)
        )
        await service.reward_on_first_consume(invited)
        await service.reward_on_first_consume(invited)

        quota = QuotaService(db)
        assert await quota.get_balance(inviter.id) == INVITE_REWARD_CREDITS


class TestRedemption:
    """兑换码。"""

    @pytest.mark.asyncio
    async def test_redeem_success(self, db) -> None:
        tenant = await make_tenant(db, slug="rd1")
        user = await make_user(db, tenant, username="rd1u")

        code = generate_redeem_code()
        db.add(
            RedemptionCode(
                tenant_id=tenant.id,
                code=code,
                credits=300,
                batch_id="B1",
                max_uses=1,
                used_count=0,
                created_at=_now(),
            )
        )
        await db.commit()

        credits = await RedemptionService(db).redeem(user=user, tenant=tenant, code=code)
        assert credits == 300
        assert await QuotaService(db).get_balance(user.id) == 300

    @pytest.mark.asyncio
    async def test_redeem_twice_by_same_user(self, db) -> None:
        from app.core.response import BadRequestError

        tenant = await make_tenant(db, slug="rd2")
        user = await make_user(db, tenant, username="rd2u")

        code = generate_redeem_code()
        db.add(
            RedemptionCode(
                tenant_id=tenant.id,
                code=code,
                credits=100,
                batch_id="B2",
                max_uses=5,
                used_count=0,
                created_at=_now(),
            )
        )
        await db.commit()

        service = RedemptionService(db)
        await service.redeem(user=user, tenant=tenant, code=code)

        with pytest.raises(BadRequestError, match="已兑换过"):
            await service.redeem(user=user, tenant=tenant, code=code)

    @pytest.mark.asyncio
    async def test_redeem_exhausted(self, db) -> None:
        from app.core.response import BadRequestError

        tenant = await make_tenant(db, slug="rd3")
        u1 = await make_user(db, tenant, username="rd3a")
        u2 = await make_user(db, tenant, username="rd3b")

        code = generate_redeem_code()
        db.add(
            RedemptionCode(
                tenant_id=tenant.id,
                code=code,
                credits=100,
                batch_id="B3",
                max_uses=1,
                used_count=0,
                created_at=_now(),
            )
        )
        await db.commit()

        service = RedemptionService(db)
        await service.redeem(user=u1, tenant=tenant, code=code)

        with pytest.raises(BadRequestError, match="已被领完"):
            await service.redeem(user=u2, tenant=tenant, code=code)

    @pytest.mark.asyncio
    async def test_redeem_expired(self, db) -> None:
        from app.core.response import BadRequestError

        tenant = await make_tenant(db, slug="rd4")
        user = await make_user(db, tenant, username="rd4u")

        code = generate_redeem_code()
        db.add(
            RedemptionCode(
                tenant_id=tenant.id,
                code=code,
                credits=100,
                batch_id="B4",
                max_uses=1,
                used_count=0,
                expires_at=_now() - timedelta(days=1),
                created_at=_now(),
            )
        )
        await db.commit()

        with pytest.raises(BadRequestError, match="已过期"):
            await RedemptionService(db).redeem(user=user, tenant=tenant, code=code)

    @pytest.mark.asyncio
    async def test_redeem_unknown_code(self, db) -> None:
        from app.core.response import NotFoundError

        tenant = await make_tenant(db, slug="rd5")
        user = await make_user(db, tenant, username="rd5u")

        with pytest.raises(NotFoundError):
            await RedemptionService(db).redeem(
                user=user, tenant=tenant, code="ZZZZZZZZZZZZZZZZ"
            )


class TestBatchGrantApi:
    """管理端批量发放。"""

    @pytest.mark.asyncio
    async def test_batch_grant_by_ids(self, client, db) -> None:
        from tests.test_admin_cside import _platform_headers

        headers = await _platform_headers(client, db)
        tenant = await make_tenant(db, slug="batch1")
        u1 = await make_user(db, tenant, username="batch_a")
        u2 = await make_user(db, tenant, username="batch_b")

        resp = await client.post(
            "/api/admin/cside/users/batch-credits",
            json={"user_ids": [u1.id, u2.id], "amount": 250, "remark": "月度发放"},
            headers=headers,
        )
        assert resp.status_code == 200, resp.text
        data = resp.json()["data"]
        assert data["granted"] == 2
        assert data["failed"] == []

        quota = QuotaService(db)
        assert await quota.get_balance(u1.id) == 250
        assert await quota.get_balance(u2.id) == 250

    @pytest.mark.asyncio
    async def test_batch_grant_rejects_non_positive(self, client, db) -> None:
        from tests.test_admin_cside import _platform_headers

        headers = await _platform_headers(client, db)
        tenant = await make_tenant(db, slug="batch2")
        user = await make_user(db, tenant, username="batch_c")

        resp = await client.post(
            "/api/admin/cside/users/batch-credits",
            json={"user_ids": [user.id], "amount": 0},
            headers=headers,
        )
        assert resp.status_code == 400

    @pytest.mark.asyncio
    async def test_list_users_returns_balance(self, client, db) -> None:
        from tests.test_admin_cside import _platform_headers

        headers = await _platform_headers(client, db)
        tenant = await make_tenant(db, slug="batch3")
        user = await make_user(db, tenant, username="batch_d")
        await QuotaService(db).grant(tenant, user_id=user.id, amount=777)
        await db.commit()

        resp = await client.get(
            f"/api/admin/cside/users?keyword={user.username}", headers=headers
        )
        assert resp.status_code == 200, resp.text
        items = resp.json()["data"]["items"]
        assert len(items) == 1
        assert items[0]["balance"] == 777
