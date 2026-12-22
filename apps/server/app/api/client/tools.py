"""客户端工具端点。

这里只放**必须经过服务端**的工具。判断标准：该工具依赖服务端独有资产
（Key / IP 池 / 风控 / 计费）。文件读写、命令执行、代码索引都在客户端
本地完成，不经过服务端。

当前只有 web_search：
- 搜索出口统一在服务端，避免每个客户端直连被搜索引擎限流
- 走 DuckDuckGo HTML 端点，无需配置 API Key，私有化部署也能用
- 失败时返回空结果 + error 字段而不是抛 5xx：搜索失败不应该打断整个
  Agent 任务，模型可以据此改走 web_fetch 或直接告知用户
"""

from __future__ import annotations

import html as html_lib
import logging
import re
from urllib.parse import parse_qs, unquote, urlparse

import httpx
from fastapi import APIRouter
from pydantic import BaseModel, Field

from app.api.deps import CurrentContext
from app.core.response import BadRequestError, ok

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/tools", tags=["tools"])

_SEARCH_URL = "https://html.duckduckgo.com/html/"
_SEARCH_TIMEOUT = 20.0
_SEARCH_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
)

# 任意锚点标签（属性串 + 内部文本）
_ANCHOR = re.compile(r"<a\b([^>]*)>(.*?)</a>", re.S)
_HREF_ATTR = re.compile(r'href="([^"]+)"', re.I)
_RESULT_CLASS = re.compile(r'class="[^"]*\bresult__a\b')
_SNIPPET = re.compile(r'class="[^"]*\bresult__snippet\b[^"]*"[^>]*>(.*?)</a>', re.S)


class WebSearchRequest(BaseModel):
    """联网搜索请求。"""

    query: str = Field(..., min_length=1, max_length=500, description="搜索关键词")
    max_results: int = Field(8, ge=1, le=20, description="最大返回结果数")


def _strip_tags(text: str) -> str:
    """去标签 + 反转义实体。"""
    return html_lib.unescape(re.sub(r"<[^>]+>", "", text)).strip()


def _decode_result_url(raw: str) -> str:
    """还原 DuckDuckGo 的跳转链接。

    DDG 的 href 形如 `//duckduckgo.com/l/?uddg=<urlencoded>&rut=...`，
    必须取出 uddg 并解码，否则模型拿到的是无法直接访问的跳转地址。
    """
    if "uddg=" not in raw:
        return raw if not raw.startswith("//") else f"https:{raw}"

    values = parse_qs(urlparse(raw).query).get("uddg")
    if not values:
        return raw
    decoded = unquote(values[0])
    return decoded if not decoded.startswith("//") else f"https:{decoded}"


def parse_results(html: str, max_results: int) -> list[dict[str, str]]:
    """从结果页提取标题、URL、摘要。

    按结果锚点逐个扫描，而不是三段独立 findall：后者在某个结果缺摘要时
    会整体错位（第 N 个标题配上第 N-1 条摘要），实测确实出现过。
    """
    anchors = [m for m in _ANCHOR.finditer(html) if _RESULT_CLASS.search(m.group(1))]

    results: list[dict[str, str]] = []
    for index, match in enumerate(anchors):
        href = _HREF_ATTR.search(match.group(1))
        if href is None:
            continue

        # 摘要位于本结果锚点之后、下一个结果锚点之前
        end = anchors[index + 1].start() if index + 1 < len(anchors) else len(html)
        snippet_match = _SNIPPET.search(html[match.end() : end])

        results.append(
            {
                "title": _strip_tags(match.group(2)),
                "url": _decode_result_url(href.group(1)),
                "snippet": _strip_tags(snippet_match.group(1)) if snippet_match else "",
            }
        )
        if len(results) >= max_results:
            break

    return results


@router.post("/web_search", summary="联网搜索")
async def web_search(payload: WebSearchRequest, ctx: CurrentContext) -> dict:
    """联网搜索（DuckDuckGo HTML 端点，无需 API Key）。"""
    query = payload.query.strip()
    if not query:
        raise BadRequestError("搜索关键词不能为空")

    try:
        async with httpx.AsyncClient(timeout=_SEARCH_TIMEOUT, follow_redirects=True) as client:
            response = await client.post(
                _SEARCH_URL,
                data={"q": query, "b": ""},
                headers={
                    "User-Agent": _SEARCH_UA,
                    "Accept": "text/html,application/xhtml+xml",
                    "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
                },
            )
    except httpx.HTTPError as exc:
        logger.warning("[web_search] 请求失败 user=%s query=%s: %s", ctx.user_id, query, exc)
        return ok(
            {
                "query": query,
                "results": [],
                "result_count": 0,
                "error": "搜索引擎不可达，请检查服务器网络",
            }
        )

    if response.status_code != 200:
        logger.warning(
            "[web_search] 上游返回 %s user=%s query=%s",
            response.status_code,
            ctx.user_id,
            query,
        )
        return ok(
            {
                "query": query,
                "results": [],
                "result_count": 0,
                "error": f"搜索引擎返回状态码 {response.status_code}",
            }
        )

    results = parse_results(response.text, payload.max_results)
    logger.info("[web_search] user=%s query=%s results=%d", ctx.user_id, query, len(results))

    return ok({"query": query, "results": results, "result_count": len(results)})
