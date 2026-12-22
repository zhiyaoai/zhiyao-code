/**
 * 项目上下文构建：注入系统提示词的「项目结构 + 项目规则」。
 *
 * 为什么值得单独做：
 * 之前系统提示词里只有一句「当前项目根目录：xxx」。模型每轮想知道
 * 项目长什么样，都得自己 list_directory 摸一遍——这是纯浪费的往返，
 * 而且模型常常懒得摸，直接猜路径然后失败。
 *
 * 两个来源：
 * 1. **目录结构**：顶层目录 + 常见源码目录的一层子项，控制在固定字符预算内
 * 2. **项目规则**：AGENTS.md / CLAUDE.md / .cursorrules 等约定文件
 *
 * 预算控制是硬要求：上下文是稀缺资源，注入 5KB 结构换来的收益
 * 可能还不如多读一个文件。因此这里限制「只到两层、只列目录、限量」。
 */

import type { DesktopFsAPI } from '../../shared/ipc.js'

/** 生成项目上下文的参数 */
export interface ProjectContextOptions {
  /** 项目根目录（绝对路径） */
  projectRoot: string
  /** 文件系统 API */
  fs: DesktopFsAPI
  /** 结构部分的字符预算，默认 2000 */
  structureBudget?: number
  /** 规则文件的字符预算，默认 4000 */
  rulesBudget?: number
}

/** 项目上下文结果 */
export interface ProjectContext {
  /** 拼好的提示词片段（无内容时为空字符串） */
  text: string
  /** 是否找到了规则文件 */
  hasRules: boolean
  /** 是否生成了结构 */
  hasStructure: boolean
}

/**
 * 规则文件的候选名（按优先级）。
 *
 * 为什么是这几个：AGENTS.md 是当前事实标准（OpenAI Codex / 多款工具都认），
 * CLAUDE.md 是 Claude Code 的约定，.cursorrules 是 Cursor 的。
 * 用户从别的工具迁过来时，这些文件往往已经存在，直接读能省掉重新配置。
 */
const RULE_FILES = ['AGENTS.md', 'CLAUDE.md', '.cursorrules', '.github/copilot-instructions.md']

/** 结构里跳过的目录（与搜索、监听保持一致） */
const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'dist-electron',
  'build',
  'release',
  '.next',
  '.turbo',
  'coverage',
  '__pycache__',
  '.venv',
  'venv',
  '.idea',
  '.vscode',
])

/** 顶层最多列多少个条目 */
const MAX_TOP_ENTRIES = 30
/** 子目录最多展开几个（挑最像源码的） */
const MAX_EXPANDED_DIRS = 6
/** 每个子目录最多列几项 */
const MAX_CHILDREN = 12

/**
 * 生成项目上下文。
 *
 * 任何一步失败都只是「少一块信息」，不能影响对话本身——
 * 因此全程 try/catch，返回空字符串而不是抛错。
 */
export async function buildProjectContext(options: ProjectContextOptions): Promise<ProjectContext> {
  const structureBudget = options.structureBudget ?? 2000
  const rulesBudget = options.rulesBudget ?? 4000

  const [structure, rules] = await Promise.all([
    buildStructure(options.fs, options.projectRoot, structureBudget),
    buildRules(options.fs, options.projectRoot, rulesBudget),
  ])

  const parts: string[] = []
  if (structure) parts.push(structure)
  if (rules) parts.push(rules)

  return {
    text: parts.join('\n\n'),
    hasRules: Boolean(rules),
    hasStructure: Boolean(structure),
  }
}

/** 生成目录结构片段 */
async function buildStructure(
  fs: DesktopFsAPI,
  projectRoot: string,
  budget: number,
): Promise<string> {
  const top = await fs.list({ root: projectRoot, path: '' })
  if (!top.ok || top.data.length === 0) return ''

  const entries = top.data.filter((e) => !SKIP_DIRS.has(e.name))
  const dirs = entries.filter((e) => e.type === 'dir')
  const files = entries.filter((e) => e.type === 'file')

  const lines: string[] = ['## 项目结构']

  // 顶层目录
  const shownDirs = dirs.slice(0, MAX_TOP_ENTRIES)
  for (const d of shownDirs) {
    lines.push(`${d.name}/`)
  }
  if (dirs.length > shownDirs.length) {
    lines.push(`…（另有 ${dirs.length - shownDirs.length} 个目录）`)
  }

  // 顶层文件
  const shownFiles = files.slice(0, MAX_TOP_ENTRIES)
  for (const f of shownFiles) {
    lines.push(f.name)
  }
  if (files.length > shownFiles.length) {
    lines.push(`…（另有 ${files.length - shownFiles.length} 个文件）`)
  }

  /*
   * 展开「最像源码」的几个子目录。
   *
   * 判定：目录名在常见源码目录名单里，或顶层有 package.json 时的 src 类目录。
   * 不做递归——两层足够模型判断「代码在哪」，再深就该用工具查了。
   */
  const sourceDirNames = ['src', 'app', 'lib', 'packages', 'apps', 'components', 'server', 'api']
  const expandTargets = dirs
    .filter((d) => sourceDirNames.includes(d.name.toLowerCase()))
    .slice(0, MAX_EXPANDED_DIRS)

  for (const dir of expandTargets) {
    const children = await fs.list({ root: projectRoot, path: dir.path })
    if (!children.ok || children.data.length === 0) continue

    const shown = children.data
      .filter((c) => !SKIP_DIRS.has(c.name))
      .slice(0, MAX_CHILDREN)

    lines.push('')
    lines.push(`${dir.name}/`)
    for (const c of shown) {
      lines.push(`  ${c.type === 'dir' ? `${c.name}/` : c.name}`)
    }
    if (children.data.length > shown.length) {
      lines.push(`  …（另有 ${children.data.length - shown.length} 项）`)
    }
  }

  lines.push('')
  lines.push('（结构只列到两层，具体文件用 search_files / search_codebase 查）')

  // 预算兜底：超了就直接截断，保证不挤占对话空间
  const text = lines.join('\n')
  return text.length > budget ? `${text.slice(0, budget)}\n…（结构已截断）` : text
}

/** 读取项目规则文件 */
async function buildRules(
  fs: DesktopFsAPI,
  projectRoot: string,
  budget: number,
): Promise<string> {
  for (const candidate of RULE_FILES) {
    const result = await fs.readFile({ root: projectRoot, path: candidate })
    if (!result.ok) continue

    const content = result.data.content.trim()
    if (!content) continue

    const truncated =
      content.length > budget
        ? `${content.slice(0, budget)}\n…（规则已截断，共 ${content.length} 字符）`
        : content

    return [
      `## 项目规则（来自 ${candidate}，必须遵守）`,
      truncated,
    ].join('\n')
  }
  return ''
}
