/**
 * 技能（Skill）扫描与读取（主进程）。
 *
 * 技能 = 一个目录 + 其中的 SKILL.md。SKILL.md 顶部是可选的 YAML
 * frontmatter（name / description），正文是给模型看的操作说明。
 *
 * 两阶段加载（与 Trae 等工具一致）：
 * 1. 清单阶段：只把 name + description 注入系统提示，常驻但便宜；
 * 2. 命中阶段：模型判断某个技能相关时调 read_skill 读全文。
 *
 * 安全红线：技能可能放在 userData 下（项目根之外），不能复用 fs.ts 的
 * resolveInRoot。因此这里维护「扫描结果 → 绝对路径」的内部映射，
 * 渲染层只能传技能名与相对文档路径，**永远不能传绝对路径**。
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'

import { app } from 'electron'

import type {
  InstalledSkillRecord,
  SkillInstallParams,
  SkillReadResult,
  SkillSummary,
} from '../../shared/ipc.js'

/** 单个技能文件读取上限 */
const MAX_SKILL_BYTES = 512 * 1024 // 512KB
/** 返回给模型的正文字符上限（防止超长技能灌爆上下文） */
const MAX_SKILL_CHARS = 60_000
/**
 * 安装时的正文长度上限。
 *
 * 必须与后端 `MAX_CONTENT_CHARS`（200_000）对齐或更宽：
 * 后端能存进去的内容，桌面端就必须能装下来，否则运营侧完全无感知。
 */
const MAX_INSTALL_CONTENT_CHARS = 200_000
/**
 * 技能内文件数量上限。
 *
 * 与后端 `MAX_FILES` 对齐：真实技能包最多 60 个文件（lark-drive），
 * 加上 scripts/ 会更多，因此留到 200。
 */
const MAX_DOC_ENTRIES = 200
/**
 * 目录扫描深度上限（相对技能目录）。
 *
 * 真实技能存在 `references/card/components/*.md` 这种四层结构
 * （lark-im 有 27 个组件文档），深度 3 会整层读不到。
 * 从 walk(skillDir, 1) 起算，到第 4 层目录需要 5。
 */
const MAX_DOC_DEPTH = 6
/** 已安装记录文件名（放在 userData/skills 下，与技能目录同级） */
const INSTALLED_INDEX = '_installed.json'

/**
 * 技能名白名单。
 *
 * 名字会直接作为目录名，必须与后端 `admin/skills.py` 的 `_NAME_RE`
 * 保持一致：两处都校验，任一端口被绕过都不会写出非法目录。
 */
const SKILL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/

/**
 * 技能文件路径白名单。
 *
 * 与后端 `admin/skills.py` 的 `_FILE_PATH_RE` 同规则，两处都校验：
 * 后端挡住运营误填，主进程挡住「后端被绕过」或「旧数据里混进非法路径」。
 *
 * 允许：
 * - `references/**`、`scripts/**`：可任意层级嵌套
 *   （lark-im 有 references/card/components/ 三层）
 * - 顶层辅助 `.md`：pdf 技能有 REFERENCE.md / FORMS.md，正文直接引用
 *
 * 仍禁止：绝对路径、盘符、`..`、隐藏文件（`.` 开头）、`SKILL.md`。
 */
const SKILL_FILE_PATH_RE = new RegExp(
  '^(?:' +
    // 目录内文件
    '(?:references|scripts)/(?:[A-Za-z0-9_][A-Za-z0-9_.-]*/)*' +
    '[A-Za-z0-9_][A-Za-z0-9_.-]{0,120}\\.[A-Za-z0-9]{1,10}' +
    '|' +
    // 顶层辅助文档
    '[A-Za-z0-9_][A-Za-z0-9_.-]{0,120}\\.md' +
    ')$',
)

/** 项目级技能目录（相对项目根） */
export const PROJECT_SKILLS_DIR = '.zhiyao/skills'

/** 用户级技能目录（绝对路径） */
function userSkillsDir(): string {
  return path.join(app.getPath('userData'), 'skills')
}

/** 解析结果 */
interface ParsedSkillFile {
  meta: Record<string, string>
  /** metadata.requires.bins：依赖的外部命令 */
  bins: string[]
  body: string
}

