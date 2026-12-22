"""Key 池测试：选择策略、熔断冷却、状态上报。"""

from __future__ import annotations

import time

import pytest

from app.services.keypool import (
    COOLDOWN_STEPS,
    FAIL_THRESHOLD,
    KeyPool,
)


@pytest.fixture
def pool() -> KeyPool:
    return KeyPool()


def test_acquire_returns_none_for_empty_pool(pool: KeyPool) -> None:
    assert pool.acquire(1, []) is None


def test_round_robin_cycles_through_keys(pool: KeyPool) -> None:
    specs = [(1, 100), (2, 100), (3, 100)]
    picked = [pool.acquire(1, specs, "round_robin") for _ in range(6)]

    # 每 3 次应覆盖全部 Key
    assert set(picked[:3]) == {1, 2, 3}
    assert set(picked[3:]) == {1, 2, 3}


def test_least_used_picks_fewest_calls(pool: KeyPool) -> None:
    specs = [(1, 100), (2, 100)]
    first = pool.acquire(1, specs, "least_used")
    second = pool.acquire(1, specs, "least_used")

    # 两次应选不同 Key（因为第一次选中的调用数 +1）
    assert first != second


def test_weighted_picks_available_key(pool: KeyPool) -> None:
    specs = [(1, 100), (2, 100)]
    for _ in range(10):
        picked = pool.acquire(1, specs, "weighted")
        assert picked in (1, 2)


def test_report_failure_triggers_cooldown(pool: KeyPool) -> None:
    specs = [(1, 100)]

    # 连续失败到阈值
    for _ in range(FAIL_THRESHOLD):
        pool.report_failure(1, 1, client_error=True)

    # 已进入冷却，无法获取
    assert pool.acquire(1, specs) is None

    state = pool.get_state(1)[1]
    assert state["available"] is False
    assert state["cooldown_remaining"] > 0


def test_cooldown_escalates_with_failures(pool: KeyPool) -> None:
    specs = [(1, 100)]

    # 第一轮熔断 → 60s
    for _ in range(FAIL_THRESHOLD):
        pool.report_failure(1, 1, client_error=True)
    first_cooldown = pool.get_state(1)[1]["cooldown_remaining"]
    assert COOLDOWN_STEPS[0] - 2 <= first_cooldown <= COOLDOWN_STEPS[0]

    # 第二轮熔断 → 120s
    for _ in range(FAIL_THRESHOLD):
        pool.report_failure(1, 1, client_error=True)
    second_cooldown = pool.get_state(1)[1]["cooldown_remaining"]
    assert second_cooldown > first_cooldown


def test_server_error_does_not_trigger_cooldown(pool: KeyPool) -> None:
    """5xx / 超时不熔断（client_error=False）。"""
    specs = [(1, 100)]

    for _ in range(FAIL_THRESHOLD * 2):
        pool.report_failure(1, 1, client_error=False)

    # 仍然可用
    assert pool.acquire(1, specs) == 1
    assert pool.get_state(1)[1]["fail_count"] == 0


def test_success_resets_failure_count(pool: KeyPool) -> None:
    specs = [(1, 100)]

    pool.report_failure(1, 1, client_error=True)
    pool.report_failure(1, 1, client_error=True)
    pool.report_success(1, 1)

    assert pool.get_state(1)[1]["fail_count"] == 0
    assert pool.acquire(1, specs) == 1


def test_cooldown_expires(pool: KeyPool) -> None:
    """冷却到期后恢复可用。"""
    specs = [(1, 100)]
    for _ in range(FAIL_THRESHOLD):
        pool.report_failure(1, 1, client_error=True)

    assert pool.acquire(1, specs) is None

    # 手动把冷却时间调到过去，模拟到期
    state = pool._pools[1].keys[1]
    state.cooldown_until = time.monotonic() - 1

    assert pool.acquire(1, specs) == 1


def test_all_keys_in_cooldown_returns_none(pool: KeyPool) -> None:
    specs = [(1, 100), (2, 100)]
    for kid in (1, 2):
        for _ in range(FAIL_THRESHOLD):
            pool.report_failure(1, kid, client_error=True)

    assert pool.acquire(1, specs) is None


def test_pool_syncs_added_and_removed_keys(pool: KeyPool) -> None:
    pool.acquire(1, [(1, 100)])
    assert set(pool.get_state(1).keys()) == {1}

    # 新增 Key
    pool.acquire(1, [(1, 100), (2, 100)])
    assert set(pool.get_state(1).keys()) == {1, 2}

    # 移除 Key
    pool.acquire(1, [(2, 100)])
    assert set(pool.get_state(1).keys()) == {2}
