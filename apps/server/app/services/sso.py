"""SSO / LDAP 认证服务。

设计：配置化，未启用时走本地密码登录（不破坏现有流程）。
- LDAP：标准 bind 流程（服务账号查询 DN → 用户 DN 重新 bind）
- OIDC：授权码流程

安全：
- bind 密码与 client_secret 加密存储
- 认证成功仍签发本系统 JWT，不依赖外部会话
"""

from __future__ import annotations

import base64
import json
import logging
from urllib.parse import urlencode

import httpx
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.response import BadRequestError
from app.core.security import decrypt_secret
from app.models.settings import SsoConfig

logger = logging.getLogger(__name__)


class SsoService:
    """SSO 认证服务。"""

    def __init__(self, session: AsyncSession, tenant_id: int) -> None:
        self._session = session
        self._tenant_id = tenant_id

    async def get_config(self, sso_type: str) -> SsoConfig | None:
        stmt = select(SsoConfig).where(
            SsoConfig.tenant_id == self._tenant_id,
            SsoConfig.type == sso_type,
            SsoConfig.enabled.is_(True),
        )
        return (await self._session.execute(stmt)).scalars().first()

    async def list_enabled(self) -> list[dict]:
        """列出已启用的 SSO 方式（供登录页展示）。"""
        stmt = select(SsoConfig).where(
            SsoConfig.tenant_id == self._tenant_id,
            SsoConfig.enabled.is_(True),
        )
        configs = list((await self._session.execute(stmt)).scalars().all())
        return [
            {
                "type": c.type,
                # 只暴露非敏感字段
                "display_name": c.config.get("display_name", c.type.upper()),
                "authorize_url": c.config.get("authorize_url"),
            }
            for c in configs
        ]

    async def authenticate_ldap(self, username: str, password: str) -> dict | None:
        """LDAP 认证。

        流程：
        1. 用服务账号 bind，按 username 查用户 DN
        2. 用用户 DN + password 再次 bind 验证密码
        3. 返回用户属性（mail / displayName）

        未安装 ldap3 或未配置时明确报错，不静默失败。
        """
        config = await self.get_config("ldap")
        if config is None:
            raise BadRequestError("LDAP 未启用")

        server_url = config.config.get("server_url")
        base_dn = config.config.get("base_dn")
        bind_dn = config.config.get("bind_dn")
        user_filter = config.config.get("user_filter", "(uid={username})")

        if not server_url or not base_dn or not bind_dn:
            raise BadRequestError("LDAP 配置不完整")
        if not config.secret_cipher:
            raise BadRequestError("LDAP 绑定密码未配置")

        bind_password = decrypt_secret(config.secret_cipher)

        try:
            from ldap3 import ALL, Connection, Server  # type: ignore[import-not-found]
        except ImportError as exc:
            raise BadRequestError(
                "LDAP 支持未安装（需 pip install ldap3），请联系管理员"
            ) from exc

        server = Server(server_url, get_info=ALL)
        try:
            with Connection(server, user=bind_dn, password=bind_password, auto_bind=True) as conn:
                search_filter = user_filter.format(username=username)
                conn.search(base_dn, search_filter, attributes=["mail", "displayName", "cn"])
                if not conn.entries:
                    return None

                entry = conn.entries[0]
                user_dn = entry.entry_dn
                attrs = {
                    "email": str(entry.mail) if hasattr(entry, "mail") else None,
                    "display_name": (
                        str(entry.displayName)
                        if hasattr(entry, "displayName")
                        else str(entry.cn)
                    ),
                }

            # 用用户 DN 验证密码
            with Connection(server, user=user_dn, password=password, auto_bind=True):
                logger.info("LDAP 认证成功: %s", username)
                return attrs
        except Exception as exc:  # noqa: BLE001
            logger.warning("LDAP 认证失败: %s", exc)
            return None

    async def build_oidc_authorize_url(self, redirect_uri: str, state: str) -> str:
        """构建 OIDC 授权跳转 URL。"""
        config = await self.get_config("oidc")
        if config is None:
            raise BadRequestError("OIDC 未启用")

        authorize_url = config.config.get("authorize_url")
        client_id = config.config.get("client_id")
        scope = config.config.get("scope", "openid profile email")

        if not authorize_url or not client_id:
            raise BadRequestError("OIDC 配置不完整")

        params = {
            "response_type": "code",
            "client_id": client_id,
            "redirect_uri": redirect_uri,
            "scope": scope,
            "state": state,
        }
        return f"{authorize_url}?{urlencode(params)}"

    async def exchange_oidc_code(self, code: str, redirect_uri: str) -> dict:
        """用授权码换取用户信息。"""
        config = await self.get_config("oidc")
        if config is None:
            raise BadRequestError("OIDC 未启用")

        token_url = config.config.get("token_url")
        userinfo_url = config.config.get("userinfo_url")
        client_id = config.config.get("client_id")

        if not token_url or not client_id or not config.secret_cipher:
            raise BadRequestError("OIDC 配置不完整")

        client_secret = decrypt_secret(config.secret_cipher)

        async with httpx.AsyncClient(timeout=15.0) as client:
            token_resp = await client.post(
                token_url,
                data={
                    "grant_type": "authorization_code",
                    "code": code,
                    "redirect_uri": redirect_uri,
                    "client_id": client_id,
                    "client_secret": client_secret,
                },
            )
            if token_resp.status_code >= 400:
                raise BadRequestError(f"OIDC 换取令牌失败: {token_resp.status_code}")

            token_data = token_resp.json()
            access_token = token_data.get("access_token")
            if not access_token:
                raise BadRequestError("OIDC 未返回 access_token")

            # 解析 id_token 载荷（未验签，生产需校验签名）
            claims: dict = {}
            id_token = token_data.get("id_token")
            if id_token:
                try:
                    payload_b64 = id_token.split(".")[1]
                    padded = payload_b64 + "=" * (-len(payload_b64) % 4)
                    claims = json.loads(base64.urlsafe_b64decode(padded))
                except Exception:  # noqa: BLE001
                    logger.warning("id_token 解析失败，回退到 userinfo")

            if userinfo_url:
                info_resp = await client.get(
                    userinfo_url, headers={"Authorization": f"Bearer {access_token}"}
                )
                if info_resp.status_code < 400:
                    claims.update(info_resp.json())

        return claims
