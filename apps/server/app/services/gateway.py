"""模型网关：取 Key → 构建请求 → 流式转发 → 统一事件。

这是 chat/stream 的核心执行器，只负责"转发与翻译"，
不负责鉴权、计费、持久化（那些在端点层）。
"""

from __future__ import annotations

import json
import logging
from collections.abc import AsyncGenerator
from dataclasses import dataclass
from typing import Any

import httpx

from app.core.response import AppError
from app.core.security import decrypt_secret
from app.models.model_config import ApiKey, ModelConfig
from app.services.adapters import AdapterEvent, ThinkingSpec, create_adapter
from app.services.keypool import key_pool
from app.utils.params import InvalidParamPath, coerce_value

logger = logging.getLogger(__name__)

# SSE 心跳间隔（秒）
KEEPALIVE_INTERVAL = 15.0
# 单次请求超时
REQUEST_TIMEOUT = httpx.Timeout(connect=10.0, read=300.0, write=30.0, pool=10.0)


def _build_thinking_spec(model: ModelConfig, value: str | None) -> ThinkingSpec | None:
    """按模型配置与本次选值构造思考强度写入指令。

    三个前置条件缺一不可：配置了参数路径、配置了可选值、本次选了值。
    任一缺失都返回 None，由适配器退回旧的布尔开关行为——
    这样「没配思考强度」的存量模型行为完全不变。

    参数路径在写入前还会再校验一次（写入器内部 validate_param_path）：
    即使库里被塞进了脏数据，也不会写坏请求结构。
    """
    param = (model.thinking_param or "").strip()
    if not param:
        return None
    allowed = model.thinking_values or []
    chosen = (value or "").strip()
    if not chosen:
        return None
    if chosen not in allowed:
        logger.warning(
            "思考强度取值不在允许列表内，已忽略：model=%s value=%s allowed=%s",
            model.id,
            chosen,
            allowed,
        )
        return None
    try:
        return ThinkingSpec(param=param, value=coerce_value(chosen))
    except InvalidParamPath:
        logger.warning("模型 %s 的思考强度参数路径非法，已忽略：%s", model.id, param)
        return None


class GatewayError(AppError):
    """网关错误。"""

    code = 502


class NoKeyAvailableError(GatewayError):
    code = 503
    error_code = "KEY_EXHAUSTED"


@dataclass
class GatewayResult:
    """一次流式调用的最终统计。"""

    text: str
    tool_calls: list[dict[str, Any]]
    usage: dict[str, int]
    finish_reason: str | None


