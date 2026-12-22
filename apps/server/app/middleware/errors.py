"""全局未捕获异常兜底（纯 ASGI）。

为什么需要它：Starlette 把 `@app.exception_handler(Exception)` 挂在
`ServerErrorMiddleware` 上，而该中间件位于**所有用户中间件的最外层**。
异常从路由冒泡到它时，内层的 `CORSMiddleware` 已经退出，因此返回的 500
响应不带 `Access-Control-Allow-Origin`。浏览器遇到这种响应会直接判为跨域
失败，`fetch` 抛 `TypeError`，前端只能显示「无法连接后端」——把服务端崩溃
伪装成了网络问题，严重误导排查。

本中间件注册在 CORS **内层**，捕获异常后自己返回统一 JSON，
使响应能正常经过 CORS 补头。堆栈只进日志，不外泄。

纯 ASGI 实现而非 BaseHTTPMiddleware：后者会缓冲响应，
破坏 /chat/stream 的流式输出。
"""

from __future__ import annotations

import json
import logging

from starlette.types import ASGIApp, Message, Receive, Scope, Send

logger = logging.getLogger(__name__)


class UnhandledExceptionMiddleware:
    """把未捕获异常转成统一 500 JSON。"""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        response_started = False

        async def _send(message: Message) -> None:
            nonlocal response_started
            if message["type"] == "http.response.start":
                response_started = True
            await send(message)

        try:
            await self.app(scope, receive, _send)
        except Exception as exc:  # noqa: BLE001  兜底必须捕获全部
            logger.exception("未处理异常: %s %s", scope.get("method"), scope.get("path"))
            if response_started:
                # 响应已开始（如流式输出中途出错），无法再改状态码，
                # 只能中断连接，由客户端感知异常。
                raise exc
            await self._send_500(send)

    @staticmethod
    async def _send_500(send: Send) -> None:
        body = json.dumps(
            {"code": 500, "message": "服务器内部错误", "data": None},
            ensure_ascii=False,
        ).encode("utf-8")

        await send(
            {
                "type": "http.response.start",
                "status": 500,
                "headers": [
                    (b"content-type", b"application/json; charset=utf-8"),
                    (b"content-length", str(len(body)).encode()),
                ],
            }
        )
        await send({"type": "http.response.body", "body": body})
