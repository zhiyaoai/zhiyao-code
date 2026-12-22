"""管理端：系统设置（支付 / 短信 / SSO 配置化）。

对应 docs/01-PRD.md §4.2「工作区管理 / 平台运营」两个分区。

安全红线：secret 字段加密存储，读取接口只返回「是否已配置」，
永不返回明文，也不返回密文。
"""

from __future__ import annotations

from datetime import datetime, timezone

from fastapi import APIRouter
from sqlalchemy import select

from app.api.deps import CurrentTenantSession, PlatformAdminContext
from app.core.response import NotFoundError, ok
from app.core.security import encrypt_secret
from app.models.settings import PaymentConfig, SmsConfig, SsoConfig
from app.schemas.settings import (
    PaymentConfigRequest,
    SmsConfigRequest,
    SsoConfigRequest,
)

router = APIRouter(tags=["admin-settings"])


def _now() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


# ==================== 支付渠道 ====================


def _payment_dict(c: PaymentConfig) -> dict:
    """支付配置对外表示（不含任何密钥）。"""
    return {
        "provider": c.provider,
        "enabled": c.enabled,
        "app_id": c.app_id,
        "merchant_id": c.merchant_id,
        "notify_url": c.notify_url,
        "extra": c.extra,
        "secret_configured": bool(c.secret_cipher),
    }


@router.get("/settings/payment")
async def list_payment_configs(
    ts: CurrentTenantSession,
    _ctx: PlatformAdminContext,
) -> dict:
    """支付渠道配置列表。平台管理员专属。"""
    configs = await ts.scalars(select(PaymentConfig).order_by(PaymentConfig.id))
    active = [c for c in configs if c.enabled and c.provider != "sandbox"]

    return ok(
        {
            "items": [_payment_dict(c) for c in configs],
            "mode": "live" if active else "sandbox",
        }
    )


@router.put("/settings/payment/{provider}")
async def upsert_payment_config(
    provider: str,
    payload: PaymentConfigRequest,
    ts: CurrentTenantSession,
    _ctx: PlatformAdminContext,
) -> dict:
    """新增或更新支付渠道配置。

    secret 传空字符串表示「不修改已存的密钥」。
    """
    if provider not in ("wechat", "alipay", "sandbox"):
        raise NotFoundError(f"不支持的支付渠道: {provider}")

    config = await ts.scalar_one_or_none(
        select(PaymentConfig).where(PaymentConfig.provider == provider)
    )

    now = _now()
    if config is None:
        config = PaymentConfig(
            provider=provider,
            enabled=payload.enabled,
            app_id=payload.app_id,
            merchant_id=payload.merchant_id,
            notify_url=payload.notify_url,
            extra=payload.extra,
            updated_at=now,
        )
        ts.add(config)
    else:
        config.enabled = payload.enabled
        config.app_id = payload.app_id
        config.merchant_id = payload.merchant_id
        config.notify_url = payload.notify_url
        config.extra = payload.extra
        config.updated_at = now

    # 只有传了非空 secret 才更新，避免编辑其他字段时把密钥清空
    if payload.secret:
        config.secret_cipher = encrypt_secret(payload.secret)

    await ts.commit()
    return ok(_payment_dict(config))


# ==================== 短信 ====================


def _sms_dict(c: SmsConfig) -> dict:
    return {
        "provider": c.provider,
        "enabled": c.enabled,
        "access_key_id": c.access_key_id,
        "sign_name": c.sign_name,
        "template_code": c.template_code,
        "secret_configured": bool(c.access_key_secret_cipher),
    }


@router.get("/settings/sms")
async def list_sms_configs(
    ts: CurrentTenantSession,
    _ctx: PlatformAdminContext,
) -> dict:
    """短信配置列表。平台管理员专属。"""
    configs = await ts.scalars(select(SmsConfig).order_by(SmsConfig.id))
    active = [c for c in configs if c.enabled and c.provider != "mock"]
    return ok(
        {
            "items": [_sms_dict(c) for c in configs],
            "mode": "live" if active else "mock",
        }
    )


@router.put("/settings/sms/{provider}")
async def upsert_sms_config(
    provider: str,
    payload: SmsConfigRequest,
    ts: CurrentTenantSession,
    _ctx: PlatformAdminContext,
) -> dict:
    """新增或更新短信配置。"""
    if provider not in ("aliyun", "tencent", "mock"):
        raise NotFoundError(f"不支持的短信服务商: {provider}")

    config = await ts.scalar_one_or_none(
        select(SmsConfig).where(SmsConfig.provider == provider)
    )

    now = _now()
    if config is None:
        config = SmsConfig(
            provider=provider,
            enabled=payload.enabled,
            access_key_id=payload.access_key_id,
            sign_name=payload.sign_name,
            template_code=payload.template_code,
            updated_at=now,
        )
        ts.add(config)
    else:
        config.enabled = payload.enabled
        config.access_key_id = payload.access_key_id
        config.sign_name = payload.sign_name
        config.template_code = payload.template_code
        config.updated_at = now

    if payload.access_key_secret:
        config.access_key_secret_cipher = encrypt_secret(payload.access_key_secret)

    await ts.commit()
    return ok(_sms_dict(config))


# ==================== SSO ====================


def _sso_dict(c: SsoConfig) -> dict:
    """SSO 配置对外表示（config 内已排除 secret）。"""
    safe_config = {k: v for k, v in (c.config or {}).items() if "secret" not in k.lower()}
    return {
        "type": c.type,
        "enabled": c.enabled,
        "config": safe_config,
        "secret_configured": bool(c.secret_cipher),
    }


@router.get("/settings/sso")
async def list_sso_configs(
    ts: CurrentTenantSession,
    _ctx: PlatformAdminContext,
) -> dict:
    """SSO 配置列表。平台管理员专属。"""
    configs = await ts.scalars(select(SsoConfig).order_by(SsoConfig.id))
    return ok({"items": [_sso_dict(c) for c in configs]})


@router.put("/settings/sso/{sso_type}")
async def upsert_sso_config(
    sso_type: str,
    payload: SsoConfigRequest,
    ts: CurrentTenantSession,
    _ctx: PlatformAdminContext,
) -> dict:
    """新增或更新 SSO 配置。"""
    if sso_type not in ("ldap", "oidc"):
        raise NotFoundError(f"不支持的 SSO 类型: {sso_type}")

    config = await ts.scalar_one_or_none(
        select(SsoConfig).where(SsoConfig.type == sso_type)
    )

    now = _now()
    if config is None:
        config = SsoConfig(
            type=sso_type,
            enabled=payload.enabled,
            config=payload.config,
            updated_at=now,
        )
        ts.add(config)
    else:
        config.enabled = payload.enabled
        config.config = payload.config
        config.updated_at = now

    if payload.secret:
        config.secret_cipher = encrypt_secret(payload.secret)

    await ts.commit()
    return ok(_sso_dict(config))
