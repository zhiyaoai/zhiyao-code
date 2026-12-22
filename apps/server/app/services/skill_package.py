"""技能包（zip）解析。

对标 Claude API 的 `POST /v1/skills`：上传一个 zip，平台自己拆成
「SKILL.md 正文 + 其余文件」入库。与我们的 JSON 表单相比，
这是唯一能承载真实技能包（几十个文件、几百 KB）的形态。

设计要点：

1. **不信任 zip 内容**。路径必须过白名单，且解压前先看条目名——
   `../../etc/passwd` 这种 zip slip 是经典漏洞。
2. **目录结构自动识别**。zip 有两种常见形态：
   - 平铺：`SKILL.md` + `references/...`
   - 带一层目录：`my-skill/SKILL.md` + `my-skill/references/...`
   后者是 `zip -r x.zip x/` 的产物，Claude 官方文档明确要求
   「all files must be in the same top-level directory」，两种都要认。
3. **frontmatter 字段映射**。Agent Skills 标准用 `name` / `description`，
   SkillHub 用 `slug` / `displayName` / `summary`。两种都读，
   否则从 SkillHub 下的包要人工改一遍才能导入。
4. **不收测试脚本**。实测 lark-slides 的 `xml_lint_test.py` 有 202KB，
   占整个技能体积的一半，对模型毫无用处。
"""

from __future__ import annotations

import io
import re
import zipfile
from dataclasses import dataclass, field

# 单个文件解压后上限（防 zip 炸弹）：技能包实测最大 557KB
MAX_ENTRY_BYTES = 2 * 1024 * 1024
# 整个包解压后总上限
MAX_TOTAL_BYTES = 20 * 1024 * 1024
# 条目数上限（含目录）
MAX_ZIP_ENTRIES = 1000

# 需要跳过的垃圾文件：压缩工具自带的元数据、系统文件
IGNORED_NAMES = {".DS_Store", "Thumbs.db", "__MACOSX"}
IGNORED_PREFIXES = ("__MACOSX/", ".git/", ".idea/", ".vscode/")

# 测试文件：真实技能包里它们可能占一半体积，且对模型无用
TEST_FILE_RE = re.compile(r"(^|/)(test_[^/]*|[^/]*_test)\.(py|js|ts|mjs)$")

# 允许入库的子目录
ALLOWED_DIRS = ("references", "scripts")
# 顶层允许的辅助文档后缀：pdf 技能有 REFERENCE.md / FORMS.md，
# 正文里直接引用它们，不收就是半残的技能
ALLOWED_TOP_SUFFIX = ".md"


@dataclass
class ParsedPackage:
    """解析后的技能包。"""

    name: str
    """技能标识，来自 frontmatter 的 name / slug，兜底用目录名"""

    title: str
    """展示名，来自 displayName / title，兜底用 name"""

    description: str
    """描述，来自 description / summary"""

    version: str
    """版本号"""

    content: str
    """SKILL.md 正文（已剥离 frontmatter）"""

    files: list[dict] = field(default_factory=list)
    """其余文件：[{path, content}]，path 相对技能根目录"""

    skipped: list[str] = field(default_factory=list)
    """被跳过的文件及原因，返回给运营看"""

    license: str = ""
    category: str = "general"


def _unquote(value: str) -> str:
    """去掉 YAML 值两侧的引号。"""
    if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
        return value[1:-1]
    return value


def parse_frontmatter(raw: str) -> tuple[dict[str, str], str]:
    """解析 SKILL.md 的 frontmatter。

    只取第一层键值（技能元数据都在这一层），支持 `>` / `|` 块标量
    ——多行 description 在真实技能里很常见。
    """
    text = raw.replace("\r\n", "\n")
    if not text.startswith("---\n"):
        return {}, text

    end = text.find("\n---", 4)
    if end == -1:
        return {}, text

    header = text[4:end].split("\n")
    body = text[end + 4:].lstrip("\n")

    meta: dict[str, str] = {}
    i = 0
    while i < len(header):
        line = header[i]
        i += 1

        # 缩进行属于上一个键，元数据用不到
        if not line or line[0] in (" ", "\t"):
            continue

        match = re.match(r"^([A-Za-z0-9_-]+):\s*(.*)$", line)
        if not match:
            continue

        key = match.group(1)
        value = match.group(2).strip()

        # 块标量：收集后续缩进行
        if value in (">", "|", ">-", "|-"):
            collected: list[str] = []
            while i < len(header):
                nxt = header[i]
                if nxt.strip() == "":
                    collected.append("")
                    i += 1
                    continue
                if not nxt.startswith((" ", "\t")):
                    break
                collected.append(nxt.lstrip())
                i += 1
            joined = (
                "\n".join(collected).strip()
                if value.startswith("|")
                else " ".join(x for x in collected if x).strip()
            )
            meta[key] = joined
            continue

        meta[key] = _unquote(value)

    return meta, body


def _normalize_entry(name: str) -> str | None:
    """归一化 zip 条目名；返回 None 表示应跳过。"""
    path = name.replace("\\", "/").lstrip("./")

    if not path or path.endswith("/"):
        return None
    if any(path.startswith(prefix) for prefix in IGNORED_PREFIXES):
        return None
    if path.split("/")[-1] in IGNORED_NAMES:
        return None

    # zip slip：绝对路径与 ..
    if path.startswith("/") or re.match(r"^[A-Za-z]:", path) or ".." in path.split("/"):
        return None

    return path


