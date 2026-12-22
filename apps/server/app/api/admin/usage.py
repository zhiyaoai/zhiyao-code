"""管理端：用量看板与审计日志。

对应 docs/05-API规范.md §7.3。

用量统计口径：
- 按成员：谁用了多少 token、多少成本
- 按模型：哪个模型成本最高
- 按时间：趋势（按天聚合）
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Query
from sqlalchemy import func, select

from app.api.deps import CurrentTenantSession, DbSession, PlatformAdminContext
from app.core.response import ok
from app.models.billing import AuditLog, UsageLog
from app.models.model_config import ModelConfig
from app.models.tenant import User
from app.services.audit import AUDIT_ACTIONS, list_audit_logs

router = APIRouter(tags=["admin-usage"])


def _now() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


@router.get("/usage/summary")
async def usage_summary(
    ts: CurrentTenantSession,
    db: DbSession,
    days: int = Query(default=30, ge=1, le=365),
) -> dict:
    """用量总览：总量 + 按天趋势。"""
    since = _now() - timedelta(days=days)
    tenant_id = ts.ctx.tenant_id

    # 总量
    total = (
        await db.execute(
            select(
                func.count(UsageLog.id),
                func.coalesce(func.sum(UsageLog.tokens_input), 0),
                func.coalesce(func.sum(UsageLog.tokens_output), 0),
                func.coalesce(func.sum(UsageLog.cost_credits), 0),
            ).where(UsageLog.tenant_id == tenant_id, UsageLog.created_at >= since)
        )
    ).first()

    calls = int(total[0] or 0) if total else 0
    tokens_in = int(total[1] or 0) if total else 0
    tokens_out = int(total[2] or 0) if total else 0
    cost = int(total[3] or 0) if total else 0

    # 按天趋势
    day_col = func.date(UsageLog.created_at)
    rows = (
        await db.execute(
            select(
                day_col,
                func.count(UsageLog.id),
                func.coalesce(func.sum(UsageLog.tokens_input + UsageLog.tokens_output), 0),
                func.coalesce(func.sum(UsageLog.cost_credits), 0),
            )
            .where(UsageLog.tenant_id == tenant_id, UsageLog.created_at >= since)
            .group_by(day_col)
            .order_by(day_col)
        )
    ).all()

    return ok(
        {
            "total": {
                "calls": calls,
                "tokens_input": tokens_in,
                "tokens_output": tokens_out,
                "tokens_total": tokens_in + tokens_out,
                "cost": cost,
            },
            "trend": [
                {
                    "date": str(r[0]),
                    "calls": int(r[1] or 0),
                    "tokens": int(r[2] or 0),
                    "cost": int(r[3] or 0),
                }
                for r in rows
            ],
        }
    )


@router.get("/usage/by-member")
async def usage_by_member(
    ts: CurrentTenantSession,
    db: DbSession,
    days: int = Query(default=30, ge=1, le=365),
) -> dict:
    """按成员下钻。"""
    since = _now() - timedelta(days=days)
    tenant_id = ts.ctx.tenant_id

    rows = (
        await db.execute(
            select(
                UsageLog.user_id,
                func.count(UsageLog.id),
                func.coalesce(func.sum(UsageLog.tokens_input + UsageLog.tokens_output), 0),
                func.coalesce(func.sum(UsageLog.cost_credits), 0),
            )
            .where(UsageLog.tenant_id == tenant_id, UsageLog.created_at >= since)
            .group_by(UsageLog.user_id)
            .order_by(func.sum(UsageLog.cost_credits).desc())
        )
    ).all()

    # 补充用户名
    user_ids = [r[0] for r in rows if r[0] is not None]
    users: dict[int, User] = {}
    if user_ids:
        user_rows = (
            await db.execute(
                select(User).where(User.tenant_id == tenant_id, User.id.in_(user_ids))
            )
        ).scalars().all()
        users = {u.id: u for u in user_rows}

    return ok(
        {
            "items": [
                {
                    "user_id": r[0],
                    "username": users.get(r[0]).username if r[0] in users else None,
                    "display_name": users.get(r[0]).display_name if r[0] in users else None,
                    "calls": int(r[1] or 0),
                    "tokens": int(r[2] or 0),
                    "cost": int(r[3] or 0),
                }
                for r in rows
            ]
        }
    )


@router.get("/usage/by-model")
async def usage_by_model(
    ts: CurrentTenantSession,
    db: DbSession,
    days: int = Query(default=30, ge=1, le=365),
) -> dict:
    """按模型下钻。"""
    since = _now() - timedelta(days=days)
    tenant_id = ts.ctx.tenant_id

    rows = (
        await db.execute(
            select(
                UsageLog.model_config_id,
                func.count(UsageLog.id),
                func.coalesce(func.sum(UsageLog.tokens_input + UsageLog.tokens_output), 0),
                func.coalesce(func.sum(UsageLog.cost_credits), 0),
            )
            .where(UsageLog.tenant_id == tenant_id, UsageLog.created_at >= since)
            .group_by(UsageLog.model_config_id)
            .order_by(func.sum(UsageLog.cost_credits).desc())
        )
    ).all()

    model_ids = [r[0] for r in rows if r[0] is not None]
    models: dict[int, ModelConfig] = {}
    if model_ids:
        model_rows = (
            await db.execute(
                select(ModelConfig).where(
                    ModelConfig.tenant_id == tenant_id, ModelConfig.id.in_(model_ids)
                )
            )
        ).scalars().all()
        models = {m.id: m for m in model_rows}

    return ok(
        {
            "items": [
                {
                    "model_config_id": r[0],
                    "model_name": models.get(r[0]).name if r[0] in models else None,
                    "calls": int(r[1] or 0),
                    "tokens": int(r[2] or 0),
                    "cost": int(r[3] or 0),
                }
                for r in rows
            ]
        }
    )


@router.get("/audit-logs")
async def audit_logs(
    ts: CurrentTenantSession,
    db: DbSession,
    ctx: PlatformAdminContext,
    action: str | None = None,
    user_id: int | None = None,
    limit: int = Query(default=100, ge=1, le=500),
) -> dict:
    """审计日志（平台管理员专属）。"""
    _ = ctx
    logs = await list_audit_logs(
        db,
        tenant_id=ts.ctx.tenant_id,
        action=action,
        user_id=user_id,
        limit=limit,
    )

    return ok(
        {
            "items": [
                {
                    "id": log.id,
                    "action": log.action,
                    "action_label": AUDIT_ACTIONS.get(log.action, log.action),
                    "user_id": log.user_id,
                    "target_type": log.target_type,
                    "target_id": log.target_id,
                    "result": log.result,
                    "ip": log.ip,
                    "created_at": log.created_at.isoformat(),
                }
                for log in logs
            ],
            "total": len(logs),
        }
    )


@router.get("/audit-logs/{log_id}")
async def audit_log_detail(
    log_id: int,
    ts: CurrentTenantSession,
    db: DbSession,
    ctx: PlatformAdminContext,
) -> dict:
    """审计日志详情（含变更前后快照）。平台管理员专属。"""
    _ = ctx
    log = (
        await db.execute(
            select(AuditLog).where(
                AuditLog.id == log_id, AuditLog.tenant_id == ts.ctx.tenant_id
            )
        )
    ).scalars().first()

    if log is None:
        from app.core.response import NotFoundError

        raise NotFoundError("审计日志不存在")

    return ok(
        {
            "id": log.id,
            "action": log.action,
            "action_label": AUDIT_ACTIONS.get(log.action, log.action),
            "user_id": log.user_id,
            "target_type": log.target_type,
            "target_id": log.target_id,
            "before": log.before_value,
            "after": log.after_value,
            "result": log.result,
            "error_message": log.error_message,
            "ip": log.ip,
            "user_agent": log.user_agent,
            "created_at": log.created_at.isoformat(),
        }
    )
