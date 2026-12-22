"""数据库初始化：建表 + 种子数据。

设计取舍（docs/03-数据模型.md §6）：
- 不使用 Alembic，改用显式版本号的轻量迁移表
- 种子数据幂等，可重复执行
"""

from __future__ import annotations

import logging
from datetime import datetime, timezone

from sqlalchemy import inspect, select, text

from app.core.config import get_settings
from app.core.database import Base, SyncSessionLocal, sync_engine
from app.core.security import hash_password
from app.models import (  # noqa: F401  确保所有模型注册到 metadata
    Tenant,
    TenantStatus,
    TenantType,
    User,
    UserRole,
)

logger = logging.getLogger(__name__)

# 迁移版本记录表
MIGRATION_TABLE = "schema_migrations"


def create_tables() -> None:
    """创建所有缺失的表。"""
    Base.metadata.create_all(bind=sync_engine)
    logger.info("数据表已就绪（%d 张）", len(Base.metadata.tables))


def ensure_migration_table() -> None:
    """确保迁移版本表存在。

    注意：不同数据库的自增语法不同（MySQL 用 AUTO_INCREMENT，SQLite 用 AUTOINCREMENT），
    因此这里用 SQLAlchemy 的 Table 定义建表，由方言自动适配。
    """
    from sqlalchemy import Column, DateTime, MetaData, String, Table
    from app.models.tenant import BigIntPK

    metadata = MetaData()
    table = Table(
        MIGRATION_TABLE,
        metadata,
        Column("id", BigIntPK, primary_key=True, autoincrement=True),
        Column("version", String(50), nullable=False, unique=True),
        Column("applied_at", DateTime, nullable=False),
    )
    metadata.create_all(bind=sync_engine, tables=[table])


def get_applied_versions() -> set[str]:
    """已执行的迁移版本。"""
    with sync_engine.connect() as conn:
        rows = conn.execute(text(f"SELECT version FROM {MIGRATION_TABLE}")).fetchall()
    return {row[0] for row in rows}


def mark_version(version: str) -> None:
    """记录迁移版本。"""
    with sync_engine.begin() as conn:
        conn.execute(
            text(f"INSERT INTO {MIGRATION_TABLE} (version, applied_at) VALUES (:v, :t)"),
            {"v": version, "t": datetime.now(timezone.utc).replace(tzinfo=None)},
        )


def seed_admin() -> None:
    """创建默认租户与管理员（幂等）。"""
    settings = get_settings()

    with SyncSessionLocal() as db:
        tenant = db.execute(select(Tenant).where(Tenant.slug == "default")).scalars().first()
        if tenant is None:
            now = datetime.now(timezone.utc).replace(tzinfo=None)
            tenant = Tenant(
                name="默认团队",
                slug="default",
                type=TenantType.TEAM,
                status=TenantStatus.ACTIVE,
                license_type="standard",
                created_at=now,
                updated_at=now,
            )
            db.add(tenant)
            db.flush()
            logger.info("已创建默认租户: %s", tenant.slug)

        admin = (
            db.execute(
                select(User).where(
                    User.tenant_id == tenant.id, User.username == settings.admin_username
                )
            )
            .scalars()
            .first()
        )
        if admin is None:
            now = datetime.now(timezone.utc).replace(tzinfo=None)
            admin = User(
                tenant_id=tenant.id,
                username=settings.admin_username,
                email=settings.admin_email,
                password_hash=hash_password(settings.admin_password or "admin-change-me"),
                display_name="管理员",
                role=UserRole.OWNER,
                status="active",
                is_platform_admin=True,
                quota_monthly=0,
                created_at=now,
                updated_at=now,
            )
            db.add(admin)
            logger.info("已创建管理员: %s", admin.username)

        _seed_default_model(db, tenant)
        _seed_plans(db)

        db.commit()