/**
 * 解析 frontmatter。
 *
 * 支持实际会用到的子集：
 * - `key: value`（值可带引号）—— 第一层字段
 * - `key: >` / `key: |` 块标量（多行 description 的常见写法）
 * - `metadata.requires.bins`（一层嵌套）—— 技能依赖的外部命令
 *
 * 缩进行默认不当作新字段（它们属于上一层的键）。唯一的例外是
 * `metadata` 下面：Trae 生态把依赖声明写在那里，漏掉会导致模型
 * 不知道技能需要什么工具，执行时报 command not found 却无法归因。
 *
 * 不引第三方 YAML 库：真正参与决策的字段只有寥寥几个，
 * 为它们引入完整解析器不划算，也扩大了依赖面。
 */
export function parseFrontmatter(raw: string): ParsedSkillFile {
  const text = raw.replace(/\r\n/g, '\n')
  if (!text.startsWith('---\n')) {
    return { meta: {}, bins: [], body: text }
  }

  const end = text.indexOf('\n---', 4)
  if (end === -1) {
    return { meta: {}, bins: [], body: text }
  }

  const header = text.slice(4, end).split('\n')
  const body = text.slice(end + 4).replace(/^\n+/, '')

  const meta: Record<string, string> = {}
  let bins: string[] = []
  /** 当前所处的顶层键：缩进行据此判断自己属于谁 */
  let parentKey = ''
  /** metadata 下当前所处的子键（如 requires） */
  let metaKey = ''
  /** bins 写成多行短横线列表时的收集缓冲 */
  let pendingBinsList = false

  for (let i = 0; i < header.length; i++) {
    const line = header[i]!

    // ---------- 缩进行：属于上一个键，默认忽略 ----------
    if (/^\s/.test(line)) {
      if (line.trim() === '') continue

      // 只有 metadata 下面需要往下看（bins 埋在 metadata.requires 里）
      if (parentKey === 'metadata') {
        // bins 的多行列表：`  - lark-cli`
        if (pendingBinsList) {
          const item = /^\s*-\s*(.+)$/.exec(line)
          if (item) {
            const value = unquote(item[1]!.trim())
            if (value) bins.push(value)
            continue
          }
          pendingBinsList = false
        }

        const nested = /^\s+([A-Za-z0-9_-]+):\s*(.*)$/.exec(line)
        if (!nested) continue

        const key = nested[1]!
        const value = (nested[2] ?? '').trim()

        if (key === 'requires') {
          metaKey = 'requires'
          continue
        }

        if (metaKey === 'requires' && key === 'bins') {
          if (value) {
            bins = parseInlineList(value)
          } else {
            // 空值 → 后面可能跟着短横线列表
            pendingBinsList = true
          }
        }
      }
      continue
    }

    if (line.trim() === '') continue

    const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line)
    if (!match) continue

    const key = match[1]!
    const value = match[2]!.trim()

    // 进入新的顶层键：重置嵌套状态
    parentKey = key
    metaKey = ''
    pendingBinsList = false

    if (value === '>' || value === '|' || value === '>-' || value === '|-') {
      // 收集后续缩进行作为块标量
      const collected: string[] = []
      let j = i + 1
      while (j < header.length) {
        const next = header[j]!
        if (next.trim() === '') {
          collected.push('')
          j++
          continue
        }
        if (!/^\s/.test(next)) break
        collected.push(next.replace(/^\s{1,4}/, ''))
        j++
      }
      i = j - 1
      meta[key] = value.startsWith('|')
        ? collected.join('\n').trim()
        : collected.join(' ').replace(/\s+/g, ' ').trim()
      continue
    }

    meta[key] = unquote(value)
  }

  return { meta, bins, body }
}

/**
 * 解析行内数组：`["lark-cli"]` / `["a", "b"]`。
 *
 * 也兼容不加方括号的 `a, b`——有些作者会省掉括号。
 */
function parseInlineList(raw: string): string[] {
  const inner = raw.trim().replace(/^\[/, '').replace(/\]$/, '')
  if (!inner.trim()) return []
  return inner
    .split(',')
    .map((s) => unquote(s.trim()))
    .filter(Boolean)
}

