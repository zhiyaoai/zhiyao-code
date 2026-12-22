"""协议适配器：把不同厂商的流式响应统一成内部事件。

支持三种协议：
- openai：/chat/completions（兼容 DeepSeek / Qwen / Moonshot 等）
- anthropic：/v1/messages（含 Prompt Caching）
- google：generateContent 流式

设计原则：适配器只做"翻译"，不发请求、不管重试。
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from typing import Any

from app.utils.params import set_body_param

# 内部统一事件
EventType = str  # start | text | thinking | tool_call | usage | done | error


def _images_of(msg: dict[str, Any]) -> list[dict[str, str]]:
    """取出消息上的图片附件（客户端用 images 字段，与 content 并列）。"""
    images = msg.get("images")
    if not isinstance(images, list):
        return []
    return [
        img
        for img in images
        if isinstance(img, dict) and img.get("mimeType") and img.get("data")
    ]


def to_openai_content(msg: dict[str, Any]) -> str | list[dict[str, Any]]:
    """把消息内容转成 OpenAI 的 content 形态。

    纯文本保持字符串（兼容性最好，多数网关对字符串更快）；有图片时转成
    分段数组。注意 tool / assistant 消息不带图，直接返回原文，避免把
    协议字段搅乱。
    """
    images = _images_of(msg) if msg.get("role") == "user" else []
    if not images:
        return msg.get("content") or ""

    parts: list[dict[str, Any]] = []
    text = msg.get("content")
    if text:
        parts.append({"type": "text", "text": str(text)})
    for img in images:
        parts.append(
            {
                "type": "image_url",
                "image_url": {"url": f"data:{img['mimeType']};base64,{img['data']}"},
            }
        )
    return parts


@dataclass
class AdapterEvent:
    """统一后的流事件。"""

    type: EventType
    delta: str = ""
    thinking: str = ""
    tool_call: dict[str, Any] | None = None
    usage: dict[str, int] | None = None
    finish_reason: str | None = None
    error: str | None = None


@dataclass
class RequestBuild:
    """构建出的上游请求。"""

    url: str
    headers: dict[str, str]
    body: dict[str, Any]


@dataclass
class ThinkingSpec:
    """思考强度配置（来自模型配置，可为空）。

    参数路径与取值都由后台按模型填写：各家字段形态完全不同，
    代码里无法穷举。写入前经 utils/params 白名单校验，
    只允许写 body，且拒绝原型污染保留字。
    """

    param: str
    value: Any


class BaseAdapter:
    """协议适配器基类。"""

    protocol: str = ""

    def build_request(
        self,
        *,
        base_url: str,
        api_key: str,
        model_name: str,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]] | None,
        temperature: float,
        max_tokens: int,
        enable_thinking: bool,
        thinking: ThinkingSpec | None = None,
    ) -> RequestBuild:
        raise NotImplementedError

    def parse_line(self, line: str) -> list[AdapterEvent]:
        """解析一行 SSE 数据，返回零到多个事件。"""
        raise NotImplementedError

    def finalize(self) -> list[AdapterEvent]:
        """流结束时的收尾事件（如补发 usage）。"""
        return []


# ==================== OpenAI 兼容 ====================


class OpenAIAdapter(BaseAdapter):
    """OpenAI 兼容协议。

    覆盖 OpenAI / DeepSeek / Qwen / Moonshot / 各类中转站。
    """

    protocol = "openai"

    def build_request(
        self,
        *,
        base_url: str,
        api_key: str,
        model_name: str,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]] | None,
        temperature: float,
        max_tokens: int,
        enable_thinking: bool,
        thinking: ThinkingSpec | None = None,
    ) -> RequestBuild:
        body: dict[str, Any] = {
            "model": model_name,
            # 图片必须以分段数组形式发送，统一在转换函数里处理。
            # images 是内部字段，不能透传给上游（严格校验的网关会 400）。
            "messages": [
                {k: v for k, v in m.items() if k != "images"} | {"content": to_openai_content(m)}
                for m in messages
            ],
            "temperature": temperature,
            "max_tokens": max_tokens,
            "stream": True,
            "stream_options": {"include_usage": True},
        }
        if tools:
            body["tools"] = tools
            body["tool_choice"] = "auto"

        # 思考强度：优先用模型配置的自定义参数路径（后台按模型填写，
        # 可覆盖 reasoning_effort / enable_thinking 等各种形态）；
        # 未配置时退回旧的布尔开关，保持既有模型行为不变。
        if thinking is not None:
            set_body_param(body, thinking.param, thinking.value)
        elif enable_thinking:
            body["enable_thinking"] = True

        return RequestBuild(
            url=f"{base_url.rstrip('/')}/chat/completions",
            headers={
                "Authorization": f"Bearer {api_key}",
                "Content-Type": "application/json",
                "Accept": "text/event-stream",
            },
            body=body,
        )

    def __init__(self) -> None:
        # 累积 tool_calls 的分片参数
        self._tool_buffers: dict[int, dict[str, Any]] = {}
        self._usage: dict[str, int] | None = None

    def parse_line(self, line: str) -> list[AdapterEvent]:
        if not line.startswith("data:"):
            return []

        payload = line[5:].strip()
        if not payload:
            return []
        if payload == "[DONE]":
            return [AdapterEvent(type="done", finish_reason="stop")]

        try:
            chunk = json.loads(payload)
        except json.JSONDecodeError:
            return []

        events: list[AdapterEvent] = []

        # usage（开启 include_usage 后最后一个 chunk 带 usage）
        if usage := chunk.get("usage"):
            self._usage = {
                "input": int(usage.get("prompt_tokens", 0)),
                "output": int(usage.get("completion_tokens", 0)),
                "cached": int((usage.get("prompt_tokens_details") or {}).get("cached_tokens", 0)),
            }
            events.append(AdapterEvent(type="usage", usage=self._usage))

        choices = chunk.get("choices") or []
        if not choices:
            return events

        choice = choices[0]
        delta = choice.get("delta") or {}

        # 思考内容。各家字段名不统一，按兼容性从高到低依次尝试：
        # - reasoning_content：DeepSeek / 硅基流动 / 多数国产网关
        # - reasoning：OpenAI 新版 / OpenRouter / 部分中转站
        # - thinking：少数网关（如 Anthropic 转 OpenAI 协议的中间层）
        reasoning = (
            delta.get("reasoning_content")
            or delta.get("reasoning")
            or delta.get("thinking")
        )
        if reasoning:
            events.append(AdapterEvent(type="thinking", thinking=reasoning))

        # 正文
        if content := delta.get("content"):
            events.append(AdapterEvent(type="text", delta=content))

        # 工具调用（流式分片，需要累积）
        for tc in delta.get("tool_calls") or []:
            idx = int(tc.get("index", 0))
            buf = self._tool_buffers.setdefault(
                idx, {"id": "", "name": "", "arguments": ""}
            )
            if tc.get("id"):
                buf["id"] = tc["id"]
            fn = tc.get("function") or {}
            if fn.get("name"):
                buf["name"] = fn["name"]
            if fn.get("arguments"):
                buf["arguments"] += fn["arguments"]

        finish = choice.get("finish_reason")
        if finish:
            # 工具调用在流结束时一次性发出（参数已完整）
            for buf in self._tool_buffers.values():
                if buf["name"]:
                    events.append(
                        AdapterEvent(
                            type="tool_call",
                            tool_call={
                                "id": buf["id"] or f"call_{buf['name']}",
                                "type": "function",
                                "function": {
                                    "name": buf["name"],
                                    "arguments": buf["arguments"] or "{}",
                                },
                            },
                        )
                    )
            self._tool_buffers.clear()
            events.append(AdapterEvent(type="done", finish_reason=finish))

        return events


# ==================== Anthropic ====================


class AnthropicAdapter(BaseAdapter):
    """Anthropic Messages 协议（含 Prompt Caching）。"""

    protocol = "anthropic"

    def __init__(self) -> None:
        self._tool_blocks: dict[int, dict[str, Any]] = {}
        self._input_tokens = 0
        self._output_tokens = 0
        self._cached_tokens = 0
        self._current_block_type: str | None = None

    def build_request(
        self,
        *,
        base_url: str,
        api_key: str,
        model_name: str,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]] | None,
        temperature: float,
        max_tokens: int,
        enable_thinking: bool,
        thinking: ThinkingSpec | None = None,
    ) -> RequestBuild:
        # Anthropic 的 system 是顶层字段，不在 messages 里
        system_parts: list[str] = []
        converted: list[dict[str, Any]] = []

        for msg in messages:
            role = msg.get("role")
            if role == "system":
                if msg.get("content"):
                    system_parts.append(str(msg["content"]))
                continue
            if role == "tool":
                converted.append(
                    {
                        "role": "user",
                        "content": [
                            {
                                "type": "tool_result",
                                "tool_use_id": msg.get("tool_call_id", ""),
                                "content": msg.get("content") or "",
                            }
                        ],
                    }
                )
                continue
            if role == "assistant":
                content: list[dict[str, Any]] = []
                if msg.get("content"):
                    content.append({"type": "text", "text": msg["content"]})
                for tc in msg.get("tool_calls") or []:
                    fn = tc.get("function") or {}
                    try:
                        args = json.loads(fn.get("arguments") or "{}")
                    except json.JSONDecodeError:
                        args = {}
                    content.append(
                        {
                            "type": "tool_use",
                            "id": tc.get("id", ""),
                            "name": fn.get("name", ""),
                            "input": args,
                        }
                    )
                converted.append({"role": "assistant", "content": content or ""})
                continue

            # user：有图片时转成分段数组（Anthropic 的 image 块必须内联在 content 里）
            images = _images_of(msg)
            if images:
                blocks: list[dict[str, Any]] = []
                if msg.get("content"):
                    blocks.append({"type": "text", "text": str(msg["content"])})
                for img in images:
                    blocks.append(
                        {
                            "type": "image",
                            "source": {
                                "type": "base64",
                                "media_type": img["mimeType"],
                                "data": img["data"],
                            },
                        }
                    )
                converted.append({"role": "user", "content": blocks})
                continue

            converted.append({"role": "user", "content": msg.get("content") or ""})

        body: dict[str, Any] = {
            "model": model_name,
            "messages": converted,
            "max_tokens": max_tokens,
            "temperature": temperature,
            "stream": True,
        }

        if system_parts:
            # Prompt Caching：给 system 加 cache_control
            body["system"] = [
                {
                    "type": "text",
                    "text": "\n\n".join(system_parts),
                    "cache_control": {"type": "ephemeral"},
                }
            ]

        if tools:
            body["tools"] = [
                {
                    "name": t["function"]["name"],
                    "description": t["function"].get("description", ""),
                    "input_schema": t["function"].get("parameters", {"type": "object"}),
                }
                for t in tools
                if t.get("type") == "function"
            ]

        # 扩展思考：Anthropic 的开关是 thinking.budget_tokens，不是 enable_thinking。
        #
        # 两条硬约束（写错会被上游直接拒绝，不是静默降级）：
        # 1. 开启 thinking 时 temperature 必须为 1，不能是自定义值
        # 2. max_tokens 必须大于 budget_tokens（思考也算输出配额）
        # 因此预算取 max_tokens 的一半，并给 max_tokens 留出余量。
        if thinking is not None:
            # 后台配置了自定义路径（通常是 thinking.budget_tokens 或
            # thinking.type），按配置写入；temperature 约束仍需遵守。
            set_body_param(body, thinking.param, thinking.value)
            if str(thinking.param).startswith("thinking"):
                body["temperature"] = 1
        elif enable_thinking:
            budget = max(1024, int(max_tokens) // 2)
            if budget < int(max_tokens):
                body["thinking"] = {"type": "enabled", "budget_tokens": budget}
                body["temperature"] = 1

        return RequestBuild(
            url=f"{base_url.rstrip('/')}/v1/messages",
            headers={
                "x-api-key": api_key,
                "anthropic-version": "2023-06-01",
                "Content-Type": "application/json",
                "Accept": "text/event-stream",
            },
            body=body,
        )

    def parse_line(self, line: str) -> list[AdapterEvent]:
        if not line.startswith("data:"):
            return []
        payload = line[5:].strip()
        if not payload:
            return []

        try:
            chunk = json.loads(payload)
        except json.JSONDecodeError:
            return []

        events: list[AdapterEvent] = []
        ctype = chunk.get("type")

        if ctype == "message_start":
            usage = (chunk.get("message") or {}).get("usage") or {}
            self._input_tokens = int(usage.get("input_tokens", 0))
            self._cached_tokens = int(usage.get("cache_read_input_tokens", 0))

        elif ctype == "content_block_start":
            block = chunk.get("content_block") or {}
            self._current_block_type = block.get("type")
            if block.get("type") == "tool_use":
                self._tool_blocks[int(chunk.get("index", 0))] = {
                    "id": block.get("id", ""),
                    "name": block.get("name", ""),
                    "json": "",
                }

        elif ctype == "content_block_delta":
            delta = chunk.get("delta") or {}
            dtype = delta.get("type")
            if dtype == "text_delta":
                events.append(AdapterEvent(type="text", delta=delta.get("text", "")))
            elif dtype == "thinking_delta":
                events.append(AdapterEvent(type="thinking", thinking=delta.get("thinking", "")))
            elif dtype == "input_json_delta":
                idx = int(chunk.get("index", 0))
                if idx in self._tool_blocks:
                    self._tool_blocks[idx]["json"] += delta.get("partial_json", "")

        elif ctype == "content_block_stop":
            idx = int(chunk.get("index", 0))
            if idx in self._tool_blocks:
                block = self._tool_blocks.pop(idx)
                events.append(
                    AdapterEvent(
                        type="tool_call",
                        tool_call={
                            "id": block["id"],
                            "type": "function",
                            "function": {
                                "name": block["name"],
                                "arguments": block["json"] or "{}",
                            },
                        },
                    )
                )

        elif ctype == "message_delta":
            usage = chunk.get("usage") or {}
            if usage:
                self._output_tokens = int(usage.get("output_tokens", 0))
            stop = (chunk.get("delta") or {}).get("stop_reason")
            if stop:
                events.append(AdapterEvent(type="done", finish_reason=stop))

        elif ctype == "error":
            err = chunk.get("error") or {}
            events.append(AdapterEvent(type="error", error=str(err.get("message", "上游错误"))))

        return events

    def finalize(self) -> list[AdapterEvent]:
        if self._input_tokens or self._output_tokens:
            return [
                AdapterEvent(
                    type="usage",
                    usage={
                        "input": self._input_tokens,
                        "output": self._output_tokens,
                        "cached": self._cached_tokens,
                    },
                )
            ]
        return []


# ==================== Google ====================


class GoogleAdapter(BaseAdapter):
    """Google Gemini 流式协议。"""

    protocol = "google"

    def __init__(self) -> None:
        self._input_tokens = 0
        self._output_tokens = 0

    def build_request(
        self,
        *,
        base_url: str,
        api_key: str,
        model_name: str,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]] | None,
        temperature: float,
        max_tokens: int,
        enable_thinking: bool,
        thinking: ThinkingSpec | None = None,
    ) -> RequestBuild:
        system_parts: list[str] = []
        contents: list[dict[str, Any]] = []

        for msg in messages:
            role = msg.get("role")
            if role == "system":
                if msg.get("content"):
                    system_parts.append(str(msg["content"]))
                continue
            g_role = "model" if role == "assistant" else "user"
            images = _images_of(msg) if g_role == "user" else []
            parts: list[dict[str, Any]] = []
            if msg.get("content"):
                parts.append({"text": str(msg["content"])})
            for img in images:
                parts.append(
                    {
                        "inlineData": {
                            "mimeType": img["mimeType"],
                            "data": img["data"],
                        }
                    }
                )
            contents.append({"role": g_role, "parts": parts or [{"text": ""}]})

        body: dict[str, Any] = {
            "contents": contents,
            "generationConfig": {
                "temperature": temperature,
                "maxOutputTokens": max_tokens,
            },
        }
        if system_parts:
            body["systemInstruction"] = {"parts": [{"text": "\n\n".join(system_parts)}]}

        if tools:
            body["tools"] = [
                {
                    "functionDeclarations": [
                        {
                            "name": t["function"]["name"],
                            "description": t["function"].get("description", ""),
                            "parameters": t["function"].get("parameters", {"type": "object"}),
                        }
                        for t in tools
                        if t.get("type") == "function"
                    ]
                }
            ]

        url = (
            f"{base_url.rstrip('/')}/v1beta/models/{model_name}:streamGenerateContent"
            f"?alt=sse&key={api_key}"
        )

        # 思考开关：Gemini 的字段是 generationConfig.thinkingConfig，
        # 且只对 2.5 系列生效；老模型会忽略该字段（不报错），可以无条件带上。
        if thinking is not None:
            # 后台配置的自定义路径，如 generationConfig.thinkingConfig.thinkingBudget
            set_body_param(body, thinking.param, thinking.value)
        elif enable_thinking:
            gen = body.setdefault("generationConfig", {})
            gen["thinkingConfig"] = {"includeThoughts": True}

        return RequestBuild(
            url=url,
            headers={"Content-Type": "application/json", "Accept": "text/event-stream"},
            body=body,
        )

    def parse_line(self, line: str) -> list[AdapterEvent]:
        if not line.startswith("data:"):
            return []
        payload = line[5:].strip()
        if not payload:
            return []

        try:
            chunk = json.loads(payload)
        except json.JSONDecodeError:
            return []

        events: list[AdapterEvent] = []

        if usage := chunk.get("usageMetadata"):
            self._input_tokens = int(usage.get("promptTokenCount", 0))
            self._output_tokens = int(usage.get("candidatesTokenCount", 0))

        for candidate in chunk.get("candidates") or []:
            for part in (candidate.get("content") or {}).get("parts") or []:
                # 思考片段：Gemini 用 part.thought=true 标记，
                # 不加判断会被当成正文混进回答里（用户看到的"正文"其实是思考）
                if part.get("thought") and part.get("text"):
                    events.append(AdapterEvent(type="thinking", thinking=part["text"]))
                    continue
                if text := part.get("text"):
                    events.append(AdapterEvent(type="text", delta=text))
                if fc := part.get("functionCall"):
                    events.append(
                        AdapterEvent(
                            type="tool_call",
                            tool_call={
                                "id": f"call_{fc.get('name', '')}",
                                "type": "function",
                                "function": {
                                    "name": fc.get("name", ""),
                                    "arguments": json.dumps(
                                        fc.get("args") or {}, ensure_ascii=False
                                    ),
                                },
                            },
                        )
                    )

            if finish := candidate.get("finishReason"):
                events.append(AdapterEvent(type="done", finish_reason=finish.lower()))

        return events

    def finalize(self) -> list[AdapterEvent]:
        if self._input_tokens or self._output_tokens:
            return [
                AdapterEvent(
                    type="usage",
                    usage={
                        "input": self._input_tokens,
                        "output": self._output_tokens,
                        "cached": 0,
                    },
                )
            ]
        return []


# ==================== 工厂 ====================


def create_adapter(protocol: str) -> BaseAdapter:
    """按协议创建适配器。未知协议回退到 OpenAI 兼容。"""
    if protocol == "anthropic":
        return AnthropicAdapter()
    if protocol == "google":
        return GoogleAdapter()
    return OpenAIAdapter()
