"""管理端：技能管理（平台资产）。

路由前缀 `/api/admin/skills`，要求 `is_platform_admin`。

技能是平台级资产（无 tenant_id），所有工作区共享同一份内容——
与模型池、套餐同理，所以走 `DbSession` 而不是租户隔离会话。

上下架用 PATCH `is_active`，不单独开 /publish 端点，
与套餐管理（`admin/cside.py` 的 update_plan）保持一致。
"""

from __future__ import annotations

import base64
import re
from datetime import datetime, timezone

from fastapi import APIRouter, File, Query, UploadFile
from sqlalchemy import delete, select

from app.api.deps import DbSession, PlatformAdminContext
from app.core.response import BadRequestError, ConflictError, NotFoundError, ok
from app.models.skill import Skill, SkillFile
from app.services.audit import write_audit
from app.services.skill_package import ParsedPackage, parse_skill_zip

router = APIRouter(prefix="/skills", tags=["admin-skills"])

"""
技能名白名单：字母、数字、连字符、下划线。

为什么不允许中文或空格：name 会直接作为桌面端的落盘目录名
（`<userData>/skills/<name>/SKILL.md`）。含空格或特殊字符时，
路径拼接、Windows 保留名（con/nul）等问题都要额外处理；
展示用的中文名放 title 字段。
"""
_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$")

"""
技能文件路径白名单。

允许的形态（与 Agent Skills 标准及真实技能包一致）：

1. `references/**`、`scripts/**` 下的文件，可任意层级嵌套
   （lark-doc 有 references/genres/、lark-im 有 references/card/components/）
2. **顶层的辅助 .md**（如 pdf 技能的 REFERENCE.md / FORMS.md）

为什么收 scripts：真实技能包普遍带脚本（42 个里 9 个有），
拒收会让 lark-sheets、office-plugin 这类技能变成残缺版本。
运行时**不保证可执行**——桌面端没有沙箱，是否执行由模型与用户决定。

为什么收顶层 .md：office-plugin/pdf 的正文里 5 处引用 REFERENCE.md
与 FORMS.md（「see REFERENCE.md」「If you need to fill out a PDF form,
read FORMS.md」），不收就是给用户一个半残的技能。

禁止的形态：
- 绝对路径 / 盘符 / `..`：防路径逃逸（客户端落盘时还要再校验一次）
- 反斜杠：统一归一化为 `/` 后再判断
- 隐藏文件（`.` 开头）：无实际用途，且 `.gitignore` 之类会带来歧义
- `SKILL.md` 本身：正文由 content 字段承载，避免两个来源冲突
"""
_FILE_PATH_RE = re.compile(
    r"^(?:"
    # 目录内的文件（references/ 或 scripts/，可多层嵌套）
    r"(?:references|scripts)/(?:[A-Za-z0-9_][A-Za-z0-9_.-]*/)*"
    r"[A-Za-z0-9_][A-Za-z0-9_.-]{0,120}\.[A-Za-z0-9]{1,10}"
    r"|"
    # 顶层辅助文档
    r"[A-Za-z0-9_][A-Za-z0-9_.-]{0,120}\.md"
    r")$"
)

# 单篇正文上限 200KB：技能是操作手册，超过这个量级说明该拆成多文件
MAX_CONTENT_CHARS = 200_000
# 附加文件数量上限：真实技能包最多 60 个（lark-drive），留一倍余量
MAX_FILES = 200
# 单个附加文件上限：MEDIUMTEXT 有 16MB，这里按「脚本/文档合理上限」收紧
MAX_FILE_CHARS = 1_000_000
# zip 上传大小上限（压缩前）：真实技能包 557KB，留足余量
MAX_ZIP_UPLOAD_BYTES = 20 * 1024 * 1024
# 图标原始文件上限：图标是卡片首屏元素，超过 128KB 说明该压缩了
MAX_ICON_BYTES = 128 * 1024
# 允许的图标 MIME → 文件头魔数。只认这几种，其余一律拒绝：
# 允许 SVG 会带来 XSS（SVG 可内嵌 <script>），必须挡掉。
ICON_SIGNATURES: dict[str, bytes] = {
    "image/png": b"\x89PNG\r\n\x1a\n",
    "image/jpeg": b"\xff\xd8\xff",
    "image/webp": b"RIFF",
    "image/gif": b"GIF8",
}


def _now() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


