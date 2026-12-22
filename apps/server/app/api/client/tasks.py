"""任务同步与审批接口。

对应 docs/03-数据模型.md §4.6 与 docs/01-PRD.md §4.4（移动 Web 审批台）。

设计要点：
- Agent 在桌面端本地执行，服务端不持有执行状态
- 桌面端任务完成后 POST 同步；移动端拉取列表与详情
- 审批决策写入 task_decisions，桌面端轮询拉取未应用决策后 apply
- 隐私红线：diff 只接受 hunks，不接受完整文件内容
"""

from __future__ import annotations

from datetime import datetime, timezone

from fastapi import APIRouter
from sqlalchemy import select

from app.api.deps import CurrentContext, DbSession
from app.core.response import BadRequestError, NotFoundError, ok
from app.models.task import Task, TaskDecision
from app.schemas.task import TaskDecisionRequest, TaskSyncRequest

router = APIRouter(tags=["tasks"])

# diff 单个片段内容上限（防止把整文件塞进来）
MAX_HUNK_CHARS = 20_000
# 单次同步最多片段数
MAX_HUNKS = 200


def _now() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


def _task_dict(t: Task, decision: TaskDecision | None = None) -> dict:
    return {
        "id": t.id,
        "task_id": t.task_id,
        "title": t.title,
        "status": t.status,
        "user_id": t.user_id,
        "conversation_id": t.conversation_id,
        "duration_ms": t.duration_ms,
        "model_config_id": t.model_config_id,
        "test_result": t.test_result,
        "risk_assessment": t.risk_assessment,
        "diff_count": len(t.diff or []),
        "synced_at": t.synced_at.isoformat() if t.synced_at else None,
        "created_at": t.created_at.isoformat() if t.created_at else None,
        "decision": (
            {
                "decision": decision.decision,
                "comment": decision.comment,
                "decided_by": decision.decided_by,
                "created_at": decision.created_at.isoformat() if decision.created_at else None,
            }
            if decision
            else None
        ),
    }


async def _latest_decision(db: DbSession, tenant_id: int, task_id: str) -> TaskDecision | None:
    return (
        await db.execute(
            select(TaskDecision)
            .where(TaskDecision.tenant_id == tenant_id, TaskDecision.task_id == task_id)
            .order_by(TaskDecision.id.desc())
            .limit(1)
        )
    ).scalars().first()


# ==================== 同步 ====================


@router.post("/tasks/sync")
async def sync_task(payload: TaskSyncRequest, db: DbSession, ctx: CurrentContext) -> dict:
    """桌面端同步任务结果（幂等：同 task_id 覆盖更新）。"""
    # 隐私红线：限制 diff 体积
    if len(payload.diff) > MAX_HUNKS:
        raise BadRequestError(f"变更片段过多（上限 {MAX_HUNKS}）")
    for hunk in payload.diff:
        if len(hunk.old_content) > MAX_HUNK_CHARS or len(hunk.new_content) > MAX_HUNK_CHARS:
            raise BadRequestError("单个变更片段过大，只允许同步片段而非完整文件")

    now = _now()
    task = (
        await db.execute(
            select(Task).where(
                Task.tenant_id == ctx.tenant_id,
                Task.user_id == ctx.user_id,
                Task.task_id == payload.task_id,
            )
        )
    ).scalars().first()

    diff_data = [h.model_dump() for h in payload.diff]
    test_data = payload.test_result.model_dump() if payload.test_result else None

    if task is None:
        task = Task(
            tenant_id=ctx.tenant_id,
            user_id=ctx.user_id,
            task_id=payload.task_id,
            title=payload.title or "未命名任务",
            status=payload.status,
            conversation_id=payload.conversation_id,
            duration_ms=payload.duration_ms,
            model_config_id=payload.model_config_id,
            diff=diff_data,
            test_result=test_data,
            risk_assessment=payload.risk_assessment or None,
            synced_at=now,
            created_at=now,
            updated_at=now,
        )
        db.add(task)
    else:
        task.title = payload.title or task.title
        task.status = payload.status
        task.conversation_id = payload.conversation_id
        task.duration_ms = payload.duration_ms
        task.model_config_id = payload.model_config_id
        task.diff = diff_data
        task.test_result = test_data
        task.risk_assessment = payload.risk_assessment or None
        task.synced_at = now
        task.updated_at = now

    await db.commit()
    return ok(_task_dict(task))


# ==================== 查询 ====================


