"""安全：密码哈希、JWT 签发与校验、敏感数据加密。"""

from __future__ import annotations

import hashlib
import secrets
from datetime import datetime, timedelta, timezone
from typing import Any

import bcrypt
import jwt
from cryptography.fernet import Fernet, InvalidToken

from app.core.config import get_settings


# ==================== 密码 ====================

def hash_password(password: str) -> str:
    """bcrypt 哈希密码。"""
    salt = bcrypt.gensalt(rounds=12)
    return bcrypt.hashpw(password.encode("utf-8"), salt).decode("utf-8")


def verify_password(password: str, password_hash: str) -> bool:
    """校验密码。异常输入一律返回 False，不抛出。"""
    try:
        return bcrypt.checkpw(password.encode("utf-8"), password_hash.encode("utf-8"))
    except (ValueError, TypeError):
        return False


# ==================== JWT ====================

def create_access_token(
    *,
    user_id: int,
    tenant_id: int,
    role: str,
    expires_minutes: int | None = None,
    is_platform_admin: bool = False,
) -> str:
    """签发访问令牌。

    jti 是必须的，不是可选装饰：payload 里其余字段在「同一用户、同一秒、
    同一租户」下完全一致，JWT 编码结果就完全相同。那样两次登录会得到
    同一个 token，会话表里两行的 token_hash 也一样，导致
    「按 token 吊销单条会话」变成「一登出就把同名会话全吊销」——
    正是多端互相踢下线的根因之一。加随机 jti 保证每次签发都唯一。
    """
    settings = get_settings()
    expire_minutes = expires_minutes or settings.access_token_expire_minutes
    now = datetime.now(timezone.utc)

    payload: dict[str, Any] = {
        "sub": str(user_id),
        "tenant_id": tenant_id,
        "role": role,
        "is_platform_admin": is_platform_admin,
        # jti：令牌唯一标识，保证同秒多次签发的 token 互不相同
        "jti": secrets.token_urlsafe(16),
        "iat": int(now.timestamp()),
        "exp": int((now + timedelta(minutes=expire_minutes)).timestamp()),
    }
    return jwt.encode(payload, settings.jwt_secret_key, algorithm=settings.jwt_algorithm)


def decode_access_token(token: str) -> dict[str, Any]:
    """解码并校验令牌。失败抛出 jwt 异常，由调用方转换。"""
    settings = get_settings()
    return jwt.decode(token, settings.jwt_secret_key, algorithms=[settings.jwt_algorithm])


def hash_token(token: str) -> str:
    """计算令牌摘要，用于存库（不存原文）。"""
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


# ==================== 对称加密（API Key） ====================

def _get_fernet() -> Fernet:
    settings = get_settings()
    key = settings.encryption_key
    if not key:
        raise RuntimeError("ENCRYPTION_KEY 未配置，无法加解密敏感数据")
    return Fernet(key.encode() if isinstance(key, str) else key)


def encrypt_secret(plaintext: str) -> str:
    """加密敏感文本（如模型 API Key）。"""
    return _get_fernet().encrypt(plaintext.encode("utf-8")).decode("utf-8")


def decrypt_secret(ciphertext: str) -> str:
    """解密。密文损坏时抛出 ValueError。"""
    try:
        return _get_fernet().decrypt(ciphertext.encode("utf-8")).decode("utf-8")
    except InvalidToken as exc:
        raise ValueError("密文无效或加密密钥不匹配") from exc
