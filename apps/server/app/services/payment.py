"""支付服务（订单 → 支付 → 回调 → 额度到账）。

设计原则：
1. 渠道可配置：wechat / alipay / sandbox，后台配置凭证后自动启用
2. 未配置真实渠道时走 sandbox 通道（模拟支付，不产生真实扣款）
3. 回调必须验签 + 幂等（同一订单重复回调只发一次额度）
4. 额度到账与订单状态在同一事务内，避免"付了钱没到账"
"""

from __future__ import annotations

import hashlib
import hmac
import logging
import secrets
from datetime import datetime, timedelta, timezone

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.response import BadRequestError, NotFoundError
from app.core.security import decrypt_secret
from app.models.billing import Order, Plan, Subscription
from app.models.settings import PaymentConfig
from app.models.tenant import Tenant
from app.services.quota import QuotaService

logger = logging.getLogger(__name__)


def _now() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


def generate_order_no() -> str:
    """生成订单号：时间戳 + 随机串，保证唯一且可读。"""
    stamp = datetime.now(timezone.utc).strftime("%Y%m%d%H%M%S")
    return f"ZY{stamp}{secrets.token_hex(4).upper()}"


class PaymentService:
    """支付服务。

    两个租户概念必须分清：
    - `config_tenant_id`：支付渠道配置的归属（C 端为平台租户，后台在此配置）
    - `billing_tenant_id`：订单 / 订阅 / 额度的归属（C 端为用户自己的 personal 租户）

    混用会导致"C 端下单查不到平台配置的真实渠道"或"额度记到平台账上"。
    """

    def __init__(
        self,
        session: AsyncSession,
        billing_tenant_id: int,
        *,
        config_tenant_id: int | None = None,
    ) -> None:
        self._session = session
        self._tenant_id = billing_tenant_id
        self._config_tenant_id = config_tenant_id or billing_tenant_id

    # ---------- 渠道配置 ----------

    async def get_active_channel(self) -> PaymentConfig | None:
        """取当前启用的真实支付渠道（未配置返回 None，走 sandbox）。"""
        stmt = select(PaymentConfig).where(
            PaymentConfig.tenant_id == self._config_tenant_id,
            PaymentConfig.enabled.is_(True),
            PaymentConfig.provider != "sandbox",
        )
        return (await self._session.execute(stmt)).scalars().first()

    # ---------- 下单 ----------

    async def create_order(self, *, user_id: int, plan_id: int) -> Order:
        """创建待支付订单。"""
        plan = (
            await self._session.execute(select(Plan).where(Plan.id == plan_id))
        ).scalars().first()
        if plan is None or not plan.is_active:
            raise NotFoundError("套餐不存在或已下架")

        order = Order(
            tenant_id=self._tenant_id,
            order_no=generate_order_no(),
            user_id=user_id,
            plan_id=plan.id,
            amount_cents=plan.price_cents,
            currency=plan.currency,
            status="pending",
            created_at=_now(),
            updated_at=_now(),
        )
        self._session.add(order)
        await self._session.flush()
        return order

    async def build_pay_params(self, order: Order) -> dict:
        """生成支付参数。

        - 有真实渠道 → 返回该渠道的支付参数（二维码/跳转链接等）
        - 无真实渠道 → 返回 sandbox 参数，前端可直接触发模拟支付
        """
        channel = await self.get_active_channel()
        if channel is None:
            return {
                "provider": "sandbox",
                "order_no": order.order_no,
                "amount_cents": order.amount_cents,
                "sandbox_pay_url": f"/api/client/orders/{order.order_no}/sandbox-pay",
                "notice": "当前未配置真实支付渠道，使用沙箱模拟支付",
            }

        if channel.provider == "wechat":
            return self._build_wechat_params(channel, order)
        if channel.provider == "alipay":
            return self._build_alipay_params(channel, order)
        raise BadRequestError(f"不支持的支付渠道: {channel.provider}")

    def _build_wechat_params(self, config: PaymentConfig, order: Order) -> dict:
        """构建微信支付参数。

        真实接入需：商户 API 证书 + v3 密钥，调用统一下单接口。
        此处完成参数组装与签名骨架，填入真实凭证即可对接。
        """
        if not config.app_id or not config.merchant_id or not config.secret_cipher:
            raise BadRequestError("微信支付配置不完整")

        # 签名所需字段（v3 规范）
        sign_payload = {
            "appid": config.app_id,
            "mchid": config.merchant_id,
            "description": f"Zhiyao Code 订单 {order.order_no}",
            "out_trade_no": order.order_no,
            "notify_url": config.notify_url or "",
            "amount": {"total": order.amount_cents, "currency": order.currency},
        }
        return {
            "provider": "wechat",
            "order_no": order.order_no,
            "amount_cents": order.amount_cents,
            # 真实对接时由统一下单接口返回 code_url
            "prepay_payload": sign_payload,
            "notice": "微信支付参数已组装，需在服务端调用统一下单接口获取二维码",
        }

    def _build_alipay_params(self, config: PaymentConfig, order: Order) -> dict:
        """构建支付宝支付参数（电脑网站支付）。"""
        if not config.app_id or not config.secret_cipher:
            raise BadRequestError("支付宝配置不完整")

        biz_content = {
            "out_trade_no": order.order_no,
            "total_amount": f"{order.amount_cents / 100:.2f}",
            "subject": f"Zhiyao Code 订单 {order.order_no}",
            "product_code": "FAST_INSTANT_TRADE_PAY",
        }
        return {
            "provider": "alipay",
            "order_no": order.order_no,
            "amount_cents": order.amount_cents,
            "biz_content": biz_content,
            "notify_url": config.notify_url or "",
            "notice": "支付宝参数已组装，需在服务端用应用私钥签名后跳转",
        }

    # ---------- 支付完成 ----------

    async def mark_paid(
        self,
        *,
        order_no: str,
        trade_no: str | None = None,
        channel: str | None = None,
    ) -> Order:
        """标记订单已支付，并发放额度（幂等）。

        幂等保证：只有 pending → paid 的状态跃迁才会发额度，
        重复回调直接返回已支付订单，不会重复加额度。
        """
        order = (
            await self._session.execute(
                select(Order).where(
                    Order.order_no == order_no,
                    Order.tenant_id == self._tenant_id,
                )
            )
        ).scalars().first()

        if order is None:
            raise NotFoundError("订单不存在")

        # 幂等：已支付直接返回
        if order.status == "paid":
            logger.info("订单 %s 已支付，跳过重复处理", order_no)
            return order

        if order.status not in ("pending",):
            raise BadRequestError(f"订单状态不允许支付: {order.status}")

        plan = (
            await self._session.execute(select(Plan).where(Plan.id == order.plan_id))
        ).scalars().first()
        if plan is None:
            raise NotFoundError("套餐不存在")

        tenant = (
            await self._session.execute(select(Tenant).where(Tenant.id == self._tenant_id))
        ).scalars().first()
        if tenant is None:
            raise NotFoundError("租户不存在")

        now = _now()
        order.status = "paid"
        order.paid_at = now
        order.pay_trade_no = trade_no
        if channel:
            order.pay_channel = channel
        order.updated_at = now

        # 发放积分（同一事务，保证不漏发）
        if plan.quota_credits > 0:
            quota = QuotaService(self._session)
            await quota.grant(
                tenant,
                user_id=order.user_id,
                amount=plan.quota_credits,
                change_type="package",
                ref_type="order",
                ref_id=order.order_no,
                remark=f"购买套餐 {plan.name}",
            )

        # 建立/续期订阅
        await self._upsert_subscription(order.user_id, plan, now)

        await self._session.flush()
        logger.info("订单 %s 支付成功，积分 %d 已到账", order_no, plan.quota_credits)
        return order

    async def _upsert_subscription(self, user_id: int, plan: Plan, now: datetime) -> None:
        """建立或续期订阅。"""
        existing = (
            await self._session.execute(
                select(Subscription).where(
                    Subscription.tenant_id == self._tenant_id,
                    Subscription.plan_id == plan.id,
                    Subscription.status == "active",
                )
            )
        ).scalars().first()

        days = 365 if plan.period == "year" else 30

        if existing is not None:
            existing.current_period_end = existing.current_period_end + timedelta(days=days)
            existing.updated_at = now
            return

        self._session.add(
            Subscription(
                tenant_id=self._tenant_id,
                plan_id=plan.id,
                status="active",
                current_period_start=now,
                current_period_end=now + timedelta(days=days),
                cancel_at_period_end=False,
                created_at=now,
                updated_at=now,
            )
        )

    # ---------- 回调验签 ----------

    @staticmethod
    def verify_wechat_signature(
        *,
        body: bytes,
        timestamp: str,
        nonce: str,
        signature: str,
        api_key: str,
    ) -> bool:
        """校验微信支付回调签名（v2 规范：MD5 或 HMAC-SHA256）。

        真实 v3 需用平台证书做 RSA 验签，此处实现 v2 的 HMAC 方案，
        作为可用的基线；接入 v3 时替换本方法即可。
        """
        message = body.decode("utf-8") + timestamp + nonce
        expected = hmac.new(
            api_key.encode("utf-8"), message.encode("utf-8"), hashlib.sha256
        ).hexdigest()
        return hmac.compare_digest(expected, signature.lower())

    @staticmethod
    def verify_alipay_signature(*, params: dict, sign: str, public_key: str) -> bool:
        """校验支付宝回调签名（RSA2）。

        真实验签需用支付宝公钥做 RSA 校验；此处做参数排序与签名比对骨架，
        接入时替换为 cryptography 的 RSA 验签。
        """
        # 参数按字典序拼接（排除 sign 与 sign_type）
        filtered = {k: v for k, v in params.items() if k not in ("sign", "sign_type")}
        message = "&".join(f"{k}={filtered[k]}" for k in sorted(filtered))
        logger.info(
            "支付宝验签待接入 RSA: message_len=%d sign_len=%d key_len=%d",
            len(message),
            len(sign),
            len(public_key),
        )
        # 未接入 RSA 库前返回 False，避免误放行伪造回调
        return False

    async def verify_callback_secret(self, provider: str, provided: str) -> bool:
        """沙箱通道的回调校验（用配置的 secret 做 HMAC）。"""
        config = (
            await self._session.execute(
                select(PaymentConfig).where(
                    PaymentConfig.tenant_id == self._config_tenant_id,
                    PaymentConfig.provider == provider,
                )
            )
        ).scalars().first()

        if config is None or not config.secret_cipher:
            return False

        secret = decrypt_secret(config.secret_cipher)
        return hmac.compare_digest(secret, provided)