def _seed_plans(db) -> None:
    """创建默认套餐（幂等）。

    套餐是平台级配置（无 tenant_id），按积分面值定价。
    """
    from app.models.billing import Plan

    existing = db.execute(select(Plan.id)).first()
    if existing is not None:
        return

    now = datetime.now(timezone.utc).replace(tzinfo=None)
    plans = [
        Plan(
            code="free",
            name="免费体验",
            price_cents=0,
            currency="CNY",
            period="once",
            quota_credits=500,
            features={"desc": "注册即送，无需付费", "support": "社区支持"},
            is_active=True,
            sort_order=0,
            created_at=now,
            updated_at=now,
        ),
        Plan(
            code="pro_month",
            name="专业版 · 月付",
            price_cents=4900,
            currency="CNY",
            period="month",
            quota_credits=20_000,
            features={"desc": "适合个人开发者日常使用", "support": "邮件支持"},
            is_active=True,
            sort_order=1,
            created_at=now,
            updated_at=now,
        ),
        Plan(
            code="pro_year",
            name="专业版 · 年付",
            price_cents=49900,
            currency="CNY",
            period="year",
            quota_credits=240_000,
            features={"desc": "年付立省 15%", "support": "优先支持"},
            is_active=True,
            sort_order=2,
            created_at=now,
            updated_at=now,
        ),
        Plan(
            code="team_month",
            name="团队版 · 月付",
            price_cents=19900,
            currency="CNY",
            period="month",
            quota_credits=100_000,
            features={"desc": "超大积分包，适合重度使用", "support": "专属客户成功"},
            is_active=True,
            sort_order=3,
            created_at=now,
            updated_at=now,
        ),
    ]
    for plan in plans:
        db.add(plan)
    logger.info("已创建 %d 个默认套餐", len(plans))


def _seed_default_model(db, tenant) -> None:
    """创建默认模型配置（幂等）。

    优先使用环境变量 DEFAULT_MODEL_* 配置；未配置时创建一个占位模型，
    保证客户端登录后能看到至少一个可选模型（用户需在管理后台补 Key）。
    """
    from app.models.model_config import ModelConfig

    existing = (
        db.execute(
            select(ModelConfig).where(
                ModelConfig.tenant_id == tenant.id, ModelConfig.is_default.is_(True)
            )
        )
        .scalars()
        .first()
    )
    if existing is not None:
        return

    import os

    now = datetime.now(timezone.utc).replace(tzinfo=None)
    model = ModelConfig(
        tenant_id=tenant.id,
        name=os.environ.get("DEFAULT_MODEL_NAME", "DeepSeek Chat"),
        provider=os.environ.get("DEFAULT_MODEL_PROVIDER", "deepseek"),
        protocol=os.environ.get("DEFAULT_MODEL_PROTOCOL", "openai"),
        model_name=os.environ.get("DEFAULT_MODEL_ID", "deepseek-chat"),
        base_url=os.environ.get("DEFAULT_MODEL_BASE_URL", "https://api.deepseek.com/v1"),
        capabilities={"fc": True, "vision": False, "thinking": False},
        max_tokens=8192,
        temperature=70,
        context_window=64000,
        credit_multiplier=100,
        is_default=True,
        status="active",
        created_at=now,
        updated_at=now,
    )
    db.add(model)
    logger.info("已创建默认模型: %s", model.name)


def table_exists(name: str) -> bool:
    """判断表是否存在。"""
    return inspect(sync_engine).has_table(name)


def _column_exists(table: str, column: str) -> bool:
    """判断列是否存在（用于幂等迁移）。"""
    if not table_exists(table):
        return False
    cols = inspect(sync_engine).get_columns(table)
    return any(c["name"] == column for c in cols)


