"""协议适配器测试：请求构建 + SSE 解析。"""

from __future__ import annotations

import json

from app.services.adapters import (
    AnthropicAdapter,
    GoogleAdapter,
    OpenAIAdapter,
    ThinkingSpec,
    create_adapter,
)


class TestCreateAdapter:
    def test_known_protocols(self) -> None:
        assert isinstance(create_adapter("openai"), OpenAIAdapter)
        assert isinstance(create_adapter("anthropic"), AnthropicAdapter)
        assert isinstance(create_adapter("google"), GoogleAdapter)

    def test_unknown_falls_back_to_openai(self) -> None:
        assert isinstance(create_adapter("unknown-vendor"), OpenAIAdapter)


class TestOpenAIAdapter:
    def test_build_request(self) -> None:
        adapter = OpenAIAdapter()
        req = adapter.build_request(
            base_url="https://api.example.com/v1",
            api_key="sk-test",
            model_name="gpt-4",
            messages=[{"role": "user", "content": "hi"}],
            tools=None,
            temperature=0.7,
            max_tokens=1000,
            enable_thinking=False,
        )

        assert req.url == "https://api.example.com/v1/chat/completions"
        assert req.headers["Authorization"] == "Bearer sk-test"
        assert req.body["model"] == "gpt-4"
        assert req.body["stream"] is True
        assert req.body["stream_options"]["include_usage"] is True

    def test_parse_text_delta(self) -> None:
        adapter = OpenAIAdapter()
        line = 'data: {"choices":[{"delta":{"content":"你好"},"finish_reason":null}]}'
        events = adapter.parse_line(line)

        assert len(events) == 1
        assert events[0].type == "text"
        assert events[0].delta == "你好"

    def test_parse_done(self) -> None:
        adapter = OpenAIAdapter()
        events = adapter.parse_line("data: [DONE]")
        assert events[0].type == "done"

    def test_parse_usage(self) -> None:
        adapter = OpenAIAdapter()
        line = (
            'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":50,'
            '"prompt_tokens_details":{"cached_tokens":30}}}'
        )
        events = adapter.parse_line(line)

        assert events[0].type == "usage"
        assert events[0].usage == {"input": 100, "output": 50, "cached": 30}

    def test_thinking_param_overrides_default_switch(self) -> None:
        """配置了思考强度参数时，按配置路径写入，不再发 enable_thinking。"""
        adapter = OpenAIAdapter()
        req = adapter.build_request(
            base_url="https://api.example.com/v1",
            api_key="sk-test",
            model_name="gpt-5",
            messages=[{"role": "user", "content": "hi"}],
            tools=None,
            temperature=0.7,
            max_tokens=1000,
            enable_thinking=True,
            thinking=ThinkingSpec(param="reasoning_effort", value="high"),
        )

        assert req.body["reasoning_effort"] == "high"
        assert "enable_thinking" not in req.body

    def test_thinking_param_supports_nested_path(self) -> None:
        """嵌套路径（Gemini 形态）能正确建中间层。"""
        adapter = GoogleAdapter()
        req = adapter.build_request(
            base_url="https://api.example.com",
            api_key="k",
            model_name="gemini-2.5-pro",
            messages=[{"role": "user", "content": "hi"}],
            tools=None,
            temperature=0.7,
            max_tokens=1000,
            enable_thinking=False,
            thinking=ThinkingSpec(
                param="generationConfig.thinkingConfig.thinkingBudget", value=2048
            ),
        )

        assert req.body["generationConfig"]["thinkingConfig"]["thinkingBudget"] == 2048
        # 原有字段不被破坏
        assert req.body["generationConfig"]["temperature"] == 0.7

    def test_without_thinking_spec_keeps_legacy_switch(self) -> None:
        """未配置思考强度时行为不变（回归保护）。"""
        adapter = OpenAIAdapter()
        req = adapter.build_request(
            base_url="https://api.example.com/v1",
            api_key="sk-test",
            model_name="deepseek-chat",
            messages=[{"role": "user", "content": "hi"}],
            tools=None,
            temperature=0.7,
            max_tokens=1000,
            enable_thinking=True,
        )

        assert req.body["enable_thinking"] is True

    def test_parse_tool_calls_accumulates(self) -> None:
        """流式工具调用分片需累积后一次性发出。"""
        adapter = OpenAIAdapter()

        # 第一片：id + name
        adapter.parse_line(
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1",'
            '"function":{"name":"read_file","arguments":""}}]},"finish_reason":null}]}'
        )
        # 第二片：参数
        adapter.parse_line(
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,'
            '"function":{"arguments":"{\\"path\\":\\"a.ts\\"}"}}]},"finish_reason":null}]}'
        )
        # 结束
        events = adapter.parse_line(
            'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}'
        )

        tool_events = [e for e in events if e.type == "tool_call"]
        assert len(tool_events) == 1
        tc = tool_events[0].tool_call
        assert tc["function"]["name"] == "read_file"
        assert json.loads(tc["function"]["arguments"]) == {"path": "a.ts"}

    def test_ignores_non_data_lines(self) -> None:
        adapter = OpenAIAdapter()
        assert adapter.parse_line("") == []
        assert adapter.parse_line("event: ping") == []
        assert adapter.parse_line(": keepalive") == []

    def test_ignores_invalid_json(self) -> None:
        adapter = OpenAIAdapter()
        assert adapter.parse_line("data: 不是JSON") == []

    def test_build_request_with_image(self) -> None:
        """有图片时 content 转分段数组，且 images 字段不透传给上游。"""
        adapter = OpenAIAdapter()
        req = adapter.build_request(
            base_url="https://api.example.com/v1",
            api_key="sk-test",
            model_name="gpt-4o",
            messages=[
                {
                    "role": "user",
                    "content": "这张图是什么",
                    "images": [{"mimeType": "image/png", "data": "QUJD"}],
                }
            ],
            tools=None,
            temperature=0.7,
            max_tokens=1000,
            enable_thinking=False,
        )

        message = req.body["messages"][0]
        assert "images" not in message
        assert message["content"] == [
            {"type": "text", "text": "这张图是什么"},
            {"type": "image_url", "image_url": {"url": "data:image/png;base64,QUJD"}},
        ]

    def test_build_request_plain_text_keeps_string(self) -> None:
        """没有图片时保持字符串 content，兼容性最好。"""
        adapter = OpenAIAdapter()
        req = adapter.build_request(
            base_url="https://api.example.com/v1",
            api_key="sk-test",
            model_name="gpt-4",
            messages=[{"role": "user", "content": "hi"}],
            tools=None,
            temperature=0.7,
            max_tokens=1000,
            enable_thinking=False,
        )

        assert req.body["messages"][0]["content"] == "hi"


