"""客户端工具端点测试。

覆盖：
- web_search：结果解析正确性（标题 / URL / 摘要不错位）
- 鉴权：未登录拒绝
- 上游失败时返回空结果 + error，而不是 5xx（搜索失败不该打断 Agent 任务）
"""

from __future__ import annotations

from unittest.mock import patch

import pytest

from tests.conftest import make_tenant, make_user

# 两个结果，第一条带摘要、第二条缺摘要。
# 缺摘要是最容易触发错位的场景：按三个独立 findall 解析时，
# 第二条会拿到第一条的摘要。
SAMPLE_HTML = """
<div class="result">
  <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa&amp;rut=x">示例 A</a>
  <a class="result__snippet" href="#">A 的摘要</a>
</div>
<div class="result">
  <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fb">示例 B</a>
</div>
<div class="result">
  <a rel="nofollow" class="result__a" href="https://example.com/c">示例 C</a>
  <a class="result__snippet" href="#">C 的摘要</a>
</div>
"""


async def _login(client, db) -> dict[str, str]:
    tenant = await make_tenant(db, slug="acme")
    await make_user(db, tenant, username="alice", password="password123")
    resp = await client.post(
        "/api/client/auth/login",
        json={"username": "alice", "password": "password123", "tenant_slug": "acme"},
    )
    assert resp.status_code == 200, resp.text
    return {"Authorization": f"Bearer {resp.json()['data']['access_token']}"}


class _FakeResponse:
    def __init__(self, status_code: int, text: str) -> None:
        self.status_code = status_code
        self.text = text


class _FakeClient:
    """httpx.AsyncClient 的最小替身。"""

    def __init__(self, response: _FakeResponse | Exception) -> None:
        self._response = response

    async def __aenter__(self) -> _FakeClient:
        return self

    async def __aexit__(self, *_args) -> None:
        return None

    async def post(self, *_args, **_kwargs) -> _FakeResponse:
        if isinstance(self._response, Exception):
            raise self._response
        return self._response


def test_parse_results_aligns_snippets() -> None:
    """摘要必须跟各自的结果对齐，缺摘要时不能借用上一条。"""
    from app.api.client.tools import parse_results

    results = parse_results(SAMPLE_HTML, 8)

    assert [r["title"] for r in results] == ["示例 A", "示例 B", "示例 C"]
    assert results[0]["snippet"] == "A 的摘要"
    assert results[1]["snippet"] == ""
    assert results[2]["snippet"] == "C 的摘要"


def test_parse_results_decodes_redirect_url() -> None:
    """DuckDuckGo 的跳转链接必须还原成真实地址。"""
    from app.api.client.tools import parse_results

    results = parse_results(SAMPLE_HTML, 8)

    assert results[0]["url"] == "https://example.com/a"
    assert results[1]["url"] == "https://example.com/b"
    assert results[2]["url"] == "https://example.com/c"


def test_parse_results_respects_limit() -> None:
    from app.api.client.tools import parse_results

    assert len(parse_results(SAMPLE_HTML, 2)) == 2


@pytest.mark.asyncio
async def test_web_search_requires_auth(client) -> None:
    resp = await client.post("/api/client/tools/web_search", json={"query": "python"})
    assert resp.status_code == 401


@pytest.mark.asyncio
async def test_web_search_rejects_empty_query(client, db) -> None:
    headers = await _login(client, db)
    resp = await client.post(
        "/api/client/tools/web_search",
        headers=headers,
        json={"query": ""},
    )
    # pydantic 校验 min_length=1
    assert resp.status_code == 422


@pytest.mark.asyncio
async def test_web_search_success(client, db) -> None:
    headers = await _login(client, db)

    with patch(
        "app.api.client.tools.httpx.AsyncClient",
        return_value=_FakeClient(_FakeResponse(200, SAMPLE_HTML)),
    ):
        resp = await client.post(
            "/api/client/tools/web_search",
            headers=headers,
            json={"query": "示例", "max_results": 2},
        )

    assert resp.status_code == 200
    data = resp.json()["data"]
    assert data["result_count"] == 2
    assert data["results"][0]["title"] == "示例 A"
    assert "error" not in data


@pytest.mark.asyncio
async def test_web_search_returns_error_field_on_upstream_failure(client, db) -> None:
    """上游异常时返回 200 + error 字段，而不是 5xx。

    搜索失败不应该让整个 Agent 任务失败——模型可以改走 web_fetch
    或直接告诉用户搜不到。
    """
    headers = await _login(client, db)

    with patch(
        "app.api.client.tools.httpx.AsyncClient",
        return_value=_FakeClient(_FakeResponse(503, "")),
    ):
        resp = await client.post(
            "/api/client/tools/web_search",
            headers=headers,
            json={"query": "示例"},
        )

    assert resp.status_code == 200
    data = resp.json()["data"]
    assert data["results"] == []
    assert data["result_count"] == 0
    assert "503" in data["error"]