/** 去掉包裹的引号 */
function unquote(value: string): string {
  if (value.length >= 2) {
    const first = value[0]
    const last = value[value.length - 1]
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return value.slice(1, -1)
    }
  }
  return value
}

/** 判断目录项是否可作为技能（含 SKILL.md） */
async function isSkillDir(dir: string): Promise<boolean> {
  try {
    const stat = await fs.stat(path.join(dir, 'SKILL.md'))
    return stat.isFile()
  } catch {
    return false
  }
}

/** 列出某目录下的子目录名 */
async function listSubDirs(dir: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true })
    return entries.filter((e) => e.isDirectory()).map((e) => e.name)
  } catch {
    return []
  }
}

/** 读取并解析一个技能的 SKILL.md */
async function readSkillFile(
  dir: string,
  fallbackName: string,
): Promise<{
  name: string
  description: string
  bins: string[]
  compatibility: string
  license: string
} | null> {
  try {
    const raw = await fs.readFile(path.join(dir, 'SKILL.md'), 'utf-8')
    if (raw.includes('\u0000')) return null
    const { meta, bins } = parseFrontmatter(raw)
    return {
      name: (meta.name ?? '').trim() || fallbackName,
      description: (meta.description ?? '').trim(),
      bins,
      compatibility: (meta.compatibility ?? '').trim(),
      license: (meta.license ?? '').trim(),
    }
  } catch {
    return null
  }
}

/** 技能来源 */
type SkillSource = 'project' | 'user'

/** 扫描得到的内部记录（含绝对路径，不下发渲染层） */
interface ScannedSkill extends SkillSummary {
  dir: string
}

/**
 * 扫描技能。
 *
 * 顺序：先项目级、后用户级；同名（按 name）时项目级优先。
 *
 * 用户级目录现在只用于**兼容早期安装**：新安装一律落到项目内。
 * 保留扫描是因为老用户磁盘上还有 `userData/skills` 里的技能，
 * 直接不认会让它们凭空消失。用户级技能在 UI 上标注为「旧版」，
 * 重新安装一次就会迁到项目里。
 */
async function scanSkills(projectRoot: string): Promise<ScannedSkill[]> {
  const result: ScannedSkill[] = []
  const seenNames = new Set<string>()

  const sources: Array<{ source: SkillSource; dir: string }> = [
    { source: 'project', dir: path.join(projectRoot, PROJECT_SKILLS_DIR) },
    { source: 'user', dir: userSkillsDir() },
  ]

  for (const { source, dir } of sources) {
    const dirs = await listSubDirs(dir)
    for (const name of dirs) {
      const skillDir = path.join(dir, name)
      if (!(await isSkillDir(skillDir))) continue

      const parsed = await readSkillFile(skillDir, name)
      if (!parsed) continue
      if (seenNames.has(parsed.name)) continue
      seenNames.add(parsed.name)

      result.push({
        id: `${source}:${name}`,
        name: parsed.name,
        description: parsed.description,
        source,
        dir: skillDir,
        ...(parsed.bins.length > 0 ? { bins: parsed.bins } : {}),
        ...(parsed.compatibility ? { compatibility: parsed.compatibility } : {}),
        ...(parsed.license ? { license: parsed.license } : {}),
      })
    }
  }

  return result
}

/**
 * 收集技能目录下可读的文本文件（相对路径）。
 *
 * 只收 references/ 与 scripts/ 下的文本文件：
 * - SKILL.md 是主文件，不列进「参考文档」
 * - assets/、bin/ 等目录里的二进制对模型无用，列出来只会浪费上下文
 *
 * 为什么把 scripts/ 也算进「可读文档」：模型需要读脚本源码来理解
 * 协议格式（比如 lark_sheets_df.py 本质是个 library，注释里写了用法）。
 */
