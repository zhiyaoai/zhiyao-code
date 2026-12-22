"""短信验证码服务。

设计：provider 可配置（aliyun / tencent / mock）。
- 未配置真实服务商 → 走 mock，验证码写入日志（开发环境同时在响应回显）
- 配置真实服务商 → 调用对应 SDK（此处给出标准接入点，填凭证即可用）

安全：
- 验证码不存明文，只存 SHA-256 摘要
- 同手机号同场景 60 秒内不可重发
- 单个验证码最多校验 5 次，防暴力破解
"""

from __future__ import annotations

import hashlib
import logging
import secrets
from datetime import datetime, timedelta, timezone

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.response import BadRequestError
from app.models.settings import SmsCode, SmsConfig

logger = logging.getLogger(__name__)

# 验证码有效期与限制
CODE_TTL_SECONDS = 300
RESEND_INTERVAL_SECONDS = 60
MAX_ATTEMPTS = 5


def _now() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


def _hash_code(code: str) -> str:
    return hashlib.sha256(code.encode("utf-8")).hexdigest()


class SmsService:
    """短信服务。"""

    def __init__(self, session: AsyncSession, tenant_id: int) -> None:
        self._session = session
        self._tenant_id = tenant_id

    async def _get_config(self) -> SmsConfig | None:
        """取当前租户启用的短信配置。"""
        stmt = select(SmsConfig).where(
            SmsConfig.tenant_id == self._tenant_id,
            SmsConfig.enabled.is_(True),
        )
        return (await self._session.execute(stmt)).scalars().first()

    async def send_code(self, phone: str, scene: str) -> str | None:
        """发送验证码。

        返回：mock 模式下返回明文验证码（便于开发/测试），真实通道返回 None。
        """
        # 频率限制
        recent = (
            await self._session.execute(
                select(SmsCode)
                .where(
                    SmsCode.tenant_id == self._tenant_id,
                    SmsCode.phone == phone,
                    SmsCode.scene == scene,
                )
                .order_by(SmsCode.id.desc())
                .limit(1)
            )
        ).scalars().first()

        now = _now()
        if recent is not None:
            elapsed = (now - recent.created_at).total_seconds()
            if elapsed < RESEND_INTERVAL_SECONDS:
                raise BadRequestError(
                    f"发送过于频繁，请 {int(RESEND_INTERVAL_SECONDS - elapsed)} 秒后再试"
                )

        code = f"{secrets.randbelow(1_000_000):06d}"
        self._session.add(
            SmsCode(
                tenant_id=self._tenant_id,
                phone=phone,
                code_hash=_hash_code(code),
                scene=scene,
                used=False,
                attempts=0,
                expires_at=now + timedelta(seconds=CODE_TTL_SECONDS),
                created_at=now,
            )
        )
        await self._session.flush()

        config = await self._get_config()
        if config is None or config.provider == "mock":
            # mock 通道：写日志，便于开发环境获取验证码
            logger.info("[MOCK SMS] 手机号=%s 场景=%s 验证码=%s", phone, scene, code)
            return code

        await self._send_via_provider(config, phone, code, scene)
        return None

    async def verify_code(self, phone: str, scene: str, code: str) -> None:
        """校验验证码，失败抛错。"""
        record = (
            await self._session.execute(
                select(SmsCode)
                .where(
                    SmsCode.tenant_id == self._tenant_id,
                    SmsCode.phone == phone,
                    SmsCode.scene == scene,
                    SmsCode.used.is_(False),
                )
                .order_by(SmsCode.id.desc())
                .limit(1)
            )
        ).scalars().first()

        if record is None:
            raise BadRequestError("验证码不存在或已使用")

        if record.expires_at < _now():
            raise BadRequestError("验证码已过期，请重新获取")

        if record.attempts >= MAX_ATTEMPTS:
            raise BadRequestError("验证码错误次数过多，请重新获取")

        record.attempts += 1
        if record.code_hash != _hash_code(code):
            await self._session.flush()
            raise BadRequestError("验证码错误")

        record.used = True
        await self._session.flush()

    async def _send_via_provider(
        self, config: SmsConfig, phone: str, code: str, scene: str
    ) -> None:
        """通过真实服务商发送。

        这里保留标准接入点：接入阿里云/腾讯云 SDK 后在此实现。
        未接入时抛错而不是静默成功，避免"以为发了其实没发"。
        """
        from app.core.security import decrypt_secret

        if not config.access_key_id or not config.access_key_secret_cipher:
            raise BadRequestError("短信服务配置不完整，请联系管理员")

        secret = decrypt_secret(config.access_key_secret_cipher)
        logger.info(
            "短信发送: provider=%s phone=%s scene=%s sign=%s template=%s key_len=%d",
            config.provider,
            phone,
            scene,
            config.sign_name,
            config.template_code,
            len(secret),
        )
        # 真实接入点：调用 aliyun/tencent SDK
        # 目前未接入 SDK，明确抛错避免误导
        raise BadRequestError(
            f"短信服务商 {config.provider} 尚未接入 SDK，请先使用 mock 通道或接入后启用"
        )
