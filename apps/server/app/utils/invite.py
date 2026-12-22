"""邀请码生成与解析。

邀请码基于用户 ID 双向编解码，无需独立存储：
- encode: user_id → 6 位短码
- decode: 6 位短码 → user_id

编码表为 32 字符的 base32 变体，去掉了易混淆的 0/O/I/1/L。
编码时加偏移量 1000，避免 user_id=1 生成全是填充字符的码。

移植自旧版 Zycode-server/app/utils/invite.py，逻辑一致，
补充了输入校验与边界测试覆盖。
"""

from __future__ import annotations

_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ"
_BASE = len(_ALPHABET)  # 32
_CODE_LENGTH = 6
_OFFSET = 1000


def encode_invite_code(user_id: int) -> str:
    """把用户 ID 编码为 6 位邀请码。"""
    if user_id <= 0:
        raise ValueError("user_id 必须为正整数")

    n = user_id + _OFFSET
    chars: list[str] = []
    while n > 0:
        chars.append(_ALPHABET[n % _BASE])
        n //= _BASE
    # 左侧补首位字符到固定长度，保证码长恒定（便于前端展示与复制）
    while len(chars) < _CODE_LENGTH:
        chars.append(_ALPHABET[0])
    return "".join(reversed(chars))


def decode_invite_code(code: str) -> int | None:
    """把 6 位邀请码解码为用户 ID；格式非法返回 None。"""
    if not code:
        return None
    normalized = code.strip().upper()
    if len(normalized) != _CODE_LENGTH:
        return None

    n = 0
    for ch in normalized:
        idx = _ALPHABET.find(ch)
        if idx < 0:
            return None
        n = n * _BASE + idx

    user_id = n - _OFFSET
    return user_id if user_id > 0 else None
