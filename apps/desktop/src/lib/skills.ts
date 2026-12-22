/**
 * 技能（Skill）接入（渲染层）。
 *
 * 职责分三层：
 * 1. **清单注入**：把启用的技能 name + description 拼进系统提示，
 *    让模型知道有哪些技能可用（常驻成本约 200~300 字符/个）。
 * 2. **按需加载**：模型判断相关时调 read_skill 读全文（工具侧实现）。
 * 3. **手动提及**：用户在输入框 @ 某个技能时，本轮强制把全文注入消息，
 *    不必等模型自己判断。
 *
 * 技能目录与解析都在主进程（见 electron/ipc/skills.ts），
 * 这里只做「取清单 / 过滤禁用 / 拼提示词」。
 */

import { getApiBase } from '@/lib/apiClient'

import type { InstalledSkillRecord, SkillSummary } from '../../shared/ipc.js'

/** 被禁用技能名的存储键 */
const STORAGE_KEY = 'zywork.skills.disabled'

/** 技能清单项（与主进程返回一致） */
export type SkillEntry = SkillSummary

/** 读取被禁用的技能名 */
export function loadDisabledSkills(): string[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter((v): v is string => typeof v === 'string')
  } catch {
    return []
  }
}

/** 保存被禁用的技能名 */
export function saveDisabledSkills(names: string[]): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify([...new Set(names)]))
}

/** 主进程是否暴露了技能通道 */
export function isSkillsApiAvailable(): boolean {
  return Boolean(window.desktopAPI?.skills)
}

/** 拉取全部技能清单（主进程扫描，失败时返回空数组） */
export async function loadSkills(projectRoot: string): Promise<SkillEntry[]> {
  const api = window.desktopAPI?.skills
  if (!api || !projectRoot) return []

  const result = await api.list({ root: projectRoot }).catch(() => null)
  if (!result || !result.ok) return []
  return result.data
}

/** 过滤掉被禁用的技能 */
export function filterEnabled(
  skills: readonly SkillEntry[],
  disabled: readonly string[],
): SkillEntry[] {
  if (disabled.length === 0) return [...skills]
  const blocked = new Set(disabled)
  return skills.filter((s) => !blocked.has(s.name))
}

/**
 * 把技能清单拼成系统提示片段。
 *
 * 只写 name + description + 依赖信息：这是两阶段加载的「第一阶段」，
 * 目的是让模型知道「有这个东西、有什么前提」，正文由 read_skill 按需读取。
 * 没有技能时返回空字符串（不注入空段落）。
 *
 * 依赖信息（bins / compatibility）来自技能作者在 frontmatter 里的声明。
 * 我们不主动检查是否已安装——把事实摆出来，判断与执行交给模型：
 * 它执行时遇到 command not found，看到这里写着「需要命令：lark-cli」，
 * 才能正确归因为「环境缺依赖」而不是「技能写错了」。
 */
export function buildSkillManifest(skills: readonly SkillEntry[]): string {
  if (skills.length === 0) return ''

  const lines = skills.flatMap((s) => {
    const desc = s.description ? s.description.replace(/\s+/g, ' ').trim() : '（无描述）'
    // 默认都是项目级，不标注；旧版（装在应用数据目录）才需要提示
    const head = `- ${s.name}${s.source === 'user' ? '（旧版安装，建议重装到项目内）' : ''}：${desc}`

    const notes: string[] = []
    if (s.bins && s.bins.length > 0) {
      notes.push(`需要命令：${s.bins.join('、')}`)
    }
    if (s.compatibility) {
      // 截断到 120 字符：compatibility 最长允许 500 字符，
      // 全量注入会显著撑大常驻上下文；模型需要细节时可读技能正文
      const compat =
        s.compatibility.length > 120 ? `${s.compatibility.slice(0, 120)}…` : s.compatibility
      notes.push(`环境要求：${compat}`)
    }

    return notes.length > 0 ? [head, ...notes.map((n) => `  ${n}`)] : [head]
  })

  return [
    '## 可用技能（Skill）',
    '下面是当前项目可用的技能。技能是**针对特定任务的操作手册**，正文不在上下文里。',
    '当任务与某个技能的描述相关时，先调 read_skill(name) 读全文，再严格照它执行；',
    '不要只凭描述猜测内容，也不要跳过它自己发明流程。',
    '技能正文里若要求先读某个参考文档，用 read_skill(name, file) 继续读。',
    '若技能标了「需要命令」而环境里没有，那是缺依赖，不是技能写错了——',
    '向用户说明缺哪个命令，不要反复重试或改用不相干的工具硬凑。',
    '',
    ...lines,
  ].join('\n')
}

/**
 * 读取某个技能的正文（手动 @ 提及时用）。
 *
 * 返回 null 表示技能不存在或读取失败，调用方应提示用户而不是静默忽略。
 */
export async function readSkillBody(
  projectRoot: string,
  name: string,
): Promise<{ content: string; docs: string[] } | null> {
  const api = window.desktopAPI?.skills
  if (!api || !projectRoot) return null

  const result = await api.read({ root: projectRoot, name }).catch(() => null)
  if (!result || !result.ok) return null
  return { content: result.data.content, docs: result.data.docs }
}