async function collectDocs(skillDir: string): Promise<string[]> {
  const docs: string[] = []
  const READABLE_DIRS = new Set(['references', 'scripts'])

  async function walk(dir: string, depth: number): Promise<void> {
    if (docs.length >= MAX_DOC_ENTRIES || depth > MAX_DOC_DEPTH) return

    let entries
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }

    for (const entry of entries) {
      if (docs.length >= MAX_DOC_ENTRIES) return
      // 跳过隐藏目录（.git 等）
      if (entry.name.startsWith('.')) continue

      const abs = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        await walk(abs, depth + 1)
        continue
      }
      if (!entry.isFile()) continue

      const rel = path.relative(skillDir, abs).split(path.sep).join('/')
      // SKILL.md 是主文件，不列进「参考文档」
      if (rel === 'SKILL.md') continue

      // 顶层辅助文档（REFERENCE.md / FORMS.md）直接收
      if (!rel.includes('/')) {
        if (rel.toLowerCase().endsWith('.md')) docs.push(rel)
        continue
      }

      const top = rel.split('/')[0] ?? ''
      if (!READABLE_DIRS.has(top)) continue

      docs.push(rel)
    }
  }

  await walk(skillDir, 1)
  return docs
}

/** 列出技能清单 */
export async function listSkills(params: { root: string }): Promise<SkillSummary[]> {
  const root = params?.root
  if (!root) throw new Error('未指定项目根目录')

  const skills = await scanSkills(root)
  // 绝对路径不出主进程
  return skills.map(({ dir: _dir, ...rest }) => rest)
}

/**
 * 读取技能正文或它附带的参考文档。
 *
 * @param params.name 技能名（frontmatter 的 name，也接受扫描 id）
 * @param params.file 技能目录内的相对文档路径（省略表示 SKILL.md）
 */
export async function readSkill(params: {
  root: string
  name: string
  file?: string
}): Promise<SkillReadResult> {
  const root = params?.root
  const name = (params?.name ?? '').trim()
  if (!root) throw new Error('未指定项目根目录')
  if (!name) throw new Error('缺少技能名')

  const skills = await scanSkills(root)
  const skill = skills.find((s) => s.name === name) ?? skills.find((s) => s.id === name)
  if (!skill) {
    throw new Error(
      `未找到技能「${name}」。可用技能：${skills.map((s) => s.name).join('、') || '（无）'}`,
    )
  }

  const docs = await collectDocs(skill.dir)
  const relFile = (params.file ?? '').trim()

  if (!relFile || relFile === 'SKILL.md') {
    const raw = await readTextFile(path.join(skill.dir, 'SKILL.md'), skill.dir)
    const { meta, body } = parseFrontmatter(raw)
    const content = body.length > MAX_SKILL_CHARS ? body.slice(0, MAX_SKILL_CHARS) : body
    return {
      name: skill.name,
      description: (meta.description ?? skill.description).trim(),
      source: skill.source,
      file: 'SKILL.md',
      content,
      docs,
      truncated: body.length > MAX_SKILL_CHARS,
      ...(skill.bins && skill.bins.length > 0 ? { bins: skill.bins } : {}),
      ...(skill.compatibility ? { compatibility: skill.compatibility } : {}),
    }
  }

  const target = resolveSkillFile(skill.dir, relFile, docs, skill.name)
  const raw = await readTextFile(target, skill.dir)
  const content = raw.length > MAX_SKILL_CHARS ? raw.slice(0, MAX_SKILL_CHARS) : raw

  return {
    name: skill.name,
    description: skill.description,
    source: skill.source,
    file: relFile,
    content,
    docs,
    truncated: raw.length > MAX_SKILL_CHARS,
    // 读参考文档时也带上依赖：模型可能在读完子文档后直接执行命令
    ...(skill.bins && skill.bins.length > 0 ? { bins: skill.bins } : {}),
    ...(skill.compatibility ? { compatibility: skill.compatibility } : {}),
  }
}

