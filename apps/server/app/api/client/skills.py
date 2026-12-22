"""客户端：技能市场（只读）。

- GET /skills            可安装技能列表（仅上架，不含正文）
- GET /skills/{name}     单个技能详情（含正文，安装时下载）

为什么用 name 而不是 id 作为路径参数：
桌面端本地目录就是按 name 落盘的（`<userData>/skills/<name>/`），
用 name 查询可以让「平台标识」与「本地目录名」始终一致，
避免用户看到 id=3 装完后本地目录叫 3 这种不可读的情况。

为什么正文单独一个接口而不是列表里带上：
列表可能几十条、每条几十 KB，一次返回几 MB 既慢又没必要——
用户只会安装其中一两个。
"""

from __future__ import annotations

from fastapi import APIRouter
from sqlalchemy import select

from app.api.deps import CurrentContext, DbSession
from app.core.response import NotFoundError, ok
from app.models.skill import Skill, SkillFile

router = APIRouter(prefix="/skills", tags=["skills"])


def _summary(s: Skill) -> dict:
    return {
        "id": s.id,
        "name": s.name,
        "title": s.title,
        "description": s.description,
        "version": s.version,
        "category": s.category,
        # 图标是卡片首屏视觉元素，列表就带上；已限制 128KB 以内
        "icon": s.icon,
        "install_count": s.install_count,
        "updated_at": s.updated_at.isoformat() if s.updated_at else None,
    }


@router.get("")
async def list_skills(
    _ctx: CurrentContext,
    db: DbSession,
    category: str | None = None,
) -> dict:
    """可安装的技能列表（仅上架）。"""
    stmt = (
        select(Skill)
        .where(Skill.is_active.is_(True))
        .order_by(Skill.sort_order, Skill.id)
    )
    if category:
        stmt = stmt.where(Skill.category == category)

    rows = list((await db.execute(stmt)).scalars().all())
    return ok({"items": [_summary(s) for s in rows], "total": len(rows)})


@router.get("/{name}")
async def get_skill(name: str, _ctx: CurrentContext, db: DbSession) -> dict:
    """技能详情（含正文与附加文件）。安装时下载。

    已下架的技能返回 404：下架的语义是「不要再让人装」，
    但已安装到用户本地的副本不受影响。
    """
    skill = (
        await db.execute(select(Skill).where(Skill.name == name, Skill.is_active.is_(True)))
    ).scalars().first()
    if skill is None:
        raise NotFoundError(f"技能不存在或已下架：{name}")

    files = (
        await db.execute(
            select(SkillFile)
            .where(SkillFile.skill_id == skill.id)
            .order_by(SkillFile.path)
        )
    ).scalars().all()

    return ok(
        {
            **_summary(skill),
            "content": skill.content,
            # 附加文件：references/ 下的参考文档，客户端安装时一并写入
            "files": [{"path": f.path, "content": f.content} for f in files],
        }
    )


@router.post("/{name}/installed")
async def report_installed(name: str, _ctx: CurrentContext, db: DbSession) -> dict:
    """上报一次安装（累加 install_count）。

    设计取舍：**不建安装记录表**。运营只需要「这个技能有多少人装」这一个
    数字，为它建一张按用户明细的表会带来隐私成本与存储成本，
    而收益只是能看「谁装了」——那个需求目前不存在。
    用自增计数即可，重复上报（重装/更新）会多算，但不影响量级判断。
    """
    skill = (
        await db.execute(select(Skill).where(Skill.name == name))
    ).scalars().first()
    if skill is None:
        raise NotFoundError(f"技能不存在：{name}")

    # 用 ORM 属性自增而不是 update() 表达式：
    # 后者会同步 identity map，导致下面再 +1 时重复计数。
    skill.install_count = skill.install_count + 1
    await db.commit()
    return ok({"name": name, "install_count": skill.install_count})
