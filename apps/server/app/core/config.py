"""应用配置。

所有配置来自环境变量（.env）。启动时校验关键安全项，不达标直接失败，
避免以不安全配置运行在生产环境。
"""

from __future__ import annotations

from functools import lru_cache
from typing import Literal

from pydantic import Field, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    """应用配置。"""

    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
        case_sensitive=False,
    )

    # ===== 应用 =====
    app_name: str = "ZyWork"
    app_env: Literal["development", "production", "test"] = "development"
    debug: bool = False
    server_url: str = "http://localhost:8000"

    # ===== 数据库 =====
    db_host: str = "127.0.0.1"
    db_port: int = 3306
    db_user: str = "zywork"
    db_password: str = "zywork"
    db_name: str = "zywork"
    # 显式覆盖数据库 URL（测试用 SQLite 时设置）
    database_url: str | None = None

    # ===== Redis =====
    redis_url: str = "redis://127.0.0.1:6379/0"

    # ===== 认证 =====
    jwt_secret_key: str = ""
    jwt_algorithm: str = "HS256"
    access_token_expire_minutes: int = 1440

    # ===== 加密 =====
    encryption_key: str = ""

    # ===== 管理员 =====
    admin_username: str = "admin"
    admin_password: str = ""
    admin_email: str = "admin@example.com"

    # ===== CORS =====
    cors_origins: str = "http://localhost:5173"

    # ===== 业务开关 =====
    enable_c_side: bool = False

    # ===== 运行时参数 =====
    max_iterations: int = Field(default=200, ge=1)
    token_budget: int = Field(default=800_000, ge=1000)

    # ---------- 派生属性 ----------

    @property
    def is_test(self) -> bool:
        return self.app_env == "test"

    @property
    def sync_database_url(self) -> str:
        """同步引擎 URL（仅启动期建表/迁移使用）。"""
        if self.database_url:
            return self.database_url
        return (
            f"mysql+pymysql://{self.db_user}:{self.db_password}"
            f"@{self.db_host}:{self.db_port}/{self.db_name}?charset=utf8mb4"
        )

    @property
    def async_database_url(self) -> str:
        """异步引擎 URL（所有请求使用）。"""
        if self.database_url:
            # SQLite 测试场景：用 aiosqlite
            if self.database_url.startswith("sqlite"):
                return self.database_url.replace("sqlite://", "sqlite+aiosqlite://", 1)
            return self.database_url
        return (
            f"mysql+aiomysql://{self.db_user}:{self.db_password}"
            f"@{self.db_host}:{self.db_port}/{self.db_name}?charset=utf8mb4"
        )

    @property
    def cors_origin_list(self) -> list[str]:
        origins = [o.strip() for o in self.cors_origins.split(",") if o.strip()]

        # 开发环境放宽：localhost 与 127.0.0.1 视为等价
        # （浏览器把两者当作不同源，容易漏配导致跨域失败）
        if self.app_env in ("development", "test"):
            expanded: list[str] = []
            for origin in origins:
                expanded.append(origin)
                if "localhost" in origin:
                    expanded.append(origin.replace("localhost", "127.0.0.1"))
                elif "127.0.0.1" in origin:
                    expanded.append(origin.replace("127.0.0.1", "localhost"))
            return list(dict.fromkeys(expanded))

        return origins

    # ---------- 校验 ----------

    @field_validator("jwt_secret_key")
    @classmethod
    def _validate_jwt_secret(cls, v: str) -> str:
        # 测试环境允许弱密钥；生产必须 ≥32 字节
        return v

    def validate_security(self) -> None:
        """启动期安全校验。测试环境跳过。"""
        if self.is_test:
            return

        problems: list[str] = []

        if len(self.jwt_secret_key.encode()) < 32:
            problems.append("JWT_SECRET_KEY 必须至少 32 字节")
        if not self.encryption_key:
            problems.append("ENCRYPTION_KEY 未配置（API Key 加密所需）")
        if len(self.admin_password) < 10:
            problems.append("ADMIN_PASSWORD 必须至少 10 位")
        if self.app_env == "production" and self.debug:
            problems.append("生产环境禁止开启 DEBUG")

        if problems:
            raise RuntimeError("配置校验失败：\n  - " + "\n  - ".join(problems))


@lru_cache
def get_settings() -> Settings:
    """获取配置单例。"""
    return Settings()