def _apply_migrations() -> None:
    """轻量迁移：补列 / 改列。

    为什么不引入 Alembic：本项目只在 SQLite(dev) 与 MySQL(prod) 两种库上跑，
    迁移需求集中在「加字段」，用显式的幂等检查即可，成本远低于维护迁移树。

    每个迁移都必须幂等：先检查现状再动手，重复执行不报错。
    """
    applied = get_applied_versions()

    # --- v2024_users_last_credit_grant：月度免费积分需要记录上次发放时间 ---
    if "v20241201_users_last_credit_grant" not in applied:
        if table_exists("users") and not _column_exists("users", "last_credit_grant_at"):
            with sync_engine.begin() as conn:
                conn.execute(text("ALTER TABLE users ADD COLUMN last_credit_grant_at DATETIME"))
            logger.info("迁移：users.last_credit_grant_at 已添加")
        mark_version("v20241201_users_last_credit_grant")

    # --- v20241201_ledger_user_required：账本从租户维度改为用户维度 ---
    # quota_ledger.user_id 原来是 nullable，按用户记账后必须有值。
    # 历史数据里 user_id 为 NULL 的流水（旧的租户级调整）无法归属到人，
    # 迁移时补成该租户的第一个用户，保证「余额 = 最后一条 balance_after」仍可计算。
    if "v20241201_ledger_user_required" not in applied:
        if table_exists("quota_ledger") and table_exists("users"):
            with sync_engine.begin() as conn:
                conn.execute(
                    text(
                        "UPDATE quota_ledger SET user_id = ("
                        "  SELECT MIN(u.id) FROM users u WHERE u.tenant_id = quota_ledger.tenant_id"
                        ") WHERE user_id IS NULL"
                    )
                )
            logger.info("迁移：quota_ledger 中 user_id 为空的流水已回填")
        mark_version("v20241201_ledger_user_required")

    # --- v20241202_plan_quota_credits：套餐积分单位从 token 改为积分 ---
    # 旧列 quota_tokens 存的是 token 数（如 20_000_000），新列 quota_credits
    # 存积分（1 积分 = 1000 token）。直接改名会让老数据「2000 万积分」到账，
    # 因此新建列 + 按 1000:1 换算搬数据 + 删除旧列。
    if "v20241202_plan_quota_credits" not in applied:
        if table_exists("plans") and not _column_exists("plans", "quota_credits"):
            with sync_engine.begin() as conn:
                conn.execute(
                    text("ALTER TABLE plans ADD COLUMN quota_credits BIGINT NOT NULL DEFAULT 0")
                )
                if _column_exists("plans", "quota_tokens"):
                    # 向上取整，避免小额套餐换算成 0
                    #
                    # 注意 CAST 的目标类型各库不同：SQLite 用 INTEGER，
                    # MySQL 用 SIGNED（MySQL 不认 INTEGER 作为 CAST 目标，
                    # 会直接报语法错误导致启动失败）。
                    cast_type = "SIGNED" if sync_engine.dialect.name == "mysql" else "INTEGER"
                    conn.execute(
                        text(
                            "UPDATE plans SET quota_credits = "
                            f"CAST((quota_tokens + 999) / 1000 AS {cast_type})"
                        )
                    )
            logger.info("迁移：plans.quota_credits 已添加并按 1000:1 换算")
        mark_version("v20241202_plan_quota_credits")

    # --- v20241202_drop_legacy_quota_fields：删除双轨记账的死字段 ---
    # quota_used 是旧版「成员月度用量」的累加值，与账本真实余额必然不一致；
    # quota_reset_at 从未被读写。两者都已从模型移除，这里同步删列。
    # SQLite 3.35+ 支持 DROP COLUMN；旧版本降级为「保留列但模型不再映射」。
    if "v20241202_drop_legacy_quota_fields" not in applied:
        for col in ("quota_used", "quota_reset_at"):
            if table_exists("users") and _column_exists("users", col):
                try:
                    with sync_engine.begin() as conn:
                        conn.execute(text(f"ALTER TABLE users DROP COLUMN {col}"))
                    logger.info("迁移：users.%s 已删除", col)
                except Exception:  # noqa: BLE001
                    logger.warning("迁移：users.%s 删除失败（SQLite 版本过低），已跳过", col)
        mark_version("v20241202_drop_legacy_quota_fields")

    # --- v20241202_drop_plan_quota_tokens：删除套餐旧 token 列 ---
    if "v20241202_drop_plan_quota_tokens" not in applied:
        if table_exists("plans") and _column_exists("plans", "quota_tokens"):
            try:
                with sync_engine.begin() as conn:
                    conn.execute(text("ALTER TABLE plans DROP COLUMN quota_tokens"))
                logger.info("迁移：plans.quota_tokens 已删除")
            except Exception:  # noqa: BLE001
                logger.warning("迁移：plans.quota_tokens 删除失败（SQLite 版本过低），已跳过")
        mark_version("v20241202_drop_plan_quota_tokens")

    # --- v20241203_drop_tenant_max_seats：C 端化后不再有席位概念 ---
    # 一个用户一个工作区，成员管理已整体移除，max_seats 无任何读取方。
    if "v20241203_drop_tenant_max_seats" not in applied:
        if table_exists("tenants") and _column_exists("tenants", "max_seats"):
            try:
                with sync_engine.begin() as conn:
                    conn.execute(text("ALTER TABLE tenants DROP COLUMN max_seats"))
                logger.info("迁移：tenants.max_seats 已删除")
            except Exception:  # noqa: BLE001
                logger.warning("迁移：tenants.max_seats 删除失败（SQLite 版本过低），已跳过")
        mark_version("v20241203_drop_tenant_max_seats")

    # --- v20241203_plan_drop_seat_features：清理套餐里已废弃的席位/团队特性 ---
    # 旧库种子数据的 features 含 seats/team，且团队版描述是「适合 5-20 人团队」，
    # 这些会原样显示在充值弹窗里。这里移除废弃键并纠正文案。
    if "v20241203_plan_drop_seat_features" not in applied:
        if table_exists("plans"):
            import json

            with sync_engine.begin() as conn:
                rows = conn.execute(text("SELECT id, code, features FROM plans")).fetchall()
                for plan_id, code, raw in rows:
                    try:
                        features = json.loads(raw) if raw else {}
                    except (TypeError, ValueError):
                        continue
                    changed = False
                    for key in ("seats", "team"):
                        if key in features:
                            features.pop(key)
                            changed = True
                    if code == "team_month" and "团队" in str(features.get("desc", "")):
                        features["desc"] = "超大积分包，适合重度使用"
                        changed = True
                    if changed:
                        conn.execute(
                            text("UPDATE plans SET features = :f WHERE id = :i"),
                            {"f": json.dumps(features, ensure_ascii=False), "i": plan_id},
                        )
            logger.info("迁移：套餐 features 中的席位/团队特性已清理")
        mark_version("v20241203_plan_drop_seat_features")


    # --- v20241204_drop_messages：消息内容不再落服务端 ---
    # 工具在桌面端执行，服务端看不到工具结果，存下来的是「残缺链 + 重复」：
    # 每轮 ReAct 都写一次同一条 user 消息（实测同一句存了 64 次），
    # assistant 的 tool_calls 只有声明没有结果，回放必然非法。
    # 完整消息链改由桌面端本地持久化（electron/ipc/chatStore.ts）。
    # 会话本身（conversations）保留，继续作为用量归属与列表索引。
    if "v20241204_drop_messages" not in applied:
        if table_exists("messages"):
            try:
                with sync_engine.begin() as conn:
                    conn.execute(text("DROP TABLE messages"))
                logger.info("迁移：messages 表已删除（消息内容改由桌面端本地保存）")
            except Exception:  # noqa: BLE001
                logger.warning("迁移：messages 表删除失败，已跳过")
        mark_version("v20241204_drop_messages")

    # --- v20241205_drop_tenant_model_source：删除租户级模型来源 ---
    # 计费方式已下沉到「模型级」：同一工作区里，模型 A 可用自有 Key、
    # 模型 B 可用平台 Key，由 resolve_api_keys() 按本次调用的 Key 归属实时判定。
    # 租户级的 model_source 只能表达「整个租户二选一」，表达不了这个事实，
    # 却被前端拿来显示「BYOK 模式」，导致平台管理员误以为不扣积分。
    # 保留这个字段只会让后来人再次误判，因此整体删除。
    if "v20241205_drop_tenant_model_source" not in applied:
        if table_exists("tenants") and _column_exists("tenants", "model_source"):
            try:
                with sync_engine.begin() as conn:
                    conn.execute(text("ALTER TABLE tenants DROP COLUMN model_source"))
                logger.info("迁移：tenants.model_source 已删除（计费改为按模型与 Key 归属判定）")
            except Exception:  # noqa: BLE001
                logger.warning("迁移：tenants.model_source 删除失败（SQLite 版本过低），已跳过")
        mark_version("v20241205_drop_tenant_model_source")

    # --- v20241207_model_max_iterations：工具调用轮数可配 ---
    # 之前 AgentRuntime 的 maxIterations 硬编码 200（packages/agent-core），
    # 复杂重构任务可能不够，简单问答又想更快止损。
    # 下沉到模型级配置：不同模型的能力与成本差异大，统一值必然有一头不合适。
    if "v20241207_model_max_iterations" not in applied:
        if table_exists("model_configs") and not _column_exists("model_configs", "max_iterations"):
            with sync_engine.begin() as conn:
                conn.execute(
                    text(
                        "ALTER TABLE model_configs ADD COLUMN max_iterations INTEGER NOT NULL DEFAULT 200"
                    )
                )
            logger.info("迁移：model_configs.max_iterations 已添加（默认 200）")
        mark_version("v20241207_model_max_iterations")

    # --- v20241207_model_thinking_param：思考强度可配 ---
    # 各家的思考强度字段形态完全不同（reasoning_effort / enable_thinking /
    # thinking.budget_tokens / generationConfig.thinkingConfig.thinkingBudget），
    # 无法用一个枚举覆盖。改成「参数路径 + 可选值列表」，由后台按模型填写。
    # 写入前经 app/utils/params.py 白名单校验（拒绝原型污染与注入字符）。
    if "v20241207_model_thinking_param" not in applied:
        if table_exists("model_configs"):
            with sync_engine.begin() as conn:
                if not _column_exists("model_configs", "thinking_param"):
                    conn.execute(
                        text("ALTER TABLE model_configs ADD COLUMN thinking_param VARCHAR(200)")
                    )
                if not _column_exists("model_configs", "thinking_values"):
                    conn.execute(
                        text("ALTER TABLE model_configs ADD COLUMN thinking_values JSON")
                    )
            logger.info("迁移：model_configs 思考强度字段已添加")
        mark_version("v20241207_model_thinking_param")


    # --- v20241209_skill_longtext：技能长文本列改 MEDIUMTEXT ---
    # MySQL 的 TEXT 上限 64KB，实测真实技能文档 61.9KB、单篇脚本 233KB，
    # 导入时会被 MySQL 报 "Data too long" 或静默截断。
    # SQLite 的 TEXT 无长度限制，无需处理。
    if "v20241209_skill_longtext" not in applied:
        if sync_engine.dialect.name == "mysql":
            for table, columns in (
                ("skills", ("description", "content")),
                ("skill_files", ("content",)),
            ):
                if not table_exists(table):
                    continue
                for column in columns:
                    if not _column_exists(table, column):
                        continue
                    try:
                        with sync_engine.begin() as conn:
                            conn.execute(
                                text(
                                    f"ALTER TABLE {table} MODIFY COLUMN {column} "
                                    "MEDIUMTEXT NOT NULL"
                                )
                            )
                        logger.info("迁移：%s.%s 已改为 MEDIUMTEXT", table, column)
                    except Exception:  # noqa: BLE001
                        logger.warning("迁移：%s.%s 改 MEDIUMTEXT 失败，已跳过", table, column)
        mark_version("v20241209_skill_longtext")


    # --- v20241209_skill_icon：技能图标由运营后台上传 ---
    # 图标存 data URL 而不是文件路径：当前没有对象存储与持久卷，
    # 写本地磁盘重启即丢；存 DB 还能随技能一起删除。
    if "v20241209_skill_icon" not in applied:
        if table_exists("skills") and not _column_exists("skills", "icon"):
            try:
                # MySQL 用 LONGTEXT，SQLite 用 TEXT（无长度限制）
                icon_type = "LONGTEXT" if sync_engine.dialect.name == "mysql" else "TEXT"
                with sync_engine.begin() as conn:
                    conn.execute(text(f"ALTER TABLE skills ADD COLUMN icon {icon_type}"))
                logger.info("迁移：skills.icon 已添加（%s）", icon_type)
            except Exception:  # noqa: BLE001
                logger.warning("迁移：skills.icon 添加失败，已跳过")
        mark_version("v20241209_skill_icon")


def init_database() -> None:
    """完整初始化流程。"""
    create_tables()
    ensure_migration_table()
    _apply_migrations()
    seed_admin()
    logger.info("数据库初始化完成")