/** 校验并解析技能目录内的相对文件路径 */
function resolveSkillFile(
  skillDir: string,
  relFile: string,
  docs: string[],
  skillName: string,
): string {
  if (path.isAbsolute(relFile) || /^[a-zA-Z]:/.test(relFile) || relFile.startsWith('\\\\')) {
    throw new Error(`禁止使用绝对路径: ${relFile}`)
  }
  if (relFile.includes('..')) {
    throw new Error(`路径不能包含 ..: ${relFile}`)
  }

  const normalized = relFile.split('\\').join('/')
  if (!docs.includes(normalized)) {
    throw new Error(
      `技能「${skillName}」下没有该文件: ${relFile}\n可用文件：${docs.join('、') || '（无）'}`,
    )
  }

  const abs = path.resolve(skillDir, normalized)
  const absRoot = path.resolve(skillDir)
  if (abs !== absRoot && !abs.startsWith(absRoot + path.sep)) {
    throw new Error(`路径越界: ${relFile}`)
  }
  return abs
}

/** 读取文本文件（含大小与二进制校验） */
async function readTextFile(abs: string, skillDir: string): Promise<string> {
  const absRoot = path.resolve(skillDir)
  const resolved = path.resolve(abs)
  if (resolved !== absRoot && !resolved.startsWith(absRoot + path.sep)) {
    throw new Error('路径越界')
  }

  const stat = await fs.stat(resolved)
  if (!stat.isFile()) throw new Error('目标是目录而非文件')
  if (stat.size > MAX_SKILL_BYTES) {
    throw new Error(
      `文件过大（${(stat.size / 1024).toFixed(0)}KB），超过 ${MAX_SKILL_BYTES / 1024}KB 上限`,
    )
  }

  const raw = await fs.readFile(resolved, 'utf-8')
  if (raw.includes('\u0000')) throw new Error('不支持读取二进制文件')
  return raw
}

// ==================== 安装 / 卸载（平台技能 → 本地） ====================

/**
 * 已安装记录文件路径。
 *
 * 与技能目录同级放在**项目内**（`.zhiyao/skills/_installed.json`）：
 * 安装目标从用户级改成项目级后，版本记录必须跟着项目走，
 * 否则 A 项目装过、B 项目没装，却会读到同一份记录。
 */
function installedIndexFile(projectRoot: string): string {
  return path.join(projectRoot, PROJECT_SKILLS_DIR, INSTALLED_INDEX)
}

/** 读取已安装记录（文件缺失或损坏时返回空数组） */
async function readInstalledIndex(projectRoot: string): Promise<InstalledSkillRecord[]> {
  try {
    const raw = await fs.readFile(installedIndexFile(projectRoot), 'utf-8')
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter((item): item is InstalledSkillRecord => {
      if (!item || typeof item !== 'object') return false
      const r = item as Partial<InstalledSkillRecord>
      return (
        typeof r.name === 'string' &&
        typeof r.title === 'string' &&
        typeof r.version === 'string' &&
        typeof r.installedAt === 'number'
      )
    })
  } catch {
    return []
  }
}

/** 写入已安装记录（临时文件 + rename 保证原子性） */
async function writeInstalledIndex(
  projectRoot: string,
  records: InstalledSkillRecord[],
): Promise<void> {
  const dir = path.join(projectRoot, PROJECT_SKILLS_DIR)
  await fs.mkdir(dir, { recursive: true })
  const target = installedIndexFile(projectRoot)
  const tmp = `${target}.tmp`
  await fs.writeFile(tmp, JSON.stringify(records, null, 2), 'utf-8')
  await fs.rename(tmp, target)
}

/**
 * 列出已安装的平台技能。
 *
 * 与 `listSkills` 的区别：那个扫描的是「磁盘上有什么」，
 * 这个是「通过平台安装过什么、装的哪个版本」，用于更新提示。
 */
export async function listInstalled(params: { root: string }): Promise<InstalledSkillRecord[]> {
  const root = params?.root
  if (!root) throw new Error('未指定项目根目录')
  return readInstalledIndex(root)
}

/**
 * 确保项目的 .gitignore 忽略技能目录。
 *
 * 技能装进项目后默认**不该进版本库**：内容多半是从平台下载的第三方资产，
 * 体积不小（真实技能包单个可达 500KB），提交进去会让仓库膨胀；
 * 而且每个协作者各自安装即可，没必要共享一份副本。
 *
 * 幂等：已经写过就跳过；只在缺失时追加，不重排用户已有的规则。
 */
