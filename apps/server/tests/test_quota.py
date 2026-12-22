"""额度服务测试。

核心口径（B 端 C 化后）：
- 计费方式由**本次调用用的 Key 归属**决定，不是租户类型
- PLATFORM：绝不透支
- BYOK：不扣额度，但仍允许消耗（用量由 UsageLog 记录）
"""

from __future__ import annotations

import pytest

from app.core.response import QuotaExceededError
from app.services.quota import BillingMode, calc_cost
from tests.conftest import make_tenant


class TestCalcCost:
    """计费公式。"""

    def test_basic(self) -> None:
        # 1000 输入 + 500 输出 = 1500 token，倍率 1.0 → ceil(1.5) = 2
        assert calc_cost(1000, 500, 0, 100) == 2

    def test_cached_discount(self) -> None:
        # 1000 输入全部命中缓存：billable = 1000 - 900 = 100
        # (100 + 0) / 1000 * 1.0 = 0.1 → ceil = 1
        assert calc_cost(1000, 0, 1000, 100) == 1

    def test_multiplier(self) -> None:
        # 2000 token，倍率 2.0 → 4
        assert calc_cost(2000, 0, 0, 200) == 4

    def test_zero_tokens(self) -> None:
        assert calc_cost(0, 0, 0, 100) == 0

    def test_rounding_up(self) -> None:
        # 100 token，倍率 1.0 → 0.1 → ceil = 1
        assert calc_cost(100, 0, 0, 100) == 1


@pytest.mark.asyncio
async def test_byok_billing_skips_precheck(db) -> None:
    """BYOK 计费不检查额度（用自有 Key，不消耗平台积分）。"""
    from app.services.quota import QuotaService

    tenant = await make_tenant(db, slug="byok")
    service = QuotaService(db)

    # 余额为 0 也不报错
    await service.precheck(
        tenant, user_id=1, estimated_credits=100, billing=BillingMode.BYOK
    )


@pytest.mark.asyncio
async def test_byok_billing_does_not_deduct(db) -> None:
    """BYOK 计费不扣积分，返回当前余额。"""
    from app.services.quota import QuotaService

    tenant = await make_tenant(db, slug="byok2")
    service = QuotaService(db)

    await service.grant(tenant, user_id=1, amount=5000)
    balance = await service.consume(tenant, user_id=1, amount=1000, billing=BillingMode.BYOK)

    # 余额不变
    assert balance == 5000
    assert await service.get_balance(1) == 5000


@pytest.mark.asyncio
async def test_platform_billing_rejects_insufficient_quota(db) -> None:
    """平台计费（扣积分）余额不足时预检报错。"""
    from app.services.quota import QuotaService

    tenant = await make_tenant(db, slug="cuser")
    service = QuotaService(db)

    with pytest.raises(QuotaExceededError):
        await service.precheck(
            tenant, user_id=1, estimated_credits=1000, billing=BillingMode.PLATFORM
        )


@pytest.mark.asyncio
async def test_platform_billing_deducts(db) -> None:
    """平台计费正常扣减。"""
    from app.services.quota import QuotaService

    tenant = await make_tenant(db, slug="cuser2")
    service = QuotaService(db)

    await service.grant(tenant, user_id=1, amount=10_000)
    balance = await service.consume(tenant, user_id=1, amount=3000, billing=BillingMode.PLATFORM)

    assert balance == 7000


@pytest.mark.asyncio
async def test_platform_billing_no_overdraft(db) -> None:
    """平台计费不允许透支。"""
    from app.services.quota import QuotaService

    tenant = await make_tenant(db, slug="cuser3")
    service = QuotaService(db)

    await service.grant(tenant, user_id=1, amount=100)

    with pytest.raises(QuotaExceededError):
        await service.consume(tenant, user_id=1, amount=500, billing=BillingMode.PLATFORM)

    # 余额未被扣减
    assert await service.get_balance(1) == 100


@pytest.mark.asyncio
async def test_grant_then_consume(db) -> None:
    """发放后可消费，余额正确递减。"""
    from app.services.quota import QuotaService

    tenant = await make_tenant(db, slug="acme")
    service = QuotaService(db)

    await service.grant(tenant, user_id=1, amount=50_000)
    assert await service.get_balance(1) == 50_000

    new_balance = await service.consume(tenant, user_id=1, amount=20_000)
    assert new_balance == 30_000
    assert await service.get_balance(1) == 30_000


@pytest.mark.asyncio
async def test_consume_more_than_balance_raises(db) -> None:
    """余额不足时抛错。"""
    from app.services.quota import QuotaService

    tenant = await make_tenant(db, slug="acme2")
    service = QuotaService(db)

    await service.grant(tenant, user_id=1, amount=1000)

    with pytest.raises(QuotaExceededError):
        await service.consume(tenant, user_id=1, amount=2000)


@pytest.mark.asyncio
async def test_balance_starts_at_zero(db) -> None:
    """新用户余额为 0。"""
    from app.services.quota import QuotaService

    tenant = await make_tenant(db, slug="fresh")
    service = QuotaService(db)
    assert await service.get_balance(1) == 0


@pytest.mark.asyncio
async def test_ledger_is_per_user(db) -> None:
    """账本按用户记账：同租户两个用户互不影响。"""
    from app.services.quota import QuotaService

    tenant = await make_tenant(db, slug="multi")
    service = QuotaService(db)

    await service.grant(tenant, user_id=101, amount=1000)
    await service.grant(tenant, user_id=202, amount=3000)

    assert await service.get_balance(101) == 1000
    assert await service.get_balance(202) == 3000

    # 用户 101 消费不影响用户 202
    await service.consume(tenant, user_id=101, amount=400)
    assert await service.get_balance(101) == 600
    assert await service.get_balance(202) == 3000