def _skill_dict(s: Skill, *, with_content: bool = False) -> dict:
    """技能序列化。

    列表接口不带 content（可能上百 KB，几十条会把响应撑到几 MB），
    详情接口才带。

    icon 列表里也带：它是卡片首屏要渲染的视觉元素，不带就得为每个技能
    再发一次请求。已用 128KB 上限约束，正常图标在 5~20KB。
    """
    data = {
        "id": s.id,
        "name": s.name,
        "title": s.title,
        "description": s.description,
        "version": s.version,
        "category": s.category,
        "icon": s.icon,
        "is_active": s.is_active,
        "sort_order": s.sort_order,
        "install_count": s.install_count,
        "created_at": s.created_at.isoformat() if s.created_at else None,
        "updated_at": s.updated_at.isoformat() if s.updated_at else None,
    }
    if with_content:
        data["content"] = s.content
    return data


def _validate_files(raw: object) -> list[dict]:
    """校验附加文件列表。

    返回 `[{path, content}]`；空列表表示纯单文件技能。
    """
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise BadRequestError("files 必须是数组")

    if len(raw) > MAX_FILES:
        raise BadRequestError(f"附加文件最多 {MAX_FILES} 个")

    result: list[dict] = []
    seen: set[str] = set()

    for item in raw:
        if not isinstance(item, dict):
            raise BadRequestError("files 的每一项必须是 {path, content} 对象")

        path = str(item.get("path") or "").strip().replace("\\", "/")
        content = str(item.get("content") or "")

        if not path:
            raise BadRequestError("附加文件的 path 不能为空")
        if path.startswith("/") or re.match(r"^[A-Za-z]:", path) or ".." in path:
            raise BadRequestError(f"非法文件路径（禁止绝对路径与 ..）：{path}")
        if not _FILE_PATH_RE.match(path):
            raise BadRequestError(
                f"非法文件路径：{path}。只允许 references/ 与 scripts/ 下的文件"
            )
        if path in seen:
            raise BadRequestError(f"文件路径重复：{path}")
        if path == "SKILL.md":
            # 正文由 content 字段承载，重复存一份会出现两个真相来源
            raise BadRequestError("SKILL.md 不应出现在 files 里，请用 content 字段")
        if not content.strip():
            raise BadRequestError(f"文件内容不能为空：{path}")
        if len(content) > MAX_FILE_CHARS:
            raise BadRequestError(f"文件 {path} 超过 {MAX_FILE_CHARS // 1000}KB 字符")

        seen.add(path)
        result.append({"path": path, "content": content})

    return result


async def _load_files(db: DbSession, skill_id: int) -> list[SkillFile]:
    """读取某技能的全部附加文件（按路径排序）。"""
    rows = (
        await db.execute(
            select(SkillFile)
            .where(SkillFile.skill_id == skill_id)
            .order_by(SkillFile.path)
        )
    ).scalars().all()
    return list(rows)


async def _replace_files(db: DbSession, skill_id: int, files: list[dict]) -> None:
    """用新列表整体替换附加文件。

    为什么整体替换而不是逐条 diff：文件数量在几十个量级，
    整体删+建最直白，也不会出现「改了 A 忘了删 B」的残留。
    """
    await db.execute(delete(SkillFile).where(SkillFile.skill_id == skill_id))
    if not files:
        return

    now = _now()
    for item in files:
        db.add(
            SkillFile(
                skill_id=skill_id,
                path=item["path"],
                content=item["content"],
                created_at=now,
                updated_at=now,
            )
        )


def _validate_icon(raw: object) -> str | None:
    """校验图标 data URL，返回归一化后的字符串（None 表示清除）。

    安全要点：
    1. **只认位图**（png/jpeg/webp/gif），不收 SVG——SVG 能内嵌
       `<script>`，直接渲染进页面就是存储型 XSS。
    2. **校验文件头魔数**，不能只信 data URL 里声明的 MIME：
       声明 `image/png` 但内容是 HTML 的话，浏览器按 MIME 渲染仍可能出事。
    3. 限制解码后大小，避免塞一个几十 MB 的图把列表响应撑爆。
    """
    if raw is None or raw == "":
        return None
    if not isinstance(raw, str):
        raise BadRequestError("icon 必须是 data URL 字符串")

    if not raw.startswith("data:"):
        raise BadRequestError("icon 必须是 data URL（data:image/png;base64,...）")

    try:
        header, payload = raw.split(",", 1)
    except ValueError as exc:
        raise BadRequestError("icon 格式不合法") from exc

    if ";base64" not in header:
        raise BadRequestError("icon 必须是 base64 编码")

    mime = header[5:].split(";")[0].strip().lower()
    if mime not in ICON_SIGNATURES:
        raise BadRequestError(
            f"不支持的图标格式：{mime}。只允许 PNG / JPEG / WebP / GIF（不支持 SVG）"
        )

    try:
        decoded = base64.b64decode(payload, validate=True)
    except Exception as exc:  # noqa: BLE001
        raise BadRequestError("icon 不是合法的 base64 数据") from exc

    if len(decoded) > MAX_ICON_BYTES:
        raise BadRequestError(f"图标不能超过 {MAX_ICON_BYTES // 1024}KB")

    if not decoded.startswith(ICON_SIGNATURES[mime]):
        raise BadRequestError("图标内容与声明的格式不符（文件头校验失败）")

    # 统一重编码：去掉 data URL 里可能夹带的其他参数，避免奇怪的自定义头
    return f"data:{mime};base64,{base64.b64encode(decoded).decode()}"


