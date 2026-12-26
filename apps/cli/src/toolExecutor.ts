/**
 * CLI 工具执行器。
 *
 * 用 Node 原生 fs / child_process 实现与桌面端同一套工具语义，
 * 使 agent-core 可以在终端里跑同样的 ReAct 循环。
 *
 * 安全红线：
 * 1. 所有路径必须锁在项目根目录内（防逃逸）
 * 2. 命令执行用 shell 但危险命令由 agent-core 审批拦截
 * 3. 文件读取有大小上限，防大文件撑爆内存
 */

import { exec } from 'node:child_process'
import { promises as fs } from 'node:fs'
import path from 'node:path'

import type { RuntimeToolExecutor } from '@zhiyao/agent-core'
import type { ToolResult } from '@zhiyao/tool-registry'

/** 单文件读取上限 */
const MAX_FILE_BYTES = 10 * 1024 * 1024
/** 命令输出截断上限 */
const MAX_OUTPUT_CHARS = 30_000
/** 命令默认超时 */
const DEFAULT_TIMEOUT_MS = 120_000

/** 搜索跳过的目录 */
const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.next',
  '.turbo',
  'coverage',
  '__pycache__',
  '.venv',
  'venv',
  'target',
])

/**
 * 把项目相对路径解析为绝对路径，并校验未逃逸。
 *
 * @throws 路径越界时抛错
 */
export function resolveInRoot(root: string, relativePath: string): string {
  const absRoot = path.resolve(root)
  const rel = relativePath ?? ''

  if (path.isAbsolute(rel) || /^[a-zA-Z]:/.test(rel) || rel.startsWith('\\\\')) {
    throw new Error(`禁止使用绝对路径: ${rel}`)
  }

  const target = path.resolve(absRoot, rel)
  if (target !== absRoot && !target.startsWith(absRoot + path.sep)) {
    throw new Error(`路径越界: ${rel}`)
  }
  return target
}

/** 把绝对路径转回项目相对路径（统一 / 分隔） */
function toRelative(root: string, absolute: string): string {
  return path.relative(path.resolve(root), absolute).split(path.sep).join('/')
}