class TestAnthropicAdapter:
    def test_system_extracted_to_top_level(self) -> None:
        adapter = AnthropicAdapter()
        req = adapter.build_request(
            base_url="https://api.anthropic.com",
            api_key="sk-ant",
            model_name="claude-sonnet-4-5",
            messages=[
                {"role": "system", "content": "你是助手"},
                {"role": "user", "content": "hi"},
            ],
            tools=None,
            temperature=0.7,
            max_tokens=1000,
            enable_thinking=False,
        )

        # system 不在 messages 里
        assert all(m["role"] != "system" for m in req.body["messages"])
        # 顶层 system 带 cache_control
        assert req.body["system"][0]["cache_control"] == {"type": "ephemeral"}
        assert req.headers["x-api-key"] == "sk-ant"
        assert "anthropic-version" in req.headers

    def test_image_converted_to_image_block(self) -> None:
        """Anthropic 的图片是 content 里的 image 块。"""
        adapter = AnthropicAdapter()
        req = adapter.build_request(
            base_url="https://api.anthropic.com",
            api_key="k",
            model_name="m",
            messages=[
                {
                    "role": "user",
                    "content": "看图",
                    "images": [{"mimeType": "image/jpeg", "data": "QUJD"}],
                }
            ],
            tools=None,
            temperature=0.7,
            max_tokens=1000,
            enable_thinking=False,
        )

        blocks = req.body["messages"][0]["content"]
        assert blocks[0] == {"type": "text", "text": "看图"}
        assert blocks[1] == {
            "type": "image",
            "source": {"type": "base64", "media_type": "image/jpeg", "data": "QUJD"},
        }

    def test_tool_result_conversion(self) -> None:
        adapter = AnthropicAdapter()
        req = adapter.build_request(
            base_url="https://api.anthropic.com",
            api_key="k",
            model_name="m",
            messages=[
                {"role": "user", "content": "hi"},
                {
                    "role": "assistant",
                    "content": None,
                    "tool_calls": [
                        {
                            "id": "call_1",
                            "type": "function",
                            "function": {"name": "read_file", "arguments": '{"path":"a.ts"}'},
                        }
                    ],
                },
                {"role": "tool", "content": "file content", "tool_call_id": "call_1"},
            ],
            tools=None,
            temperature=0.7,
            max_tokens=100,
            enable_thinking=False,
        )

        assistant_msg = req.body["messages"][1]
        assert assistant_msg["content"][0]["type"] == "tool_use"

        tool_msg = req.body["messages"][2]
        assert tool_msg["content"][0]["type"] == "tool_result"
        assert tool_msg["content"][0]["tool_use_id"] == "call_1"

    def test_parse_text_delta(self) -> None:
        adapter = AnthropicAdapter()
        line = (
            'data: {"type":"content_block_delta","index":0,'
            '"delta":{"type":"text_delta","text":"你好"}}'
        )
        events = adapter.parse_line(line)

        assert events[0].type == "text"
        assert events[0].delta == "你好"

    def test_parse_thinking_delta(self) -> None:
        adapter = AnthropicAdapter()
        line = (
            'data: {"type":"content_block_delta","index":0,'
            '"delta":{"type":"thinking_delta","thinking":"思考中"}}'
        )
        events = adapter.parse_line(line)

        assert events[0].type == "thinking"
        assert events[0].thinking == "思考中"

    def test_parse_tool_use_block(self) -> None:
        adapter = AnthropicAdapter()

        adapter.parse_line(
            'data: {"type":"content_block_start","index":1,'
            '"content_block":{"type":"tool_use","id":"toolu_1","name":"read_file"}}'
        )
        adapter.parse_line(
            'data: {"type":"content_block_delta","index":1,'
            '"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":\\"a.ts\\"}"}}'
        )
        events = adapter.parse_line('data: {"type":"content_block_stop","index":1}')

        tool_events = [e for e in events if e.type == "tool_call"]
        assert len(tool_events) == 1
        assert tool_events[0].tool_call["function"]["name"] == "read_file"
        assert json.loads(tool_events[0].tool_call["function"]["arguments"]) == {"path": "a.ts"}

    def test_usage_from_message_start_and_delta(self) -> None:
        adapter = AnthropicAdapter()

        adapter.parse_line(
            'data: {"type":"message_start","message":{"usage":'
            '{"input_tokens":100,"cache_read_input_tokens":40}}}'
        )
        adapter.parse_line(
            'data: {"type":"message_delta","usage":{"output_tokens":50},'
            '"delta":{"stop_reason":"end_turn"}}'
        )
        events = adapter.finalize()

        assert events[0].type == "usage"
        assert events[0].usage == {"input": 100, "output": 50, "cached": 40}