def _strip_root_dir(paths: list[str]) -> str:
    """识别并剥离统一的外层目录，返回技能根前缀。

    `zip -r skill.zip skill/` 会生成 `skill/SKILL.md`。
    若所有文件都在同一个顶层目录下，且该目录里才有 SKILL.md，
    就把这一层去掉，让后续路径统一相对技能根。
    """
    if "SKILL.md" in paths:
        return ""

    tops = {p.split("/")[0] for p in paths if "/" in p}
    if len(tops) != 1:
        return ""

    top = tops.pop()
    # 只有该顶层目录下存在 SKILL.md 才认为是技能根
    if f"{top}/SKILL.md" not in paths:
        return ""
    return f"{top}/"


def parse_skill_zip(data: bytes) -> ParsedPackage:
    """解析技能 zip 包。

    @throws ValueError 结构不合法（缺 SKILL.md、超限、zip 损坏等）
    """
    try:
        archive = zipfile.ZipFile(io.BytesIO(data))
    except zipfile.BadZipFile as exc:
        raise ValueError("不是有效的 zip 文件") from exc

    infos = archive.infolist()
    if len(infos) > MAX_ZIP_ENTRIES:
        raise ValueError(f"压缩包条目过多（{len(infos)} 个），上限 {MAX_ZIP_ENTRIES}")

    # 先收集合法条目（不解压），用于判断目录结构
    entries: list[tuple[zipfile.ZipInfo, str]] = []
    skipped: list[str] = []
    total = 0

    for info in infos:
        if info.is_dir():
            continue
        normalized = _normalize_entry(info.filename)
        if normalized is None:
            skipped.append(f"{info.filename}（非法路径或系统文件）")
            continue
        if info.file_size > MAX_ENTRY_BYTES:
            skipped.append(f"{normalized}（单文件超过 {MAX_ENTRY_BYTES // 1024}KB）")
            continue
        total += info.file_size
        if total > MAX_TOTAL_BYTES:
            raise ValueError(f"解压后总大小超过 {MAX_TOTAL_BYTES // 1024 // 1024}MB 上限")
        entries.append((info, normalized))

    paths = [p for _, p in entries]
    root_prefix = _strip_root_dir(paths)
    if root_prefix:
        entries = [
            (info, p[len(root_prefix):])
            for info, p in entries
            if p.startswith(root_prefix)
        ]
        paths = [p for _, p in entries]

    if "SKILL.md" not in paths:
        raise ValueError(
            "压缩包里找不到 SKILL.md。请把 SKILL.md 放在包根目录，"
            "或统一放在同一个子目录下（如 my-skill/SKILL.md）"
        )

    # 解压并分类
    skill_md = ""
    files: list[dict] = []

    for info, path in entries:
        if TEST_FILE_RE.search(path):
            skipped.append(f"{path}（测试文件）")
            continue

        try:
            raw = archive.read(info)
        except Exception as exc:  # noqa: BLE001
            skipped.append(f"{path}（读取失败：{exc}）")
            continue

        # 二进制文件不收：技能是文本资产，二进制走对象存储是另一个议题
        if b"\x00" in raw:
            skipped.append(f"{path}（二进制文件）")
            continue

        try:
            text = raw.decode("utf-8")
        except UnicodeDecodeError:
            skipped.append(f"{path}（非 UTF-8 编码）")
            continue

        if path == "SKILL.md":
            skill_md = text
            continue

        # 子目录文件只收 references/ 与 scripts/
        if "/" in path:
            top = path.split("/")[0]
            if top not in ALLOWED_DIRS:
                skipped.append(f"{path}（只收 references/ 与 scripts/）")
                continue
        # 顶层只收辅助 .md（REFERENCE.md / FORMS.md 这类）
        elif not path.lower().endswith(ALLOWED_TOP_SUFFIX):
            skipped.append(f"{path}（顶层只收 .md 辅助文档）")
            continue

        files.append({"path": path, "content": text})

    if not skill_md.strip():
        raise ValueError("SKILL.md 是空文件")

    meta, body = parse_frontmatter(skill_md)

    # 字段映射：Agent Skills 标准优先，其次 SkillHub 的写法
    name = (meta.get("name") or meta.get("slug") or "").strip()
    title = (meta.get("displayName") or meta.get("title") or "").strip()
    description = (meta.get("description") or meta.get("summary") or "").strip()
    version = (meta.get("version") or "").strip()

    # frontmatter 缺 name 时用外层目录名兜底
    if not name:
        # root_prefix 形如 "my-skill/"，去掉末尾斜杠
        name = root_prefix.rstrip("/") if root_prefix else ""

    if not name:
        raise ValueError("SKILL.md 缺少 name / slug，且无法从目录名推断")
    if not description:
        raise ValueError("SKILL.md 缺少 description / summary（决定模型何时使用该技能）")

    return ParsedPackage(
        name=name,
        title=title or name,
        description=description,
        version=version or "1.0.0",
        content=body.strip(),
        files=files,
        skipped=skipped,
        license=(meta.get("license") or "").strip(),
        category=(meta.get("category") or "general").strip() or "general",
    )
