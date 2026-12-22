"""记忆与规则接口。

五个接口：
- GET    /memory            列出我的记忆（可按 scope / project_path 过滤）
- POST   /memory            创建
- PATCH  /memory/{id}       更新（含启停）
- DELETE /memory/{id}       删除
- GET    /memory/rules      拼接后的规则文本（供 chat 注入 system prompt）

为什么单独一个 rules 接口而不是让前端自己拼：
拼接顺序（rule > user > project）+ 权重排序 + 启停过滤是**业务规则**，
放前端会导致「桌面端一套、CLI 一套」，两边行为必然漂移。
"""

from __future__ import annotations

from fastapi import APIRouter
from sqlalchemy import select

from app.api.deps import CurrentContext, DbSession
from app.core.response import NotFoundError, ok
from app.models.memory import UserMemory
from app.schemas.common import MemoryCreateRequest, MemoryUpdateRequest

router = APIRouter(prefix="/memory", tags=["memory"])

# 单次注入的字符预算：记忆是「长期偏好」，不该挤占当轮任务空间
MAX_RULES_CHARS = 4000


def _to_dict(m: UserMemory) -> dict:
    return {
        "id": m.id,
        "scope": m.scope,
        "category": m.category,
        "content": m.content,
        "project_path": m.project_path,
        "source": m.source,
        "weight": m.weight,
        "enabled": m.enabled,
        "created_at": m.created_at.isoformat() if m.created_at else None,
        "updated_at": m.updated_at.isoformat() if m.updated_at else None,
    }


@router.get("")
async def list_memories(
    ctx: CurrentContext,
    db: DbSession,
    scope: str | None = None,
    project_path: str | None = None,
) -> dict:
    """列出当前用户的记忆（按权重降序）。"""
    stmt = select(UserMemory).where(UserMemory.user_id == ctx.user_id)
    if scope:
        stmt = stmt.where(UserMemory.scope == scope)
    if project_path:
        stmt = stmt.where(UserMemory.project_path == project_path)
    stmt = stmt.order_by(UserMemory.weight.desc(), UserMemory.created_at.desc())

    items = list((await db.execute(stmt)).scalars().all())
    return ok({"items": [_to_dict(m) for m in items], "total": len(items)})


@router.post("")
async def create_memory(payload: MemoryCreateRequest, ctx: CurrentContext, db: DbSession) -> dict:
    """创建记忆。"""
    memory = UserMemory(
        tenant_id=ctx.tenant_id,
        user_id=ctx.user_id,
        scope=payload.scope,
        category=payload.category,
        content=payload.content.strip(),
        project_path=payload.project_path,
        source="user",
        weight=payload.weight,
        enabled=True,
    )
    db.add(memory)
    await db.commit()
    await db.refresh(memory)
    return ok(_to_dict(memory))


@router.patch("/{memory_id}")
async def update_memory(
    memory_id: int,
    payload: MemoryUpdateRequest,
    ctx: CurrentContext,
    db: DbSession,
) -> dict:
    """更新记忆（含启停）。"""
    memory = (
        await db.execute(
            select(UserMemory).where(
                UserMemory.id == memory_id, UserMemory.user_id == ctx.user_id
            )
        )
    ).scalars().first()
    if memory is None:
        raise NotFoundError("记忆不存在")

    if payload.scope is not None:
        memory.scope = payload.scope
    if payload.category is not None:
        memory.category = payload.category
    if payload.content is not None:
        memory.content = payload.content.strip()
    if payload.project_path is not None:
        memory.project_path = payload.project_path
    if payload.weight is not None:
        memory.weight = payload.weight
    if payload.enabled is not None:
        memory.enabled = payload.enabled

    await db.commit()
    await db.refresh(memory)
    return ok(_to_dict(memory))


@router.delete("/{memory_id}")
async def delete_memory(memory_id: int, ctx: CurrentContext, db: DbSession) -> dict:
    """删除记忆。"""
    memory = (
        await db.execute(
            select(UserMemory).where(
                UserMemory.id == memory_id, UserMemory.user_id == ctx.user_id
            )
        )
    ).scalars().first()
    if memory is None:
        raise NotFoundError("记忆不存在")

    await db.delete(memory)
    await db.commit()
    return ok({"deleted": True})


async def build_rules_text(
    db: DbSession, *, user_id: int, project_path: str | None
) -> tuple[str, int]:
    """拼接注入 system prompt 的规则文本。

    顺序：硬性规则 → 用户偏好 → 项目规则（同类按权重降序）。
    项目规则只在 project_path 匹配时纳入。
    """
    stmt = select(UserMemory).where(
        UserMemory.user_id == user_id,
        UserMemory.enabled.is_(True),
    )
    if project_path:
        stmt = stmt.where(
            (UserMemory.scope == "rule")
            | (UserMemory.scope == "user")
            | ((UserMemory.scope == "project") & (UserMemory.project_path == project_path))
        )
    else:
        stmt = stmt.where((UserMemory.scope == "rule") | (UserMemory.scope == "user"))
    stmt = stmt.order_by(UserMemory.weight.desc(), UserMemory.created_at.desc())

    memories = list((await db.execute(stmt)).scalars().all())
    if not memories:
        return "", 0

    sections: dict[str, list[str]] = {"rule": [], "user": [], "project": []}
    for m in memories:
        sections.setdefault(m.scope, []).append(f"- {m.content}")

    parts: list[str] = []
    if sections["rule"]:
        parts.append("【硬性规则（必须遵守）】\n" + "\n".join(sections["rule"]))
    if sections["user"]:
        parts.append("【用户偏好】\n" + "\n".join(sections["user"]))
    if sections["project"]:
        parts.append("【项目规则】\n" + "\n".join(sections["project"]))

    text = "\n\n".join(parts)
    if len(text) > MAX_RULES_CHARS:
        text = f"{text[:MAX_RULES_CHARS]}\n…（规则已截断，共 {len(text)} 字符）"
    return text, len(memories)


@router.get("/rules")
async def get_rules(ctx: CurrentContext, db: DbSession, project_path: str | None = None) -> dict:
    """获取拼接后的规则文本（供前端预览与调试）。"""
    text, count = await build_rules_text(db, user_id=ctx.user_id, project_path=project_path)
    return ok({"rules_text": text, "count": count})