def _validate_payload(payload: dict, *, require_all: bool) -> dict:
    """校验并归一化写入字段。

    require_all=True 用于创建（name / title / description / content 必填），
    False 用于更新（只校验传入的字段）。
    """
    result: dict = {}

    if "name" in payload or require_all:
        name = str(payload.get("name") or "").strip()
        if not name:
            raise BadRequestError("技能名必填")
        if not _NAME_RE.match(name):
            raise BadRequestError("技能名只能包含字母、数字、- 和 _，且不能以符号开头")
        result["name"] = name

    if "title" in payload or require_all:
        title = str(payload.get("title") or "").strip()
        if not title:
            raise BadRequestError("展示名必填")
        if len(title) > 100:
            raise BadRequestError("展示名不能超过 100 字")
        result["title"] = title

    if "description" in payload or require_all:
        description = str(payload.get("description") or "").strip()
        if not description:
            raise BadRequestError("描述必填（决定模型是否自动选中该技能）")
        result["description"] = description

    if "content" in payload or require_all:
        content = str(payload.get("content") or "")
        if not content.strip():
            raise BadRequestError("技能正文必填")
        if len(content) > MAX_CONTENT_CHARS:
            raise BadRequestError(f"正文不能超过 {MAX_CONTENT_CHARS // 1000}KB 字符")
        result["content"] = content

    if "version" in payload:
        version = str(payload.get("version") or "").strip() or "1.0.0"
        if len(version) > 32:
            raise BadRequestError("版本号不能超过 32 字符")
        result["version"] = version

    if "category" in payload:
        result["category"] = str(payload.get("category") or "general").strip() or "general"

    if "icon" in payload:
        # 传 null / 空串 = 清除图标；传 data URL = 设置
        result["icon"] = _validate_icon(payload.get("icon"))

    if "is_active" in payload:
        result["is_active"] = bool(payload["is_active"])

    if "sort_order" in payload:
        result["sort_order"] = int(payload.get("sort_order") or 0)

    return result


@router.get("")
async def list_skills(
    _ctx: PlatformAdminContext,
    db: DbSession,
    keyword: str | None = None,
    limit: int = Query(default=200, ge=1, le=500),
) -> dict:
    """技能列表（含已下架，不含正文）。"""
    stmt = select(Skill).order_by(Skill.sort_order, Skill.id).limit(limit)
    if keyword:
        like = f"%{keyword}%"
        stmt = stmt.where(
            (Skill.name.like(like)) | (Skill.title.like(like)) | (Skill.description.like(like))
        )

    rows = list((await db.execute(stmt)).scalars().all())
    return ok({"items": [_skill_dict(s) for s in rows], "total": len(rows)})