/**
 * 把技能正文包成消息前缀。
 *
 * 用 `<skill>` 标签包裹而不是裸贴：模型要能分清「这是技能说明书」
 * 与「这是用户说的话」，否则会把手册里的示例命令当成用户需求。
 */
export function buildSkillContext(name: string, content: string): string {
  return `<skill name="${name}">\n${content.trim()}\n</skill>`
}

// ==================== 平台技能（从后端安装） ====================

/** 平台技能（后端返回的摘要） */
export interface PlatformSkill {
  id: number
  name: string
  title: string
  description: string
  version: string
  category: string
  /** 图标 data URL；null 表示运营未上传 */
  icon?: string | null
  install_count: number
  updated_at: string | null
}

/** 平台技能详情（含正文与附加文件） */
export interface PlatformSkillDetail extends PlatformSkill {
  content: string
  /** references/ 下的参考文档（安装时一并写入） */
  files?: Array<{ path: string; content: string }>
}

/** 拉取可安装的技能列表（后端，仅上架） */
export async function fetchPlatformSkills(token: string): Promise<PlatformSkill[]> {
  const base = getApiBase().replace(/\/+$/, '')
  const res = await fetch(`${base}/api/client/skills`, {
    headers: { Authorization: `Bearer ${token}` },
  })
  const json = (await res.json().catch(() => null)) as
    | { code?: number; message?: string; data?: { items?: PlatformSkill[] } }
    | null
  if (!res.ok || !json?.data) {
    throw new Error(json?.message ?? `请求失败（${res.status}）`)
  }
  return json.data.items ?? []
}

/** 拉取单个技能详情（含正文，安装时用） */
export async function fetchPlatformSkillDetail(
  token: string,
  name: string,
): Promise<PlatformSkillDetail> {
  const base = getApiBase().replace(/\/+$/, '')
  const res = await fetch(`${base}/api/client/skills/${encodeURIComponent(name)}`, {
    headers: { Authorization: `Bearer ${token}` },
  })
  const json = (await res.json().catch(() => null)) as
    | { code?: number; message?: string; data?: PlatformSkillDetail }
    | null
  if (!res.ok || !json?.data) {
    throw new Error(json?.message ?? `请求失败（${res.status}）`)
  }
  return json.data
}

/** 上报一次安装（失败静默：统计失败不该阻断安装） */
export async function reportInstalled(token: string, name: string): Promise<void> {
  const base = getApiBase().replace(/\/+$/, '')
  await fetch(`${base}/api/client/skills/${encodeURIComponent(name)}/installed`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
  }).catch(() => undefined)
}

/** 读取本地已安装记录（name → 记录）。按项目读：换项目就是另一套记录 */
export async function loadInstalledRecords(
  projectRoot: string,
): Promise<Record<string, InstalledSkillRecord>> {
  const api = window.desktopAPI?.skills
  if (!api || !projectRoot) return {}
  const result = await api.installed({ root: projectRoot }).catch(() => null)
  if (!result || !result.ok) return {}
  const map: Record<string, InstalledSkillRecord> = {}
  for (const record of result.data) map[record.name] = record
  return map
}

/** 判断平台版本是否比本地新（简单语义化比较，够用即可） */
export function isNewerVersion(remote: string, local: string): boolean {
  const parse = (v: string): number[] =>
    v
      .split('.')
      .map((part) => Number.parseInt(part, 10))
      .map((n) => (Number.isFinite(n) ? n : 0))

  const a = parse(remote)
  const b = parse(local)
  const len = Math.max(a.length, b.length)
  for (let i = 0; i < len; i++) {
    const x = a[i] ?? 0
    const y = b[i] ?? 0
    if (x > y) return true
    if (x < y) return false
  }
  return false
}

/** 安装平台技能（下载正文 → 主进程落盘到项目 → 上报统计） */
export async function installPlatformSkill(
  token: string,
  projectRoot: string,
  name: string,
): Promise<InstalledSkillRecord> {
  const api = window.desktopAPI?.skills
  if (!api) throw new Error('技能安装不可用（请在 Electron 中运行）')
  if (!projectRoot) throw new Error('请先打开一个项目')

  const detail = await fetchPlatformSkillDetail(token, name)

  const result = await api.install({
    root: projectRoot,
    name: detail.name,
    title: detail.title,
    description: detail.description,
    content: detail.content,
    version: detail.version,
    ...(detail.files && detail.files.length > 0 ? { files: detail.files } : {}),
  })
  if (!result.ok) throw new Error(result.error)

  // 统计失败不影响安装结果，静默处理
  void reportInstalled(token, name)

  return result.data
}

/** 卸载平台技能（删项目目录，并清理同名的用户级历史安装） */
export async function uninstallPlatformSkill(
  projectRoot: string,
  name: string,
): Promise<void> {
  const api = window.desktopAPI?.skills
  if (!api) throw new Error('技能卸载不可用（请在 Electron 中运行）')
  if (!projectRoot) throw new Error('请先打开一个项目')
  const result = await api.uninstall({ root: projectRoot, name })
  if (!result.ok) throw new Error(result.error)
}
