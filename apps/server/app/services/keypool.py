"""Key 池：多 Key 选择、熔断冷却、状态上报。

沿用旧版已验证策略（docs/02-架构设计.md ADR-003）：
- 选择策略：round_robin / least_used / weighted
- 熔断：4xx 连续 3 次 → 冷却 60s → 120s → 300s 递进
- 5xx 与超时不熔断（视为上游临时故障，换 Key 重试即可）

当前状态存进程内存；P2 接入 Redis 后支持多实例。
"""

from __future__ import annotations

import itertools
import threading
import time
from dataclasses import dataclass, field

# 熔断参数
FAIL_THRESHOLD = 3
COOLDOWN_STEPS = (60, 120, 300)  # 秒，按失败轮次递进


@dataclass
class KeyState:
    """单个 Key 的运行时状态。"""

    key_id: int
    weight: int = 100
    fail_count: int = 0
    cooldown_until: float = 0.0  # monotonic 时间戳
    total_calls: int = 0
    success_calls: int = 0
    last_used_at: float = 0.0

    @property
    def is_available(self) -> bool:
        return time.monotonic() >= self.cooldown_until


@dataclass
class PoolState:
    """一个模型配置的 Key 池状态。"""

    model_config_id: int
    keys: dict[int, KeyState] = field(default_factory=dict)
    cursor: itertools.count = field(default_factory=lambda: itertools.count())
    lock: threading.Lock = field(default_factory=threading.Lock)


class KeyPool:
    """多 Key 池管理器。"""

    def __init__(self) -> None:
        self._pools: dict[int, PoolState] = {}
        self._lock = threading.Lock()

    def _get_pool(self, model_config_id: int, key_specs: list[tuple[int, int]]) -> PoolState:
        """获取或初始化池状态。

        key_specs: [(key_id, weight), ...]
        """
        with self._lock:
            pool = self._pools.get(model_config_id)
            if pool is None:
                pool = PoolState(model_config_id=model_config_id)
                self._pools[model_config_id] = pool

            # 同步 Key 列表（新增的加入，删除的移除）
            incoming = {kid: w for kid, w in key_specs}
            for kid, weight in incoming.items():
                if kid not in pool.keys:
                    pool.keys[kid] = KeyState(key_id=kid, weight=weight)
                else:
                    pool.keys[kid].weight = weight
            for kid in list(pool.keys):
                if kid not in incoming:
                    del pool.keys[kid]

            return pool

    def acquire(
        self,
        model_config_id: int,
        key_specs: list[tuple[int, int]],
        strategy: str = "round_robin",
    ) -> int | None:
        """选取一个可用 Key，返回 key_id。全部不可用时返回 None。"""
        if not key_specs:
            return None

        pool = self._get_pool(model_config_id, key_specs)

        with pool.lock:
            available = [s for s in pool.keys.values() if s.is_available]
            if not available:
                return None

            if strategy == "least_used":
                chosen = min(available, key=lambda s: s.total_calls)
            elif strategy == "weighted":
                chosen = self._weighted_pick(available)
            else:  # round_robin
                chosen = self._round_robin_pick(available, pool)

            chosen.total_calls += 1
            chosen.last_used_at = time.monotonic()
            return chosen.key_id

    @staticmethod
    def _round_robin_pick(available: list[KeyState], pool: PoolState) -> KeyState:
        idx = next(pool.cursor) % len(available)
        return available[idx]

    @staticmethod
    def _weighted_pick(available: list[KeyState]) -> KeyState:
        """加权随机：权重越高越容易被选中。"""
        import random

        total = sum(max(1, s.weight) for s in available)
        pick = random.uniform(0, total)
        cumulative = 0.0
        for state in available:
            cumulative += max(1, state.weight)
            if pick <= cumulative:
                return state
        return available[-1]

    def report_success(self, model_config_id: int, key_id: int) -> None:
        """上报成功：清零失败计数。"""
        pool = self._pools.get(model_config_id)
        if pool is None:
            return
        with pool.lock:
            state = pool.keys.get(key_id)
            if state is None:
                return
            state.fail_count = 0
            state.cooldown_until = 0.0
            state.success_calls += 1

    def report_failure(self, model_config_id: int, key_id: int, *, client_error: bool) -> None:
        """上报失败。

        只有 4xx（Key 本身有问题）才累计熔断；5xx 与超时不熔断。
        若池尚未初始化（如首次调用即失败），自动补建，避免失败被静默忽略。
        """
        if not client_error:
            return

        with self._lock:
            pool = self._pools.get(model_config_id)
            if pool is None:
                pool = PoolState(model_config_id=model_config_id)
                self._pools[model_config_id] = pool

        with pool.lock:
            state = pool.keys.get(key_id)
            if state is None:
                state = KeyState(key_id=key_id)
                pool.keys[key_id] = state

            state.fail_count += 1
            if state.fail_count >= FAIL_THRESHOLD:
                # 按失败轮次取递进冷却时长
                step = min(state.fail_count // FAIL_THRESHOLD - 1, len(COOLDOWN_STEPS) - 1)
                cooldown = COOLDOWN_STEPS[max(0, step)]
                state.cooldown_until = time.monotonic() + cooldown

    def reset(self, model_config_id: int | None = None) -> None:
        """重置池状态（测试与手动解除熔断用）。"""
        with self._lock:
            if model_config_id is None:
                self._pools.clear()
            else:
                self._pools.pop(model_config_id, None)

    def get_state(self, model_config_id: int) -> dict[int, dict]:
        """查询池状态（供管理端 Key 健康看板）。"""
        pool = self._pools.get(model_config_id)
        if pool is None:
            return {}
        with pool.lock:
            return {
                kid: {
                    "available": s.is_available,
                    "fail_count": s.fail_count,
                    "total_calls": s.total_calls,
                    "success_calls": s.success_calls,
                    "cooldown_remaining": max(0.0, s.cooldown_until - time.monotonic()),
                }
                for kid, s in pool.keys.items()
            }


# 全局单例
key_pool = KeyPool()