@router.post("/import")
async def import_skill(
    ctx: PlatformAdminContext,
    db: DbSession,
    file: UploadFile = File(..., description="技能 zip 包"),
    overwrite: bool = Query(default=False, description="同名技能是否覆盖"),
) -> dict:
    """从 zip 包导入技能（新建或覆盖）。

    与 `POST ""` 的区别：那个收 JSON（正文 + 文件数组），适合手工微调；
    这个收 zip，适合把 SkillHub / Claude Skills 的现成技能包整个搬进来。

    解析规则见 `app/services/skill_package.py`：自动识别外层目录、
    读 frontmatter（兼容 name/slug、description/summary）、
    过滤测试脚本与二进制文件。

    `overwrite=false` 时同名报 409；`true` 时整体替换内容（含附加文件）。
    """
    if not (file.filename or "").lower().endswith(".zip"):
        raise BadRequestError("只支持 .zip 格式的技能包")

    data = await file.read()
    if not data:
        raise BadRequestError("上传的文件是空的")
    if len(data) > MAX_ZIP_UPLOAD_BYTES:
        raise BadRequestError(f"压缩包不能超过 {MAX_ZIP_UPLOAD_BYTES // 1024 // 1024}MB")

    try:
        parsed: ParsedPackage = parse_skill_zip(data)
    except ValueError as exc:
        raise BadRequestError(str(exc)) from exc

    # 解析出来的字段仍要过一遍原有校验，防止 zip 里塞非法 name
    if not _NAME_RE.match(parsed.name):
        raise BadRequestError(
            f"技能名「{parsed.name}」不合法：只能字母、数字、- 和 _，且不能以符号开头"
        )
    if not parsed.content.strip():
        raise BadRequestError("SKILL.md 正文为空")
    if len(parsed.content) > MAX_CONTENT_CHARS:
        raise BadRequestError(f"正文不能超过 {MAX_CONTENT_CHARS // 1000}KB 字符")
    if len(parsed.files) > MAX_FILES:
        raise BadRequestError(f"附加文件最多 {MAX_FILES} 个，当前 {len(parsed.files)} 个")

    # 逐项复校验：路径白名单、长度、重复
    files = _validate_files(parsed.files)

    existing = (
        await db.execute(select(Skill).where(Skill.name == parsed.name))
    ).scalars().first()

    if existing is not None and not overwrite:
        raise ConflictError(
            f"技能「{parsed.name}」已存在。勾选「覆盖同名技能」可替换，"
            "或先在列表里删除旧版本"
        )

    now = _now()

    if existing is not None:
        before = {**_skill_dict(existing), "content_length": len(existing.content)}
        existing.title = parsed.title
        existing.description = parsed.description
        existing.content = parsed.content
        existing.version = parsed.version
        existing.category = parsed.category
        existing.updated_at = now
        skill = existing
        await db.flush()
        await _replace_files(db, skill.id, files)
        action = "skill.import"
    else:
        skill = Skill(
            name=parsed.name,
            title=parsed.title,
            description=parsed.description,
            content=parsed.content,
            version=parsed.version,
            category=parsed.category,
            is_active=True,
            sort_order=0,
            install_count=0,
            created_at=now,
            updated_at=now,
        )
        db.add(skill)
        await db.flush()
        await _replace_files(db, skill.id, files)
        before = None
        action = "skill.import"

    await write_audit(
        db,
        tenant_id=ctx.tenant_id,
        user_id=ctx.user_id,
        action=action,
        target_type="skill",
        target_id=str(skill.id),
        before=before,
        after={
            **_skill_dict(skill),
            "content_length": len(skill.content),
            "files": [f["path"] for f in files],
            "skipped": parsed.skipped,
        },
    )
    await db.commit()

    return ok(
        {
            **_skill_dict(skill, with_content=True),
            "files": files,
            "skipped": parsed.skipped,
            "created": existing is None,
        }
    )


@router.post("/icon")
async def upload_skill_icon(
    _ctx: PlatformAdminContext,
    file: UploadFile = File(..., description="图标图片（PNG / JPEG / WebP / GIF）"),
) -> dict:
    """上传技能图标，返回 data URL。

    独立成接口而不是塞进 create/update 的 JSON：图片是二进制，
    走 multipart 才能避免 base64 在 JSON 里二次膨胀与转义问题。
    前端拿到返回值后，把它作为 `icon` 字段随表单一起提交。

    为什么不直接落库：此时技能可能还没创建（新增流程里先传图后填表），
    没有可关联的 id。图标本身很小，暂存在前端状态里即可。
    """
    raw = await file.read()
    if not raw:
        raise BadRequestError("上传的文件是空的")
    if len(raw) > MAX_ICON_BYTES:
        raise BadRequestError(f"图标不能超过 {MAX_ICON_BYTES // 1024}KB")

    # 用文件头判断真实类型，不信 content_type（客户端可随意伪造）
    mime = None
    for candidate, signature in ICON_SIGNATURES.items():
        if raw.startswith(signature):
            mime = candidate
            break
    if mime is None:
        raise BadRequestError(
            "不支持的图片格式。只允许 PNG / JPEG / WebP / GIF（不支持 SVG）"
        )

    data_url = f"data:{mime};base64,{base64.b64encode(raw).decode()}"
    return ok({"icon": data_url, "mime": mime, "size": len(raw)})


@router.get("/{skill_id}")
async def get_skill(skill_id: int, _ctx: PlatformAdminContext, db: DbSession) -> dict:
    """技能详情（含正文与附加文件，供编辑回填）。"""
    skill = (await db.execute(select(Skill).where(Skill.id == skill_id))).scalars().first()
    if skill is None:
        raise NotFoundError("技能不存在")

    files = await _load_files(db, skill_id)
    return ok(
        {
            **_skill_dict(skill, with_content=True),
            "files": [{"path": f.path, "content": f.content} for f in files],
        }
    )


