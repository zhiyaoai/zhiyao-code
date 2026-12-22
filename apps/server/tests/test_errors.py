"""全局异常兜底测试。

回归重点：未捕获异常返回的 500 必须
1. 是统一 JSON 结构
2. 带 CORS 响应头

第 2 点是本中间件存在的唯一理由：若缺少跨域头，浏览器会把服务端崩溃
误判成跨域/网络故障，前端只能提示「无法连接后端」。
"""

from __future__ import annotations

import pytest
from httpx import ASGITransport, AsyncClient

from app.main import create_app


@pytest.mark.asyncio
async def test_unhandled_exception_returns_json_with_cors_header() -> None:
    app = create_app()

    @app.get("/__boom")
    async def _boom() -> None:
        raise RuntimeError("模拟未捕获异常")

    transport = ASGITransport(app=app, raise_app_exceptions=False)
    async with AsyncClient(transport=transport, base_url="http://test") as ac:
        resp = await ac.get("/__boom", headers={"Origin": "http://localhost:5173"})

    assert resp.status_code == 500
    assert resp.json() == {"code": 500, "message": "服务器内部错误", "data": None}
    assert resp.headers.get("access-control-allow-origin") == "http://localhost:5173"


@pytest.mark.asyncio
async def test_business_error_still_works(client) -> None:
    """业务异常走 AppError 处理器，不受兜底中间件影响。"""
    resp = await client.get("/api/client/account/overview")
    assert resp.status_code == 401
    assert resp.json()["code"] == 401
