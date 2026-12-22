"""参数路径写入器的安全测试。

重点覆盖「自定义字段名」最容易出的四类问题：
1. 原型污染（__proto__ / prototype / constructor）
2. 注入字符（引号、空格、$、括号）
3. 超深路径 / 超长路径
4. 值类型越界（嵌套对象覆盖请求结构）
"""

from __future__ import annotations

import pytest

from app.utils.params import (
    InvalidParamPath,
    coerce_value,
    normalize_thinking_values,
    set_body_param,
    validate_param_path,
)


class TestValidateParamPath:
    def test_单段合法路径(self) -> None:
        assert validate_param_path("reasoning_effort") == ["reasoning_effort"]

    def test_多段合法路径(self) -> None:
        assert validate_param_path("generationConfig.thinkingConfig.thinkingBudget") == [
            "generationConfig",
            "thinkingConfig",
            "thinkingBudget",
        ]

    def test_拒绝原型污染保留字(self) -> None:
        for bad in ("__proto__", "prototype", "constructor", "a.__proto__.b"):
            with pytest.raises(InvalidParamPath):
                validate_param_path(bad)

    def test_拒绝注入字符(self) -> None:
        for bad in (
            'a"; DROP TABLE users;--',
            "a b",
            "a$b",
            "a[b]",
            "a-b",
            "1abc",
            "a..b",
            ".a",
            "a.",
        ):
            with pytest.raises(InvalidParamPath):
                validate_param_path(bad)

    def test_拒绝超深路径(self) -> None:
        with pytest.raises(InvalidParamPath):
            validate_param_path("a.b.c.d.e")

    def test_拒绝超长路径(self) -> None:
        with pytest.raises(InvalidParamPath):
            validate_param_path("a" * 201)

    def test_拒绝空路径(self) -> None:
        for bad in ("", "   "):
            with pytest.raises(InvalidParamPath):
                validate_param_path(bad)


class TestSetBodyParam:
    def test_单段写入(self) -> None:
        body: dict = {}
        set_body_param(body, "reasoning_effort", "high")
        assert body == {"reasoning_effort": "high"}

    def test_多段写入自动建中间层(self) -> None:
        body: dict = {}
        set_body_param(body, "generationConfig.thinkingConfig.thinkingBudget", 1024)
        assert body == {"generationConfig": {"thinkingConfig": {"thinkingBudget": 1024}}}

    def test_不破坏已有的同级字段(self) -> None:
        body: dict = {"model": "m", "generationConfig": {"temperature": 0.7}}
        set_body_param(body, "generationConfig.thinkingConfig.thinkingBudget", 2048)
        assert body["model"] == "m"
        assert body["generationConfig"]["temperature"] == 0.7
        assert body["generationConfig"]["thinkingConfig"]["thinkingBudget"] == 2048

    def test_中间层被标量占用时报错(self) -> None:
        # 不静默覆盖：那会把请求结构改坏
        body: dict = {"system": "你是助手"}
        with pytest.raises(InvalidParamPath):
            set_body_param(body, "system.thinking", "high")

    def test_拒绝嵌套对象值(self) -> None:
        body: dict = {}
        with pytest.raises(InvalidParamPath):
            set_body_param(body, "reasoning", {"effort": "high"})

    def test_拒绝列表值(self) -> None:
        body: dict = {}
        with pytest.raises(InvalidParamPath):
            set_body_param(body, "reasoning", ["high"])

    def test_允许布尔与数字(self) -> None:
        body: dict = {}
        set_body_param(body, "enable_thinking", True)
        set_body_param(body, "thinking.budget_tokens", 1024)
        assert body == {"enable_thinking": True, "thinking": {"budget_tokens": 1024}}


class TestCoerceValue:
    def test_布尔(self) -> None:
        assert coerce_value("true") is True
        assert coerce_value("False") is False

    def test_整数(self) -> None:
        assert coerce_value("1024") == 1024
        assert coerce_value("-5") == -5

    def test_字符串保持原样(self) -> None:
        assert coerce_value("low") == "low"
        assert coerce_value("high") == "high"
        # 非十进制数字不误判
        assert coerce_value("0x10") == "0x10"
        assert coerce_value("1e5") == "1e5"


class TestNormalizeThinkingValues:
    def test_去空去重(self) -> None:
        assert normalize_thinking_values(["low", "", "high", "low", "  "]) == ["low", "high"]

    def test_非列表返回空(self) -> None:
        assert normalize_thinking_values(None) == []
        assert normalize_thinking_values("low") == []

    def test_限制数量(self) -> None:
        values = [f"v{i}" for i in range(50)]
        assert len(normalize_thinking_values(values)) == 20

    def test_限制单个长度(self) -> None:
        assert normalize_thinking_values(["a" * 100]) == []