@router.get("/tasks")
async def list_tasks(
    db: DbSession,
    ctx: CurrentContext,
    status: str | None = None,
    limit: int = 50,
) -> dict:
    """任务列表（移动端与桌面端共用）。"""
    stmt = select(Task).where(Task.tenant_id == ctx.tenant_id, Task.user_id == ctx.user_id)
    if status:
        stmt = stmt.where(Task.status == status)
    stmt = stmt.order_by(Task.synced_at.desc()).limit(min(limit, 200))

    tasks = list((await db.execute(stmt)).scalars().all())
    items = []
    for t in tasks:
        decision = await _latest_decision(db, ctx.tenant_id, t.task_id)
        items.append(_task_dict(t, decision))

    return ok({"items": items, "total": len(items)})


@router.get("/tasks/{task_id}")
async def get_task(task_id: str, db: DbSession, ctx: CurrentContext) -> dict:
    """任务详情（含完整 diff 片段与审批记录）。"""
    task = (
        await db.execute(
            select(Task).where(
                Task.tenant_id == ctx.tenant_id,
                Task.user_id == ctx.user_id,
                Task.task_id == task_id,
            )
        )
    ).scalars().first()
    if task is None:
        raise NotFoundError("任务不存在")

    decision = await _latest_decision(db, ctx.tenant_id, task_id)
    data = _task_dict(task, decision)
    data["diff"] = task.diff or []
    return ok(data)


# ==================== 审批 ====================


@router.post("/tasks/{task_id}/decision")
async def decide_task(
    task_id: str,
    payload: TaskDecisionRequest,
    db: DbSession,
    ctx: CurrentContext,
) -> dict:
    """审批：批准 / 驳回 / 要求修改。

    决策写入 task_decisions，桌面端下次拉取时应用。
    """
    task = (
        await db.execute(
            select(Task).where(
                Task.tenant_id == ctx.tenant_id,
                Task.user_id == ctx.user_id,
                Task.task_id == task_id,
            )
        )
    ).scalars().first()
    if task is None:
        raise NotFoundError("任务不存在")

    now = _now()
    decision = TaskDecision(
        tenant_id=ctx.tenant_id,
        task_id=task_id,
        decided_by=ctx.user_id,
        decision=payload.decision,
        comment=payload.comment or None,
        applied_at=None,
        created_at=now,
    )
    db.add(decision)

    # 同步任务状态
    if payload.decision == "approve":
        task.status = "approved"
    elif payload.decision == "reject":
        task.status = "rejected"
    # request_changes 保持 pending_approval，等待桌面端修改后重新同步
    task.updated_at = now

    await db.commit()
    return ok(
        {
            "task_id": task_id,
            "status": task.status,
            "decision": payload.decision,
        }
    )


@router.get("/tasks/decisions/pending")
async def pending_decisions(db: DbSession, ctx: CurrentContext) -> dict:
    """桌面端拉取未应用的审批决策。

    按 task 反查归属用户，避免同租户内看到他人任务的决策。
    """
    # 该用户自己的任务 id 集合（子查询，避免 N+1）
    own_task_ids = select(Task.task_id).where(
        Task.tenant_id == ctx.tenant_id,
        Task.user_id == ctx.user_id,
    )
    decisions = list(
        (
            await db.execute(
                select(TaskDecision)
                .where(
                    TaskDecision.tenant_id == ctx.tenant_id,
                    TaskDecision.applied_at.is_(None),
                    TaskDecision.task_id.in_(own_task_ids),
                )
                .order_by(TaskDecision.id)
                .limit(100)
            )
        ).scalars().all()
    )

    return ok(
        {
            "items": [
                {
                    "id": d.id,
                    "task_id": d.task_id,
                    "decision": d.decision,
                    "comment": d.comment,
                    "decided_by": d.decided_by,
                    "created_at": d.created_at.isoformat() if d.created_at else None,
                }
                for d in decisions
            ]
        }
    )


@router.post("/tasks/decisions/{decision_id}/apply")
async def apply_decision(decision_id: int, db: DbSession, ctx: CurrentContext) -> dict:
    """桌面端标记决策已应用。

    只允许应用「自己任务」的决策，防止同租户内误改他人记录。
    """
    own_task_ids = select(Task.task_id).where(
        Task.tenant_id == ctx.tenant_id,
        Task.user_id == ctx.user_id,
    )
    decision = (
        await db.execute(
            select(TaskDecision).where(
                TaskDecision.id == decision_id,
                TaskDecision.tenant_id == ctx.tenant_id,
                TaskDecision.task_id.in_(own_task_ids),
            )
        )
    ).scalars().first()
    if decision is None:
        raise NotFoundError("决策不存在")

    decision.applied_at = _now()
    await db.commit()
    return ok({"id": decision_id, "applied": True})