class TestGoogleAdapter:
    def test_build_request(self) -> None:
        adapter = GoogleAdapter()
        req = adapter.build_request(
            base_url="https://generativelanguage.googleapis.com",
            api_key="g-key",
            model_name="gemini-2.0-flash",
            messages=[
                {"role": "system", "content": "你是助手"},
                {"role": "user", "content": "hi"},
            ],
            tools=None,
            temperature=0.7,
            max_tokens=1000,
            enable_thinking=False,
        )

        assert "streamGenerateContent" in req.url
        assert "alt=sse" in req.url
        assert "key=g-key" in req.url
        assert req.body["systemInstruction"]["parts"][0]["text"] == "你是助手"
        assert req.body["contents"][0]["role"] == "user"

    def test_image_converted_to_inline_data(self) -> None:
        """Gemini 的图片是 parts 里的 inlineData。"""
        adapter = GoogleAdapter()
        req = adapter.build_request(
            base_url="https://generativelanguage.googleapis.com",
            api_key="g-key",
            model_name="gemini-2.0-flash",
            messages=[
                {
                    "role": "user",
                    "content": "看图",
                    "images": [{"mimeType": "image/webp", "data": "QUJD"}],
                }
            ],
            tools=None,
            temperature=0.7,
            max_tokens=1000,
            enable_thinking=False,
        )

        parts = req.body["contents"][0]["parts"]
        assert parts[0] == {"text": "看图"}
        assert parts[1] == {"inlineData": {"mimeType": "image/webp", "data": "QUJD"}}

    def test_parse_text(self) -> None:
        adapter = GoogleAdapter()
        line = (
            'data: {"candidates":[{"content":{"parts":[{"text":"你好"}]},'
            '"finishReason":"STOP"}]}'
        )
        events = adapter.parse_line(line)

        text_events = [e for e in events if e.type == "text"]
        assert text_events[0].delta == "你好"
        assert any(e.type == "done" for e in events)

    def test_parse_function_call(self) -> None:
        adapter = GoogleAdapter()
        line = (
            'data: {"candidates":[{"content":{"parts":[{"functionCall":'
            '{"name":"read_file","args":{"path":"a.ts"}}}]}}]}'
        )
        events = adapter.parse_line(line)

        tool_events = [e for e in events if e.type == "tool_call"]
        assert len(tool_events) == 1
        assert json.loads(tool_events[0].tool_call["function"]["arguments"]) == {"path": "a.ts"}

    def test_usage(self) -> None:
        adapter = GoogleAdapter()
        adapter.parse_line(
            'data: {"candidates":[],"usageMetadata":'
            '{"promptTokenCount":100,"candidatesTokenCount":50}}'
        )
        events = adapter.finalize()

        assert events[0].usage == {"input": 100, "output": 50, "cached": 0}