async function ensureSkillsIgnored(projectRoot: string): Promise<void> {
  const file = path.join(projectRoot, '.gitignore')
  const entry = `${PROJECT_SKILLS_DIR}/`

  let content = ''
  try {
    content = await fs.readFile(file, 'utf-8')
  } catch {
    // 没有 .gitignore 就新建
  }

  // 匹配 `.zhiyao/skills`、`.zhiyao/skills/`、`/.zhiyao/skills/` 等写法
  const already = content
    .split(/\r?\n/)
    .some((line) => line.trim().replace(/^\//, '').replace(/\/$/, '') === PROJECT_SKILLS_DIR)
  if (already) return

  const prefix = content.length === 0 ? '' : content.endsWith('\n') ? '\n' : '\n\n'
  const block = `${prefix}# 平台安装的技能（本地资产，不随项目提交）\n${entry}\n`
  await fs.writeFile(file, content + block, 'utf-8')
}

/**
 * 安装或更新一个平台技能。
 *
 * 落到 `<项目根>/.zhiyao/skills/<name>/`：
 * - `SKILL.md`：主文件（frontmatter + 正文）
 * - `references/*.md`：附加参考文档
 *
 * 为什么装项目内而不是 userData：技能正文里会写 `python scripts/xxx.py`
 * 这种相对路径，模型的 cwd 是项目根。装项目内这些路径天然可用，
 * 不必把技能目录的绝对路径下发给渲染层（那会破坏「绝对路径不出主进程」）。
 *
 * 整目录先删后建：平台技能是只读资产，用户要改应该另存。
 * 先删是为了清掉「上一版有、这一版没有」的残留文件——
 * 只覆盖不删的话，旧 reference 会一直留在磁盘上被扫描到，
 * 用户会读到已经下线的文档。
 */
export async function installSkill(params: SkillInstallParams): Promise<InstalledSkillRecord> {
  const root = params?.root
  if (!root) throw new Error('未指定项目根目录')
  const name = (params?.name ?? '').trim()
  if (!name) throw new Error('缺少技能名')
  if (!SKILL_NAME_RE.test(name)) {
    throw new Error(`非法技能名：${name}（只能字母、数字、- 和 _）`)
  }
  if (name.startsWith('_')) {
    // 下划线开头留给内部索引文件，避免与 `_installed.json` 混淆
    throw new Error('技能名不能以下划线开头')
  }

  const description = (params.description ?? '').trim()
  const content = params.content ?? ''
  if (!description) throw new Error('技能描述不能为空')
  if (!content.trim()) throw new Error('技能正文不能为空')
  /*
   * 安装侧上限必须 ≥ 后端 MAX_CONTENT_CHARS（200_000），
   * 否则会出现「后台存得进、桌面端装不上」——运营看不到任何报错，
   * 用户点安装却失败。这里用独立常量而不是复用 MAX_SKILL_CHARS
   * （那个是「返回给模型的字符数上限」，语义不同）。
   */
  if (content.length > MAX_INSTALL_CONTENT_CHARS) {
    throw new Error(
      `技能正文过长（${content.length} 字符），超过 ${MAX_INSTALL_CONTENT_CHARS} 上限`,
    )
  }

  // 附加文件先全量校验再落盘：中途失败不会留下半个技能
  const files = params.files ?? []
  if (files.length > MAX_DOC_ENTRIES) {
    throw new Error(`附加文件过多（${files.length} 个），超过 ${MAX_DOC_ENTRIES} 上限`)
  }
  const seen = new Set<string>()
  for (const file of files) {
    const relPath = (file?.path ?? '').trim().replace(/\\/g, '/')
    if (!SKILL_FILE_PATH_RE.test(relPath)) {
      throw new Error(
        `非法文件路径：${file?.path}（只允许 references/ 或 scripts/ 下的文件，支持子目录）`,
      )
    }
    if (relPath === 'SKILL.md') {
      // 正文由 content 字段承载，重复存一份会出现两个真相来源
      throw new Error('SKILL.md 不应出现在 files 里，请用 content 字段')
    }
    if (seen.has(relPath)) throw new Error(`文件路径重复：${relPath}`)
    if (!(file.content ?? '').trim()) throw new Error(`文件内容不能为空：${relPath}`)
    seen.add(relPath)
  }

  /*
   * 拼装 SKILL.md。
   *
   * description 用 YAML 单行双引号包裹并转义：技能描述里常带冒号
   * （「场景：xxx」），裸写会让 frontmatter 解析错位。
   * 用 JSON.stringify 生成双引号字符串，其转义规则与 YAML 双引号兼容。
   */
  const frontmatter = [
    '---',
    `name: ${name}`,
    `description: ${JSON.stringify(description)}`,
    `version: ${(params.version ?? '1.0.0').trim() || '1.0.0'}`,
    '---',
    '',
    `<!-- 由平台安装：${(params.title ?? name).trim() || name} -->`,
    '',
  ].join('\n')

  const dir = path.join(root, PROJECT_SKILLS_DIR, name)
  const absRoot = path.resolve(root, PROJECT_SKILLS_DIR)
  const target = path.resolve(dir)
  if (target === absRoot || !target.startsWith(absRoot + path.sep)) {
    throw new Error(`路径越界：${name}`)
  }

  // 整目录重建（见上方注释：要清掉旧版本残留）
  await fs.rm(target, { recursive: true, force: true })
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, 'SKILL.md'), `${frontmatter}${content.trimEnd()}\n`, 'utf-8')

  for (const file of files) {
    const relPath = (file.path ?? '').trim().replace(/\\/g, '/')
    const filePath = path.join(dir, relPath)
    // 二次校验：即使白名单正则被绕过，路径也必须在技能目录内
    const resolved = path.resolve(filePath)
    if (!resolved.startsWith(target + path.sep)) {
      throw new Error(`路径越界：${relPath}`)
    }
    await fs.mkdir(path.dirname(resolved), { recursive: true })
    await fs.writeFile(resolved, (file.content ?? '').trimEnd() + '\n', 'utf-8')
  }

  const record: InstalledSkillRecord = {
    name,
    title: (params.title ?? name).trim() || name,
    version: (params.version ?? '1.0.0').trim() || '1.0.0',
    installedAt: Date.now(),
  }

  const records = await readInstalledIndex(root)
  const next = records.filter((r) => r.name !== name)
  next.push(record)
  await writeInstalledIndex(root, next)

  // 装进项目就顺手把忽略规则写好，避免用户把第三方技能误提交
  await ensureSkillsIgnored(root).catch(() => undefined)

  return record
}