/** 读取已存在的文件；不存在返回 null（与「存在但为空」区分开） */
async function readIfExists(target: string): Promise<string | null> {
  try {
    return await fs.readFile(target, 'utf-8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
}

/** 把 glob 通配符转为正则（支持 * 与 ?），与桌面端 findFiles 语义一致 */
function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.')
  return new RegExp(`^${escaped}$`)
}

export class CliToolExecutor implements RuntimeToolExecutor {
  constructor(private readonly options: { root: string; output: (text: string) => void }) {}

  async execute(
    name: string,
    args: Record<string, unknown>,
    ctx: { projectRoot: string; signal: AbortSignal },
  ): Promise<ToolResult> {
    try {
      switch (name) {
        case 'read_file':
          return await this.readFile(args, ctx.projectRoot)
        case 'create_file':
          return await this.createFile(args, ctx.projectRoot)
        case 'edit_file':
          return await this.editFile(args, ctx.projectRoot)
        case 'delete_file':
          return await this.deleteFile(args, ctx.projectRoot)
        case 'list_directory':
          return await this.listDirectory(args, ctx.projectRoot)
        case 'search_files':
          return await this.searchFiles(args, ctx.projectRoot)
        case 'search_codebase':
          return await this.searchCodebase(args, ctx.projectRoot)
        case 'run_command':
          return await this.runCommand(args, ctx.projectRoot, ctx.signal)
        case 'run_tests':
          return await this.runCommand({ command: 'npm test' }, ctx.projectRoot, ctx.signal)
        default:
          return {
            success: false,
            output: `CLI 未实现该工具: ${name}`,
            errorCode: 'TOOL_NOT_FOUND',
          }
      }
    } catch (err) {
      return {
        success: false,
        output: `工具执行失败: ${(err as Error).message}`,
        errorCode: 'EXEC_ERROR',
      }
    }
  }

  // ---------- 文件类 ----------

  private async readFile(args: Record<string, unknown>, root: string): Promise<ToolResult> {
    const relPath = String(args.path ?? '')
    const target = resolveInRoot(root, relPath)
    const stat = await fs.stat(target)

    if (stat.isDirectory()) {
      return { success: false, output: `目标是目录: ${relPath}`, errorCode: 'IS_DIRECTORY' }
    }
    if (stat.size > MAX_FILE_BYTES) {
      return {
        success: false,
        output: `文件过大（${(stat.size / 1024 / 1024).toFixed(1)}MB）`,
        errorCode: 'FILE_TOO_LARGE',
      }
    }

    const content = await fs.readFile(target, 'utf-8')
    if (content.includes('\u0000')) {
      return { success: false, output: `不支持二进制文件: ${relPath}`, errorCode: 'BINARY' }
    }

    const lines = content.split('\n')
    const offset = Math.max(0, Number(args.offset ?? 0))
    const limit = Number(args.limit ?? 0) > 0 ? Number(args.limit) : lines.length
    const slice = lines.slice(offset, offset + limit)

    return {
      success: true,
      output: `${slice.join('\n')}\n\n（共 ${lines.length} 行，显示 ${offset + 1}-${offset + slice.length} 行）`,
    }
  }

  private async createFile(args: Record<string, unknown>, root: string): Promise<ToolResult> {
    const relPath = String(args.path ?? '')
    const content = String(args.content ?? '')
    const target = resolveInRoot(root, relPath)

    /*
     * 已存在时不能直接覆盖。
     *
     * schema 明确承诺「已存在且内容不同会拒绝，改已有文件请用 edit_file」，
     * 无条件 writeFile 会在模型误判「文件不存在」时把用户内容静默清空。
     */
    const existing = await readIfExists(target)
    if (existing !== null) {
      if (existing === content) {
        return { success: true, output: `文件已存在且内容相同，无需修改: ${relPath}` }
      }
      return {
        success: false,
        output: `文件已存在且内容不同，请使用 edit_file 修改: ${relPath}`,
        errorCode: 'FILE_EXISTS',
      }
    }

    await fs.mkdir(path.dirname(target), { recursive: true })
    await fs.writeFile(target, content, 'utf-8')

    return { success: true, output: `已创建 ${relPath}（${content.split('\n').length} 行）` }
  }

  private async editFile(args: Record<string, unknown>, root: string): Promise<ToolResult> {
    const relPath = String(args.path ?? '')
    const oldText = String(args.old_text ?? '')
    const newText = String(args.new_text ?? '')
    const target = resolveInRoot(root, relPath)

    if (!oldText) {
      return { success: false, output: 'old_text 不能为空', errorCode: 'BAD_ARGS' }
    }

    const content = await fs.readFile(target, 'utf-8')
    const occurrences = content.split(oldText).length - 1

    if (occurrences === 0) {
      return {
        success: false,
        output: `未找到要替换的内容，请先 read_file 确认原文`,
        errorCode: 'NOT_FOUND',
      }
    }
    if (occurrences > 1 && !args.replace_all) {
      return {
        success: false,
        output: `匹配到 ${occurrences} 处，请提供更长的上下文或设置 replace_all`,
        errorCode: 'AMBIGUOUS',
      }
    }

    /*
     * 用 split/join 而不是 String.replace。
     *
     * String.replace 的替换串支持 `$&`、`$1`、`` $` `` 等特殊模式，
     * 新内容里只要出现 `$`（模板字符串、正则、shell 变量很常见）
     * 就会被展开成别的东西，写进去的代码是错的且不报错。
     * split/join 是纯字面量替换，与「逐字替换」的语义一致。
     */
    const updated = args.replace_all
      ? content.split(oldText).join(newText)
      : content.replace(oldText, () => newText)

    await fs.writeFile(target, updated, 'utf-8')
    return { success: true, output: `已修改 ${relPath}（替换 ${occurrences} 处）` }
  }

  private async deleteFile(args: Record<string, unknown>, root: string): Promise<ToolResult> {
    const relPath = String(args.path ?? '')
    const target = resolveInRoot(root, relPath)

    const stat = await fs.lstat(target)
    if (stat.isDirectory()) {
      const children = await fs.readdir(target)
      if (children.length > 0) {
        return { success: false, output: `目录非空，拒绝删除: ${relPath}`, errorCode: 'NOT_EMPTY' }
      }
      await fs.rmdir(target)
    } else {
      await fs.unlink(target)
    }

    return { success: true, output: `已删除 ${relPath}` }
  }

  private async listDirectory(args: Record<string, unknown>, root: string): Promise<ToolResult> {
    const relPath = String(args.path ?? '')
    const target = resolveInRoot(root, relPath)
    const entries = await fs.readdir(target, { withFileTypes: true })

    const lines = entries
      .map((e) => `${e.isDirectory() ? '[DIR] ' : '      '}${e.name}`)
      .sort()
      .join('\n')

    return { success: true, output: lines || '（空目录）' }
  }

  /**
   * 按文件名/路径找文件（不读内容）。
   *
   * 与 search_codebase 是两个工具：用户说「找 Button.tsx」时，
   * 按内容检索永远搜不到文件本身。参数名以 schema 为准是 `pattern`。
   */
  private async searchFiles(args: Record<string, unknown>, root: string): Promise<ToolResult> {
    const pattern = String(args.pattern ?? '')
    if (!pattern) {
      return { success: false, output: '参数 pattern 不能为空', errorCode: 'BAD_ARGS' }
    }

    const startDir = resolveInRoot(root, String(args.path ?? ''))
    const limit = Number(args.limit ?? 100)
    const includeDirs = args.include_dirs === true

    // 含通配符按文件名 glob 匹配，否则按路径子串匹配
    const hasWildcard = /[*?]/.test(pattern)
    const nameMatcher = hasWildcard ? globToRegExp(pattern) : null
    const lowerPattern = pattern.toLowerCase()

    const hits: Array<{ rel: string; mtime: number }> = []

    const walk = async (dir: string): Promise<void> => {
      if (hits.length >= limit) return

      let entries
      try {
        entries = await fs.readdir(dir, { withFileTypes: true })
      } catch {
        return
      }

      for (const entry of entries) {
        if (hits.length >= limit) return
        if (SKIP_DIRS.has(entry.name)) continue

        const abs = path.join(dir, entry.name)
        const rel = toRelative(root, abs)
        const isDir = entry.isDirectory()
        const matched = nameMatcher
          ? nameMatcher.test(entry.name)
          : rel.toLowerCase().includes(lowerPattern)

        if (matched && (!isDir || includeDirs)) {
          let mtime = 0
          if (!isDir) {
            try {
              mtime = (await fs.stat(abs)).mtimeMs
            } catch {
              mtime = 0
            }
          }
          hits.push({ rel, mtime })
        }

        // 目录即使自身不匹配也要继续下钻
        if (isDir) await walk(abs)
      }
    }

    await walk(startDir)

    // 最近改过的文件相关性更高（与桌面端、Trae 的 Glob 排序一致）
    hits.sort((a, b) => b.mtime - a.mtime)

    if (hits.length === 0) {
      return { success: true, output: `未找到匹配「${pattern}」的文件` }
    }
    return {
      success: true,
      output: `找到 ${hits.length} 个匹配「${pattern}」的文件（按修改时间倒序）：\n${hits
        .map((h) => h.rel)
        .join('\n')}`,
    }
  }

  /**
   * 按内容检索（关键词/正则），返回 `文件:行号: 内容`。
   *
   * 参数名以 schema 为准是 `query`。这是定位「哪里定义/调用了 xxx」的工具，
   * 不要拿它当文件名搜索用（那是 search_files 的职责）。
   */
  private async searchCodebase(args: Record<string, unknown>, root: string): Promise<ToolResult> {
    const query = String(args.query ?? '')
    if (!query) {
      return { success: false, output: '搜索关键词不能为空', errorCode: 'BAD_ARGS' }
    }

    const startDir = resolveInRoot(root, String(args.path ?? ''))
    const limit = Number(args.limit ?? 50)
    const caseSensitive = args.case_sensitive === true
    const globMatcher = typeof args.glob === 'string' && args.glob ? globToRegExp(args.glob) : null

    let matcher: (line: string) => boolean
    if (args.regex === true) {
      let re: RegExp
      try {
        re = new RegExp(query, caseSensitive ? '' : 'i')
      } catch (err) {
        return {
          success: false,
          output: `正则表达式非法: ${(err as Error).message}`,
          errorCode: 'BAD_ARGS',
        }
      }
      matcher = (line) => re.test(line)
    } else {
      const needle = caseSensitive ? query : query.toLowerCase()
      matcher = (line) => (caseSensitive ? line : line.toLowerCase()).includes(needle)
    }

    const hits: string[] = []

    const walk = async (dir: string): Promise<void> => {
      if (hits.length >= limit) return

      let entries
      try {
        entries = await fs.readdir(dir, { withFileTypes: true })
      } catch {
        return
      }

      for (const entry of entries) {
        if (hits.length >= limit) return
        if (entry.name.startsWith('.') && entry.name !== '.env.example') continue

        const abs = path.join(dir, entry.name)
        if (entry.isDirectory()) {
          if (SKIP_DIRS.has(entry.name)) continue
          await walk(abs)
          continue
        }
        if (!entry.isFile()) continue
        if (globMatcher && !globMatcher.test(entry.name)) continue

        try {
          const stat = await fs.stat(abs)
          if (stat.size > 512 * 1024) continue
          const content = await fs.readFile(abs, 'utf-8')
          if (content.includes('\u0000')) continue

          const lines = content.split('\n')
          for (let i = 0; i < lines.length; i += 1) {
            if (hits.length >= limit) break
            const line = lines[i] ?? ''
            if (matcher(line)) {
              hits.push(`${toRelative(root, abs)}:${i + 1}: ${line.trim().slice(0, 160)}`)
            }
          }
        } catch {
          // 跳过不可读文件
        }
      }
    }

    await walk(startDir)

    return {
      success: true,
      output: hits.length > 0 ? hits.join('\n') : `没有找到包含「${query}」的内容`,
    }
  }

  // ---------- 命令类 ----------

  private async runCommand(
    args: Record<string, unknown>,
    root: string,
    signal: AbortSignal,
  ): Promise<ToolResult> {
    const command = String(args.command ?? '')
    if (!command) {
      return { success: false, output: '命令不能为空', errorCode: 'BAD_ARGS' }
    }

    const timeoutMs = Number(args.timeout_ms ?? DEFAULT_TIMEOUT_MS)

    this.options.output(`\n$ ${command}\n`)

    return new Promise<ToolResult>((resolve) => {
      const child = exec(
        command,
        {
          cwd: path.resolve(root),
          timeout: timeoutMs,
          maxBuffer: 10 * 1024 * 1024,
          windowsHide: true,
          shell: process.platform === 'win32' ? 'powershell.exe' : '/bin/bash',
        },
        (error, stdout, stderr) => {
          const out = truncate(`${stdout ?? ''}${stderr ?? ''}`)
          const exitCode = error ? Number((error as { code?: number }).code ?? 1) : 0

          resolve({
            success: exitCode === 0,
            output: out || '（无输出）',
            ...(exitCode === 0 ? {} : { errorCode: `EXIT_${exitCode}` }),
          })
        },
      )

      signal.addEventListener('abort', () => {
        child.kill()
        resolve({ success: false, output: '命令已取消', errorCode: 'ABORTED' })
      })
    })
  }
}

/** 截断过长输出 */
function truncate(text: string): string {
  if (text.length <= MAX_OUTPUT_CHARS) return text
  const omitted = text.length - MAX_OUTPUT_CHARS
  return `${text.slice(0, MAX_OUTPUT_CHARS)}\n\n…（已省略 ${omitted} 字符）`
}
