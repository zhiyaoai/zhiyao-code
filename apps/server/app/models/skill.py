"""平台技能（Skill）定义。

对标 Trae 的「插件市场 → 技能」：由平台运营在管理端维护，
桌面端浏览并安装到本地（userData/skills），供 Agent 按需加载。

为什么存在后端而不是随客户端分发：
- 技能内容是「运营资产」，改文案/补步骤要对所有用户立即生效，
  不能等客户端发版
- 用户换设备后重装即可恢复，不需要重新找技能包

为什么用 TEXT 列存正文而不是文件包：
- 技能本体就是一个 SKILL.md（几 KB 的 Markdown），不是二进制资产
- 存 TEXT 可以完全避开文件上传依赖（python-multipart）、
  对象存储与容器持久卷三个基础设施缺口
- 多文件（references/）留后路：后续加 skill_files 子表即可，
  不需要改本表结构

平台级表（无 tenant_id）：技能对所有工作区可见，
与 Plan / CreditPackage 同类，必须用 DbSession 而非 TenantSession。
"""

from __future__ import annotations

from datetime import datetime

from sqlalchemy import (
    BigInteger,
    Boolean,
    DateTime,
    Integer,
    String,
    Text,
    UniqueConstraint,
)
from sqlalchemy.dialects.mysql import LONGTEXT, MEDIUMTEXT
from sqlalchemy.orm import Mapped, mapped_column

from app.core.database import Base
from app.models.tenant import BigIntPK

"""
长文本列类型。

MySQL 的 TEXT 只有 64KB，而真实技能文档实测有 61.9KB（lark-sheets-write-cells.md）、
单篇脚本有 233KB。用 TEXT 会在导入时报 "Data too long" 或被静默截断。
MEDIUMTEXT 上限 16MB，足够容纳任何技能资产。

SQLite 没有这个区分（TEXT 无长度限制），因此用 variant 只在 MySQL 下生效。
"""
LONG_TEXT = Text().with_variant(MEDIUMTEXT(), "mysql")

"""
图标列：存 data URL（`data:image/png;base64,...`）。

为什么不存文件路径 + 静态目录：
- 当前部署没有对象存储，也没有容器持久卷，写本地磁盘重启即丢
- 图标要随技能一起删，存 DB 天然满足（删行即删图标）
- 图标本身很小（限制 128KB），base64 后约 170KB，LONGTEXT 足够

用 LONGTEXT 而不是 MEDIUMTEXT：MySQL 的 MEDIUMTEXT 上限 16MB 本来够用，
但图标是「一行一个大字段」，用 LONGTEXT 免去将来放宽上限时再改表。
"""
ICON_TEXT = Text().with_variant(LONGTEXT(), "mysql")


class Skill(Base):
    """一个可安装的技能。

    name 是唯一标识，同时也是桌面端落盘的目录名
    （`<userData>/skills/<name>/SKILL.md`），因此限制为
    文件系统安全字符：字母、数字、连字符、下划线。

    多文件（references/）由 SkillFile 子表承载：SKILL.md 是索引，
    分主题的参考文档按需读取（渐进式加载，避免几百 KB 全进上下文）。
    """

    __tablename__ = "skills"

    id: Mapped[int] = mapped_column(BigIntPK, primary_key=True, autoincrement=True)
    name: Mapped[str] = mapped_column(
        String(64),
        nullable=False,
        unique=True,
        index=True,
        comment="技能标识，同时作为安装目录名",
    )
    title: Mapped[str] = mapped_column(String(100), nullable=False, comment="展示名")
    description: Mapped[str] = mapped_column(
        LONG_TEXT,
        nullable=False,
        comment="注入系统提示的描述，决定模型是否自动选中",
    )
    content: Mapped[str] = mapped_column(
        LONG_TEXT, nullable=False, comment="SKILL.md 正文（不含 frontmatter）"
    )
    version: Mapped[str] = mapped_column(
        String(32), nullable=False, default="1.0.0", comment="语义化版本，用于客户端更新检查"
    )
    category: Mapped[str] = mapped_column(
        String(32), nullable=False, default="general", comment="分类，用于前台筛选"
    )
    icon: Mapped[str | None] = mapped_column(
        ICON_TEXT,
        nullable=True,
        comment="图标 data URL（data:image/png;base64,...），运营后台上传",
    )
    is_active: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=True, comment="下架后客户端不可见、不可安装"
    )
    sort_order: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    install_count: Mapped[int] = mapped_column(
        Integer, nullable=False, default=0, comment="安装次数（客户端安装时上报）"
    )
    created_at: Mapped[datetime] = mapped_column(DateTime, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime, nullable=False)


class SkillFile(Base):
    """技能的附加文件（references/ 下的参考文档）。

    为什么不把多文件塞进 Skill.content 的 JSON：
    - 单文件编辑（改一份 reference）要读改写整个 JSON，并发下容易互相覆盖
    - 数据库层无法对「路径唯一」做约束，重复路径只能靠应用层兜
    - 列表/详情需要按路径筛选时，JSON 只能全量取回再过滤

    子表形态让「一份文档 = 一行」：
    - (skill_id, path) 唯一约束直接挡住重复路径
    - 删除/更新单个文件是精确的 DELETE/UPDATE，不动其他文件

    关于 scripts/：技能包里的脚本照收（否则 lark-sheets、office-plugin 这类
    真实技能无法完整分发），但当前运行时**不保证可执行**——桌面端没有沙箱，
    执行脚本与执行任意本地命令同风险。技能正文里若要求跑脚本，模型会看到
    依赖提示并告知用户，而不是静默失败。
    """

    __tablename__ = "skill_files"
    __table_args__ = (
        UniqueConstraint("skill_id", "path", name="uq_skill_files_skill_path"),
    )

    id: Mapped[int] = mapped_column(BigIntPK, primary_key=True, autoincrement=True)
    skill_id: Mapped[int] = mapped_column(
        BigInteger, nullable=False, index=True, comment="所属技能"
    )
    path: Mapped[str] = mapped_column(
        String(255),
        nullable=False,
        comment="技能目录内的相对路径，如 references/api.md",
    )
    content: Mapped[str] = mapped_column(LONG_TEXT, nullable=False, comment="文件正文")
    created_at: Mapped[datetime] = mapped_column(DateTime, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime, nullable=False)