@router.post("")
async def create_skill(payload: dict, ctx: PlatformAdminContext, db: DbSession) -> dict:
    """新增技能。"""
    fields = _validate_payload(payload, require_all=True)
    files = _validate_files(payload.get("files"))

    exists = (
        await db.execute(select(Skill).where(Skill.name == fields["name"]))
    ).scalars().first()
    if exists is not None:
        raise ConflictError(f"技能名「{fields['name']}」已存在")

    now = _now()
    skill = Skill(
        name=fields["name"],
        title=fields["title"],
        description=fields["description"],
        content=fields["content"],
        version=fields.get("version", "1.0.0"),
        category=fields.get("category", "general"),
        icon=fields.get("icon"),
        is_active=fields.get("is_active", True),
        sort_order=fields.get("sort_order", 0),
        install_count=0,
        created_at=now,
        updated_at=now,
    )
    db.add(skill)
    await db.flush()

    await _replace_files(db, skill.id, files)

    await write_audit(
        db,
        tenant_id=ctx.tenant_id,
        user_id=ctx.user_id,
        action="skill.create",
        target_type="skill",
        target_id=str(skill.id),
        # 审计只记元信息，正文可能几十 KB，进审计表会把日志表撑爆
        after={
            **_skill_dict(skill),
            "content_length": len(skill.content),
            "files": [f["path"] for f in files],
        },
    )
    await db.commit()
    return ok(
        {
            **_skill_dict(skill, with_content=True),
            "files": files,
        }
    )


@router.patch("/{skill_id}")
async def update_skill(
    skill_id: int, payload: dict, ctx: PlatformAdminContext, db: DbSession
) -> dict:
    """修改技能（含上下架）。"""
    skill = (await db.execute(select(Skill).where(Skill.id == skill_id))).scalars().first()
    if skill is None:
        raise NotFoundError("技能不存在")

    before = {**_skill_dict(skill), "content_length": len(skill.content)}
    fields = _validate_payload(payload, require_all=False)
    # files 未传 = 不改附加文件（与「传空数组 = 删光」区分开）
    files = _validate_files(payload["files"]) if "files" in payload else None

    # 改名要查重（name 是唯一键，也是客户端安装目录名）
    if "name" in fields and fields["name"] != skill.name:
        exists = (
            await db.execute(
                select(Skill).where(Skill.name == fields["name"], Skill.id != skill.id)
            )
        ).scalars().first()
        if exists is not None:
            raise ConflictError(f"技能名「{fields['name']}」已存在")

    for key, value in fields.items():
        setattr(skill, key, value)
    skill.updated_at = _now()

    if files is not None:
        await _replace_files(db, skill.id, files)

    # 上下架单独记一种 action，便于审计页按「谁把技能下线了」筛
    action = "skill.publish" if set(fields) == {"is_active"} else "skill.update"

    after = {**_skill_dict(skill), "content_length": len(skill.content)}
    if files is not None:
        after["files"] = [f["path"] for f in files]

    await write_audit(
        db,
        tenant_id=ctx.tenant_id,
        user_id=ctx.user_id,
        action=action,
        target_type="skill",
        target_id=str(skill.id),
        before=before,
        after=after,
    )
    await db.commit()

    current = await _load_files(db, skill.id)
    return ok(
        {
            **_skill_dict(skill, with_content=True),
            "files": [{"path": f.path, "content": f.content} for f in current],
        }
    )


@router.delete("/{skill_id}")
async def delete_skill(skill_id: int, ctx: PlatformAdminContext, db: DbSession) -> dict:
    """删除技能（硬删，与套餐/模型一致）。

    已安装到本地的副本不受影响：客户端不会因为平台删除就清用户磁盘，
    那是用户本机的资产。
    """
    skill = (await db.execute(select(Skill).where(Skill.id == skill_id))).scalars().first()
    if skill is None:
        raise NotFoundError("技能不存在")

    await write_audit(
        db,
        tenant_id=ctx.tenant_id,
        user_id=ctx.user_id,
        action="skill.delete",
        target_type="skill",
        target_id=str(skill.id),
        before={**_skill_dict(skill), "content_length": len(skill.content)},
    )
    # 先删子表再删主表：没有级联约束，顺序反了会留下孤儿行
    await db.execute(delete(SkillFile).where(SkillFile.skill_id == skill.id))
    await db.delete(skill)
    await db.commit()
    return ok({"id": skill_id})
