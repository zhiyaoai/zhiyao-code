"""审计日志服务。

敏感操作（改配置、删 Key、改成员）必须留痕，对应 docs/01-PRD.md §4.2 审计日志。
"""

from __future__ import annotations

import logging
from datetime import datetime, timezone
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.billing import AuditLog

logger = logging.getLogger(__name__)

# 记录到审计日志的操作类型
AUDIT_ACTIONS = {
    "model.create": "新增模型",
    "model.update": "修改模型",
    "model.delete": "删除模型",
    "key.create": "添加 API Key",
    "key.delete": "删除 API Key",
    "key.reset_cooldown": "解除 Key 熔断",
    "member.create": "新增成员",
    "member.update": "修改成员",
    "member.delete": "删除成员",
    "settings.payment": "修改支付配置",
    "settings.sms": "修改短信配置",
    "settings.sso": "修改 SSO 配置",
    "order.refund": "订单退款",
    "user.credits": "调整用户积分",
    "user.batch_credits": "批量发放积分",
    "user.role": "变更用户权限",
    "user.status": "变更用户状态",
    "user.password_reset": "重置用户密码",
    "redeem.create": "生成兑换码",
    "skill.create": "新增技能",
    "skill.update": "修改技能",
    "skill.delete": "删除技能",
    "skill.publish": "技能上下架",
}


async def write_audit(
    session: AsyncSession,
    *,
    tenant_id: int,
    user_id: int | None,
    action: str,
    target_type: str | None = None,
    target_id: str | None = None,
    before: dict[str, Any] | None = None,
    after: dict[str, Any] | None = None,
    ip: str | None = None,
    user_agent: str | None = None,
    result: str = "success",
    error_message: str | None = None,
) -> None:
    """写一条审计日志。

    注意：before / after 必须是脱敏后的快照，
    调用方负责剔除密码、密钥等敏感字段。
    """
    session.add(
        AuditLog(
            tenant_id=tenant_id,
            user_id=user_id,
            action=action,
            target_type=target_type,
            target_id=target_id,
            before_value=before,
            after_value=after,
            ip=ip,
            user_agent=user_agent,
            result=result,
            error_message=error_message,
            created_at=datetime.now(timezone.utc).replace(tzinfo=None),
        )
    )
    await session.flush()


async def list_audit_logs(
    session: AsyncSession,
    *,
    tenant_id: int,
    action: str | None = None,
    user_id: int | None = None,
    limit: int = 100,
) -> list[AuditLog]:
    """查询审计日志（租户隔离）。"""
    stmt = select(AuditLog).where(AuditLog.tenant_id == tenant_id)
    if action:
        stmt = stmt.where(AuditLog.action == action)
    if user_id is not None:
        stmt = stmt.where(AuditLog.user_id == user_id)
    stmt = stmt.order_by(AuditLog.id.desc()).limit(min(limit, 500))

    return list((await session.execute(stmt)).scalars().all())