/**
 * 卸载一个平台技能。
 *
 * 删项目目录，并顺手清理同名的用户级历史安装——早期版本装到
 * `userData/skills`，升级后那些残留会一直被扫描到，用户点了卸载
 * 却还能看到技能。清理是幂等的，目录不存在也不报错。
 */
export async function uninstallSkill(params: { root: string; name: string }): Promise<null> {
  const root = params?.root
  if (!root) throw new Error('未指定项目根目录')
  const name = (params?.name ?? '').trim()
  if (!name) throw new Error('缺少技能名')
  if (!SKILL_NAME_RE.test(name)) {
    throw new Error(`非法技能名：${name}`)
  }

  const dir = path.join(root, PROJECT_SKILLS_DIR, name)
  const absRoot = path.resolve(root, PROJECT_SKILLS_DIR)
  const target = path.resolve(dir)
  if (target === absRoot || !target.startsWith(absRoot + path.sep)) {
    throw new Error(`路径越界：${name}`)
  }

  await fs.rm(target, { recursive: true, force: true })

  // 旧版本装在用户级目录，一并清掉，避免卸载后仍然可见
  const legacy = path.join(userSkillsDir(), name)
  const legacyRoot = path.resolve(userSkillsDir())
  const legacyTarget = path.resolve(legacy)
  if (legacyTarget !== legacyRoot && legacyTarget.startsWith(legacyRoot + path.sep)) {
    await fs.rm(legacyTarget, { recursive: true, force: true }).catch(() => undefined)
  }

  const records = await readInstalledIndex(root)
  await writeInstalledIndex(
    root,
    records.filter((r) => r.name !== name),
  )

  return null
}
