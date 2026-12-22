"""按路径写入请求体的安全工具。

用途：不同厂商的「思考强度」字段形态差异极大，且同名参数在
各家 API 里位置不同：

    OpenAI gpt-5   reasoning_effort
    Qwen           enable_thinking
    Anthropic      thinking.budget_tokens
    Gemini         generationConfig.thinkingConfig.thinkingBudget

为了让用户在后台/设置里自己填「参数名 + 可选值」，必须支持
点号路径写入。这类「用户自定义字段名」是最容易出漏洞的地方，
因此这里做白名单式严格校验，**只允许写 JSON body**。

安全边界（逐条对应真实攻击面）：
1. 段名只允许 ASCII 标识符 → 排除引号、空格、`$`、`[` 等注入字符
2. 拒绝 `__proto__` / `prototype` / `constructor` → 防原型污染
   （JS 侧同名字段会污染 Object.prototype；Python 侧虽无原型，
   但保留字一律拒绝可让两端行为一致，避免移植时漏判）
3. 限制路径深度 → 防止构造超深对象耗尽内存
4. 值只允许标量（str/int/float/bool/None）→ 禁止嵌套对象与数组，
   否则用户可以往 body 里塞任意结构覆盖协议字段
5. 只写 body：调用方拿到的永远是 dict，不碰 headers / url

注意：本模块不负责「这个参数名对上游是否合法」——那是用户的责任，
我们只保证写入过程不会破坏请求结构本身。
"""

from __future__ import annotations

import re
from typing import Any

# 单个路径段的合法形态：ASCII 标识符
_SEGMENT_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,63}$")

# 原型污染保留字（小写比较）
_FORBIDDEN_SEGMENTS = frozenset({"__proto__", "prototype", "constructor"})

# 最大嵌套深度：四层足够覆盖 generationConfig.thinkingConfig.thinkingBudget
MAX_PATH_DEPTH = 4

# 参数名总长度上限（含点号）
MAX_PATH_LENGTH = 200


class InvalidParamPath(ValueError):
    """参数路径非法。"""


def validate_param_path(path: str) -> list[str]:
    """校验点号路径，返回分段列表；非法时抛 InvalidParamPath。"""
    if not isinstance(path, str):
        raise InvalidParamPath("参数名必须是字符串")
    trimmed = path.strip()
    if not trimmed:
        raise InvalidParamPath("参数名不能为空")
    if len(trimmed) > MAX_PATH_LENGTH:
        raise InvalidParamPath(f"参数名过长（最多 {MAX_PATH_LENGTH} 字符）")

    segments = trimmed.split(".")
    if len(segments) > MAX_PATH_DEPTH:
        raise InvalidParamPath(f"参数名最多 {MAX_PATH_DEPTH} 层（用点号分隔）")

    for seg in segments:
        if not _SEGMENT_RE.match(seg):
            raise InvalidParamPath(
                f"参数名不合法：'{seg}'。每段只允许字母、数字、下划线，且不能以数字开头"
            )
        if seg.lower() in _FORBIDDEN_SEGMENTS:
            raise InvalidParamPath(f"参数名不允许使用保留字：'{seg}'")

    return segments


def set_body_param(body: dict[str, Any], path: str, value: Any) -> None:
    """把 value 写入 body 的 path 位置（原地修改）。

    只接受标量值。中间层不存在时自动建空 dict；若中间层已存在但不是
    dict（例如上游协议要求该位置是字符串），抛错而不是覆盖——静默覆盖
    会把请求结构改坏，报错让用户知道参数名填错了。
    """
    if isinstance(value, (dict, list, tuple, set)):
        raise InvalidParamPath("参数值只允许字符串、数字或布尔值")

    segments = validate_param_path(path)
    cursor: dict[str, Any] = body

    for seg in segments[:-1]:
        existing = cursor.get(seg)
        if existing is None:
            child: dict[str, Any] = {}
            cursor[seg] = child
            cursor = child
        elif isinstance(existing, dict):
            cursor = existing
        else:
            raise InvalidParamPath(f"路径 '{seg}' 已被占用且不是对象，无法继续写入")

    cursor[segments[-1]] = value


def normalize_thinking_values(raw: Any) -> list[str]:
    """规整可选值列表：去空、去重、限长、限数量。

    上游能接受的值千奇百怪（'low' / 'true' / '1024'），统一按字符串
    存下来，写入 body 前再按 `coerce_value` 转成合适的类型。
    """
    if not isinstance(raw, list):
        return []
    out: list[str] = []
    seen: set[str] = set()
    for item in raw:
        text = str(item).strip()
        if not text or len(text) > 64:
            continue
        if text in seen:
            continue
        seen.add(text)
        out.append(text)
        if len(out) >= 20:  # 再多就说明用户填错了，不是真实需求
            break
    return out


def coerce_value(text: str) -> Any:
    """把可选值文本转成合适的 JSON 类型。

    布尔与数字要按类型发出去：Anthropic 的 budget_tokens 必须是数字，
    传 "1024" 字符串会被判参数错误；enable_thinking 同理必须是 true。
    """
    lowered = text.strip().lower()
    if lowered == "true":
        return True
    if lowered == "false":
        return False
    # 纯整数（含负号）才转数字，避免把 "1e5" / "0x10" 之类误判
    if re.fullmatch(r"-?\d{1,9}", lowered):
        return int(lowered)
    return text
