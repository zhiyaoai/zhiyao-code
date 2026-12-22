"""纯 ASGI 限流中间件。

用纯 ASGI 而非 BaseHTTPMiddleware，避免缓冲流式响应。
计数存在进程内存（P1 阶段）；P2 接入 Redis 后支持多实例。

对应 docs/05-API规范.md §8。
"""

from __future__ import annotations

import time
from collections import defaultdict, deque

from starlette.types import ASGIApp, Message, Receive, Scope, Send

# 规则：(路径后缀, 窗口秒数, 最大次数)
RATE_RULES: list[tuple[str, int, int]] = [
    ("/auth/login", 60, 5),
    ("/auth/register", 60, 5),
    # 设备码：短码只有 8 位，必须限制猜测频率
    ("/auth/device/lookup", 60, 10),
    ("/auth/device/authorize", 60, 10),
    ("/auth/device/code", 60, 10),
    ("/chat/stream", 1, 2),
    ("", 60, 120),  # 默认
]


class RateLimitMiddleware:
    """按客户端 IP 的滑动窗口限流。"""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app
        # key -> 时间戳队列
        self._buckets: dict[str, deque[float]] = defaultdict(deque)

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        path: str = scope["path"]
        client_ip = self._client_ip(scope)

        rule = self._match_rule(path)
        suffix, window, limit = rule
        bucket_key = f"{client_ip}:{suffix or 'default'}"

        if not self._allow(bucket_key, window, limit):
            await self._send_429(send, window)
            return

        await self.app(scope, receive, send)

    # ---------- 内部 ----------

    @staticmethod
    def _client_ip(scope: Scope) -> str:
        headers = dict(scope.get("headers") or [])
        forwarded = headers.get(b"x-forwarded-for")
        if forwarded:
            return forwarded.decode("latin-1").split(",")[0].strip()
        client = scope.get("client")
        return client[0] if client else "unknown"

    @staticmethod
    def _match_rule(path: str) -> tuple[str, int, int]:
        for suffix, window, limit in RATE_RULES:
            if suffix and path.endswith(suffix):
                return suffix, window, limit
        return RATE_RULES[-1]

    def _allow(self, key: str, window: int, limit: int) -> bool:
        now = time.monotonic()
        bucket = self._buckets[key]

        # 清理过期记录
        cutoff = now - window
        while bucket and bucket[0] < cutoff:
            bucket.popleft()

        if len(bucket) >= limit:
            return False

        bucket.append(now)
        return True

    @staticmethod
    async def _send_429(send: Send, retry_after: int) -> None:
        import json

        body = json.dumps(
            {
                "code": 429,
                "message": "请求过于频繁，请稍后再试",
                "data": {"retry_after": retry_after},
            },
            ensure_ascii=False,
        ).encode("utf-8")

        await send(
            {
                "type": "http.response.start",
                "status": 429,
                "headers": [
                    (b"content-type", b"application/json; charset=utf-8"),
                    (b"content-length", str(len(body)).encode()),
                    (b"retry-after", str(retry_after).encode()),
                ],
            }
        )
        await send({"type": "http.response.body", "body": body})
