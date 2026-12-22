"""设备授权码服务（RFC 8628：OAuth 2.0 Device Authorization Grant）。

用途：桌面端 / CLI 这类**无法内嵌完整登录界面**的客户端，
让用户在任意浏览器里完成登录与确认，客户端只负责轮询拿令牌。

为什么不直接用「本地回环回调」（RFC 8252）：
- 桌面端要在本地起一个 HTTP 服务接收回调，需要占用端口，
  与本项目「端口冲突频繁」的现状（5173 被占用）叠加后更不可靠
- 设备码只需要用户复制一个短码，没有端口、防火墙、回调地址白名单问题
- 同一套接口可直接给 CLI 复用

安全设计：
- device_code 只存 SHA-256 摘要，库泄露也无法冒用
- user_code 用易读字符集（去掉 0/O/1/I/L），有效期短（默认 10 分钟）
- 轮询频率低于 interval 时返回 slow_down（RFC 8628 §3.5）
"""

from __future__ import annotations

import hashlib
import secrets
from datetime import datetime, timedelta, timezone

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.response import BadRequestError, NotFoundError
from app.models.tenant import DeviceCode, DeviceCodeStatus

# 用户输入码的字符集：去掉 0/O、1/I/L 这些易混字符
USER_CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXZ23456789"
USER_CODE_LENGTH = 8
# 有效期与轮询间隔
DEVICE_CODE_EXPIRE_MINUTES = 10
DEFAULT_POLL_INTERVAL = 5
# user_code 输错次数保护：由调用方（接口层）配合限流中间件完成，
# 这里只负责生成与校验，不引入额外计数表。


def _hash(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def _now() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


def _format_user_code(raw: str) -> str:
    """把 8 位随机串排成 XXXX-XXXX，便于用户朗读与输入。"""
    half = USER_CODE_LENGTH // 2
    return f"{raw[:half]}-{raw[half:]}"


def _normalize_user_code(value: str) -> str:
    """归一化用户输入：去空格、转大写、补回连字符。"""
    cleaned = "".join(ch for ch in value.upper() if ch.isalnum())
    if len(cleaned) != USER_CODE_LENGTH:
        return value.strip().upper()
    return _format_user_code(cleaned)


class DeviceCodeService:
    """设备授权码的签发、查询与状态流转。"""

    def __init__(self, session: AsyncSession) -> None:
        self._session = session

    async def issue(
        self,
        *,
        client_name: str = "",
        ip: str | None = None,
        user_agent: str | None = None,
    ) -> tuple[str, DeviceCode]:
        """签发一组新的授权码。

        返回 `(device_code 明文, 记录)`——明文只在此刻存在一次，
        落库的是哈希，之后任何查询都无法还原。
        """
        device_code = secrets.token_urlsafe(32)
        # 生成不重复的 user_code（碰撞概率极低，仍做一次重试）
        for _ in range(5):
            raw = "".join(secrets.choice(USER_CODE_ALPHABET) for _ in range(USER_CODE_LENGTH))
            user_code = _format_user_code(raw)
            exists = (
                await self._session.execute(
                    select(DeviceCode.id).where(DeviceCode.user_code == user_code)
                )
            ).first()
            if exists is None:
                break
        else:  # pragma: no cover - 理论上不可达
            raise BadRequestError("授权码生成失败，请重试")

        record = DeviceCode(
            device_code_hash=_hash(device_code),
            user_code=user_code,
            status=DeviceCodeStatus.PENDING,
            client_name=client_name[:100],
            ip=ip,
            user_agent=(user_agent or "")[:255] or None,
            interval_seconds=DEFAULT_POLL_INTERVAL,
            expires_at=_now() + timedelta(minutes=DEVICE_CODE_EXPIRE_MINUTES),
        )
        self._session.add(record)
        await self._session.commit()
        await self._session.refresh(record)
        return device_code, record

    async def get_by_user_code(self, user_code: str) -> DeviceCode:
        """按用户输入码查询（用于浏览器授权页展示信息）。"""
        normalized = _normalize_user_code(user_code)
        record = (
            await self._session.execute(
                select(DeviceCode).where(DeviceCode.user_code == normalized)
            )
        ).scalars().first()
        if record is None:
            raise NotFoundError("授权码无效或已过期")
        return record

    async def get_by_device_code(self, device_code: str) -> DeviceCode | None:
        """按 device_code 明文反查（客户端轮询用）。"""
        return (
            await self._session.execute(
                select(DeviceCode).where(DeviceCode.device_code_hash == _hash(device_code))
            )
        ).scalars().first()

    async def approve(self, record: DeviceCode, *, user_id: int, tenant_id: int) -> None:
        """用户在浏览器里确认授权。"""
        self._assert_pending(record)
        record.status = DeviceCodeStatus.APPROVED
        record.user_id = user_id
        record.tenant_id = tenant_id
        record.approved_at = _now()
        await self._session.commit()

    async def deny(self, record: DeviceCode) -> None:
        """用户在浏览器里拒绝授权。"""
        self._assert_pending(record)
        record.status = DeviceCodeStatus.DENIED
        await self._session.commit()

    async def consume(self, record: DeviceCode) -> None:
        """客户端成功换取令牌后标记已用，防止重放。"""
        record.status = DeviceCodeStatus.CONSUMED
        record.consumed_at = _now()
        await self._session.commit()

    async def touch_poll(self, record: DeviceCode) -> bool:
        """记录一次轮询，返回是否需要 slow_down。

        轮询间隔小于签发时给出的 interval 时，要求客户端放慢
        （RFC 8628 §3.5：每次 slow_down 建议间隔 +5 秒）。
        """
        now = _now()
        too_fast = False
        if record.last_polled_at is not None:
            elapsed = (now - record.last_polled_at).total_seconds()
            if elapsed < record.interval_seconds:
                too_fast = True
                record.interval_seconds += 5
        record.last_polled_at = now
        await self._session.commit()
        return too_fast

    @staticmethod
    def is_expired(record: DeviceCode) -> bool:
        return record.expires_at <= _now()

    @staticmethod
    def _assert_pending(record: DeviceCode) -> None:
        if record.status != DeviceCodeStatus.PENDING:
            raise BadRequestError("该授权码已被处理，请重新发起登录")
        if DeviceCodeService.is_expired(record):
            raise BadRequestError("授权码已过期，请重新发起登录")