async def stream_gateway(
    *,
    model: ModelConfig,
    api_keys: list[ApiKey],
    messages: list[dict[str, Any]],
    tools: list[dict[str, Any]] | None,
    temperature: float,
    max_tokens: int,
    enable_thinking: bool,
    thinking_value: str | None = None,
    strategy: str = "round_robin",
) -> AsyncGenerator[AdapterEvent, None]:
    """执行流式转发。

    产出统一事件（text / thinking / tool_call / usage / done / error）。
    调用方负责把这些事件转成 SSE 帧。
    """
    if not api_keys:
        raise NoKeyAvailableError("该模型未配置可用的 API Key")

    key_specs = [(k.id, k.weight) for k in api_keys]
    key_id = key_pool.acquire(model.id, key_specs, strategy)
    if key_id is None:
        raise NoKeyAvailableError("所有 API Key 均在熔断冷却中")

    key_obj = next((k for k in api_keys if k.id == key_id), None)
    if key_obj is None:
        raise NoKeyAvailableError("API Key 不存在")

    try:
        api_key = decrypt_secret(key_obj.key_cipher)
    except ValueError as exc:
        key_pool.report_failure(model.id, key_id, client_error=True)
        raise GatewayError(f"API Key 解密失败: {exc}") from exc

    adapter = create_adapter(model.protocol)

    # 思考强度：模型配置了参数路径 + 本次选中的值时才生效。
    # 值由前端从「可选值列表」里选，未选则退回布尔开关的默认行为。
    thinking = _build_thinking_spec(model, thinking_value)

    request = adapter.build_request(
        base_url=model.base_url,
        api_key=api_key,
        model_name=model.model_name,
        messages=messages,
        tools=tools,
        temperature=temperature,
        max_tokens=max_tokens,
        enable_thinking=enable_thinking,
        thinking=thinking,
    )

    client_error = False

    try:
        async with httpx.AsyncClient(timeout=REQUEST_TIMEOUT) as client:
            async with client.stream(
                "POST", request.url, headers=request.headers, json=request.body
            ) as response:
                if response.status_code >= 400:
                    body = (await response.aread()).decode("utf-8", errors="replace")
                    # 4xx 视为 Key 问题（可熔断），5xx 视为上游临时故障
                    client_error = 400 <= response.status_code < 500
                    key_pool.report_failure(model.id, key_id, client_error=client_error)
                    raise GatewayError(
                        f"上游返回 {response.status_code}: {body[:300]}"
                    )

                key_pool.report_success(model.id, key_id)

                async for line in response.aiter_lines():
                    if not line:
                        continue
                    for event in adapter.parse_line(line):
                        yield event

                for event in adapter.finalize():
                    yield event

    except httpx.ConnectError as exc:
        # 地址不可达（DNS 解析失败 / 端口不通）是最常见的配置错误。
        # 直接把地址回给用户，比裸的 "getaddrinfo failed" 可操作得多。
        key_pool.report_failure(model.id, key_id, client_error=False)
        raise GatewayError(
            f"无法连接模型服务 {model.base_url}（{exc}）。"
            "请检查「模型与 Key」中的 API 地址：主机名是否拼写正确、端口是否可访问。"
        ) from exc
    except httpx.TimeoutException as exc:
        # 超时不熔断（可能是任务本身耗时长）
        key_pool.report_failure(model.id, key_id, client_error=False)
        raise GatewayError("上游请求超时") from exc
    except httpx.HTTPError as exc:
        key_pool.report_failure(model.id, key_id, client_error=False)
        raise GatewayError(f"上游连接失败: {exc}") from exc


async def collect_gateway(
    **kwargs: Any,
) -> GatewayResult:
    """非流式场景：把流收集为完整结果（用于内部调用与测试）。"""
    text_parts: list[str] = []
    tool_calls: list[dict[str, Any]] = []
    usage = {"input": 0, "output": 0, "cached": 0}
    finish: str | None = None

    async for event in stream_gateway(**kwargs):
        if event.type == "text":
            text_parts.append(event.delta)
        elif event.type == "tool_call" and event.tool_call:
            tool_calls.append(event.tool_call)
        elif event.type == "usage" and event.usage:
            usage = event.usage
        elif event.type == "done":
            finish = event.finish_reason
        elif event.type == "error":
            raise GatewayError(event.error or "上游返回错误")

    return GatewayResult(
        text="".join(text_parts),
        tool_calls=tool_calls,
        usage=usage,
        finish_reason=finish,
    )


def sse_frame(event: AdapterEvent, *, conversation_id: int | None = None,
              message_id: int | None = None) -> str:
    """把统一事件编码为 SSE 帧（符合 docs/05-API规范.md §3.1）。"""
    if event.type == "text":
        data = {"delta": event.delta}
    elif event.type == "thinking":
        data = {"delta": event.thinking}
    elif event.type == "tool_call":
        data = {"tool_call": event.tool_call}
    elif event.type == "usage":
        data = {"usage": event.usage}
    elif event.type == "done":
        data = {"finish_reason": event.finish_reason or "stop"}
    elif event.type == "error":
        data = {"error": event.error}
    elif event.type == "start":
        data = {"conversation_id": conversation_id, "message_id": message_id}
    else:
        data = {}

    return f"event: {event.type}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n"


def keepalive_frame() -> str:
    """SSE 心跳帧（注释行）。"""
    return ": keepalive\n\n"
