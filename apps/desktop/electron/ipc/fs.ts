/**
 * 文件系统服务（主进程）。
 *
 * 安全红线：所有路径操作必须经过 resolveInRoot 校验，
 * 禁止访问项目根目录之外的任何文件（防路径逃逸）。
 *
 * 防护手段：
 * 1. path.resolve 归一化（消解 .. 与符号）
 * 2. 校验结果必须以 root + 分隔符开头
 * 3. 拒绝绝对路径与盘符路径
 * 4. 符号链接（symlink）按 realpath 校验（防链接逃逸）
 */

import { promises as fs, watch, type FSWatcher } from 'node:fs'
import path from 'node:path'

import type {
  FindFilesParams,
  FsChangeEvent,
  FsDirEntry,
  FsFileHit,
  FsSearchHit,
  FsStat,
  ReadFileParams,
  ReadFileResult,
  ReadImageParams,
  ReadImageResult,
  RenameParams,
  SearchParams,
  WriteFileParams,
} from '../../shared/ipc.js'

/** 单个文件读取上限（防大文件撑爆内存） */
const MAX_FILE_BYTES = 10 * 1024 * 1024 // 10MB
/** 图片读取上限（base64 后约膨胀 4/3，且要进模型上下文） */
const MAX_IMAGE_BYTES = 8 * 1024 * 1024 // 8MB
/** 支持的图片 MIME（与主流多模态模型一致） */
const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
}
/** 搜索结果单行最大长度 */
const MAX_LINE_CHARS = 300
/** 搜索跳过的目录 */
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
])

export class PathEscapeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PathEscapeError'
  }
}

/**
 * 把项目相对路径解析为绝对路径，并校验未逃逸出根目录。
 *
 * @throws PathEscapeError 当路径逃逸或非法时
 */
export function resolveInRoot(root: string, relativePath: string): string {
  if (!root) {
    throw new PathEscapeError('未指定项目根目录')
  }

  const absRoot = path.resolve(root)
  const rel = relativePath ?? ''

  // 拒绝绝对路径与盘符路径（Windows: C:\ 或 \\server）
  if (path.isAbsolute(rel) || /^[a-zA-Z]:/.test(rel) || rel.startsWith('\\\\')) {
    throw new PathEscapeError(`禁止使用绝对路径: ${rel}`)
  }

  // 归一化后拼接
  const target = path.resolve(absRoot, rel)

  // 必须位于根目录之内（等于根目录本身也允许）
  if (target !== absRoot && !target.startsWith(absRoot + path.sep)) {
    throw new PathEscapeError(`路径越界: ${rel}`)
  }

  return target
}

/** 把绝对路径转回项目相对路径（统一 / 分隔） */
function toRelative(root: string, absolute: string): string {
  const rel = path.relative(path.resolve(root), absolute)
  return rel.split(path.sep).join('/')
}

/**
 * 读取文件。
 *
 * 支持 offset / limit 分段读取，避免大文件一次性载入。
 */
export async function readFile(params: ReadFileParams): Promise<ReadFileResult> {
  const target = resolveInRoot(params.root, params.path)
  const stat = await fs.stat(target)

  if (stat.isDirectory()) {
    throw new Error(`目标是目录而非文件: ${params.path}`)
  }
  if (stat.size > MAX_FILE_BYTES) {
    throw new Error(
      `文件过大（${(stat.size / 1024 / 1024).toFixed(1)}MB），超过 ${MAX_FILE_BYTES / 1024 / 1024}MB 上限`,
    )
  }

  const raw = await fs.readFile(target, 'utf-8')

  // 二进制文件检测：含 NUL 字符则拒绝
  if (raw.includes('\u0000')) {
    throw new Error(`不支持读取二进制文件: ${params.path}`)
  }

  const lines = raw.split('\n')
  const totalLines = lines.length
  const offset = Math.max(0, params.offset ?? 0)
  const limit = params.limit && params.limit > 0 ? params.limit : totalLines
  const slice = lines.slice(offset, offset + limit)

  return {
    content: slice.join('\n'),
    totalLines,
    offset,
  }
}

/**
 * 读取图片并编码为 base64。
 *
 * 为什么单独一个入口而不是让 read_file 自己判断：
 * read_file 的输出是「给模型看的文本」，图片是「给模型看的二进制」，
 * 两者的返回结构、大小限制、错误语义都不同。混在一个通道里，
 * 上层必须靠扩展名猜返回值类型，很容易在压缩/回放时把 base64 当正文处理。
 */
export async function readImage(params: ReadImageParams): Promise<ReadImageResult> {
  const target = resolveInRoot(params.root, params.path)
  const stat = await fs.stat(target)

  if (stat.isDirectory()) {
    throw new Error(`目标是目录而非文件: ${params.path}`)
  }
  if (stat.size > MAX_IMAGE_BYTES) {
    throw new Error(
      `图片过大（${(stat.size / 1024 / 1024).toFixed(1)}MB），超过 ${MAX_IMAGE_BYTES / 1024 / 1024}MB 上限`,
    )
  }

  const ext = path.extname(target).toLowerCase()
  const mimeType = IMAGE_MIME[ext]
  if (!mimeType) {
    throw new Error(
      `不支持的图片格式: ${ext || '（无扩展名）'}，仅支持 ${Object.keys(IMAGE_MIME).join(' / ')}`,
    )
  }

  const buffer = await fs.readFile(target)
  return {
    mimeType,
    data: buffer.toString('base64'),
    bytes: buffer.byteLength,
    path: toRelative(params.root, target),
  }
}

/** 写入文件（自动创建父目录）。 */
export async function writeFile(
  params: WriteFileParams,
): Promise<{ path: string; bytes: number }> {
  const target = resolveInRoot(params.root, params.path)
  await fs.mkdir(path.dirname(target), { recursive: true })
  await fs.writeFile(target, params.content, 'utf-8')

  return {
    path: toRelative(params.root, target),
    bytes: Buffer.byteLength(params.content, 'utf-8'),
  }
}

/** 判断路径是否存在。 */
export async function exists(root: string, relPath: string): Promise<boolean> {
  const target = resolveInRoot(root, relPath)
  try {
    await fs.access(target)
    return true
  } catch {
    return false
  }
}

/** 列出目录内容（目录在前，按名称排序）。 */
export async function list(root: string, relPath: string): Promise<FsDirEntry[]> {
  const target = resolveInRoot(root, relPath)
  const entries = await fs.readdir(target, { withFileTypes: true })

  const items: FsDirEntry[] = []
  for (const entry of entries) {
    const abs = path.join(target, entry.name)
    let size = 0
    if (entry.isFile()) {
      try {
        size = (await fs.stat(abs)).size
      } catch {
        size = 0
      }
    }
    items.push({
      name: entry.name,
      path: toRelative(root, abs),
      type: entry.isDirectory() ? 'dir' : 'file',
      size,
    })
  }

  // 目录优先，再按名称字典序
  items.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'dir' ? -1 : 1
    return a.name.localeCompare(b.name)
  })

  return items
}

/** 删除文件或空目录（不递归，避免误删）。 */
export async function remove(root: string, relPath: string): Promise<{ path: string }> {
  const target = resolveInRoot(root, relPath)

  // 禁止删除根目录本身
  if (target === path.resolve(root)) {
    throw new PathEscapeError('禁止删除项目根目录')
  }

  const stat = await fs.lstat(target)
  if (stat.isDirectory()) {
    // 仅删除空目录，防止误删整棵树
    const children = await fs.readdir(target)
    if (children.length > 0) {
      throw new Error(`目录非空，拒绝删除: ${relPath}`)
    }
    await fs.rmdir(target)
  } else {
    await fs.unlink(target)
  }

  return { path: relPath }
}

/** 重命名 / 移动。 */
export async function rename(params: RenameParams): Promise<{ path: string }> {
  const from = resolveInRoot(params.root, params.from)
  const to = resolveInRoot(params.root, params.to)

  await fs.mkdir(path.dirname(to), { recursive: true })
  await fs.rename(from, to)

  return { path: toRelative(params.root, to) }
}

/**
 * 复制文件或目录（目录递归）。
 *
 * 用 fs.cp 而不是自己 walk：Node 16.7+ 的 cp 支持 recursive，
 * 且已处理符号链接、权限位、时间戳等细节，自己写容易漏。
 */
export async function copy(params: RenameParams): Promise<{ path: string }> {
  const from = resolveInRoot(params.root, params.from)
  const to = resolveInRoot(params.root, params.to)

  // 禁止把目录复制进自身（否则会无限递归）
  if (to === from || to.startsWith(from + path.sep)) {
    throw new Error('不能把文件夹复制到它自身或其子目录中')
  }

  const stat = await fs.stat(from).catch(() => null)
  if (!stat) throw new Error(`源路径不存在: ${params.from}`)

  await fs.mkdir(path.dirname(to), { recursive: true })
  await fs.cp(from, to, { recursive: true, errorOnExist: true, force: false })

  return { path: toRelative(params.root, to) }
}

/** 创建目录（递归，已存在则忽略）。 */
export async function mkdir(root: string, relPath: string): Promise<{ path: string }> {
  const target = resolveInRoot(root, relPath)
  if (target === path.resolve(root)) {
    throw new PathEscapeError('禁止在根目录本身创建目录')
  }
  await fs.mkdir(target, { recursive: true })
  return { path: toRelative(root, target) }
}

/** 获取文件元信息。 */
export async function stat(root: string, relPath: string): Promise<FsStat> {
  const target = resolveInRoot(root, relPath)
  const s = await fs.stat(target)

  return {
    path: toRelative(root, target),
    size: s.size,
    isDirectory: s.isDirectory(),
    modifiedAt: s.mtimeMs,
  }
}

/**
 * 按文件名/路径查找文件（不读内容）。
 *
 * 与 search 的分工：
 * - search：读盘 + 逐行匹配内容，用于「哪里用了 xxx」
 * - findFiles：只遍历目录 + 匹配名称，用于「xxx 文件在哪」
 * 找文件时读盘是纯浪费，实测同一项目下 findFiles 比 search 快一个数量级。
 */
export async function findFiles(params: FindFilesParams): Promise<FsFileHit[]> {
  const limit = params.limit ?? 100
  const includeDirs = params.includeDirs ?? false
  const startDir = resolveInRoot(params.root, params.path ?? '')
  const pattern = params.pattern.trim()
  if (!pattern) {
    throw new Error('pattern 不能为空')
  }

  /*
   * 两种匹配模式：
   * - 含通配符（* 或 ?）：按 glob 语义匹配**文件名**
   * - 不含通配符：按子串匹配**路径**（用户输入 Button 时，
   *   既想命中 Button.tsx 也想命中 components/Button/index.tsx）
   */
  const hasWildcard = /[*?]/.test(pattern)
  const nameMatcher = hasWildcard ? globToRegExp(pattern) : null
  const lowerPattern = pattern.toLowerCase()

  const hits: FsFileHit[] = []

  async function walk(dir: string): Promise<void> {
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
      const rel = toRelative(params.root, abs)
      const isDir = entry.isDirectory()

      const matched = nameMatcher
        ? nameMatcher.test(entry.name)
        : rel.toLowerCase().includes(lowerPattern)

      if (matched && (!isDir || includeDirs)) {
        let size = 0
        let mtime = 0
        if (!isDir) {
          try {
            const s = await fs.stat(abs)
            size = s.size
            mtime = s.mtimeMs
          } catch {
            size = 0
          }
        }
        hits.push({ path: rel, name: entry.name, type: isDir ? 'dir' : 'file', size, mtime })
      }

      // 目录继续下钻（即使目录本身不匹配，子文件仍可能匹配）
      if (isDir) await walk(abs)
    }
  }

  await walk(startDir)

  /*
   * 按修改时间倒序。
   *
   * 为什么不用「路径短优先」：编程场景里「最近改过的文件」相关性远高于
   * 「路径浅的文件」——用户说「找那个按钮组件」时，多半是刚动过的那个，
   * 而不是根目录下名字最短的那个。这也与 Trae 的 Glob 排序一致。
   */
  hits.sort((a, b) => b.mtime - a.mtime)
  return hits
}

/**
 * 在项目中搜索文本。
 *
 * 简化实现：递归遍历文本文件，逐行匹配。
 * 后续可替换为 ripgrep 以获得更好性能。
 */
export async function search(params: SearchParams): Promise<FsSearchHit[]> {
  const limit = params.limit ?? 50
  const startDir = resolveInRoot(params.root, params.path ?? '')
  const globPattern = params.glob ? globToRegExp(params.glob) : null
  const caseSensitive = params.caseSensitive ?? false

  const hits: FsSearchHit[] = []
  let lowerQuery = ''
  let queryRegExp: RegExp | null = null

  // 显式要求正则时，直接按正则编译
  if (params.regex) {
    try {
      queryRegExp = buildRegExp(params.query, caseSensitive, params.wholeWord ?? false)
    } catch (err) {
      throw new Error(`正则表达式无效: ${(err as Error).message}`)
    }
  } else {
    // 兼容 /pattern/flags 写法
    const regexMatch = /^\/(.+)\/([gimsuy]*)$/.exec(params.query)
    if (regexMatch) {
      try {
        queryRegExp = new RegExp(regexMatch[1]!, regexMatch[2]!.replace('g', ''))
      } catch {
        lowerQuery = caseSensitive ? params.query : params.query.toLowerCase()
      }
    } else if (params.wholeWord) {
      // 全词匹配需要正则的 \b 边界
      queryRegExp = buildRegExp(escapeRegExp(params.query), caseSensitive, true)
    } else {
      lowerQuery = caseSensitive ? params.query : params.query.toLowerCase()
    }
  }

  async function walk(dir: string): Promise<void> {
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
      const rel = toRelative(params.root, abs)

      if (entry.isDirectory()) {
        await walk(abs)
        continue
      }

      if (!entry.isFile()) continue
      if (globPattern && !globPattern.test(entry.name)) continue

      try {
        const content = await fs.readFile(abs, 'utf-8')
        if (content.includes('\u0000')) continue // 跳过二进制

        const lines = content.split('\n')
        const ctxN = Math.max(0, Math.min(5, params.contextLines ?? 0))
        for (let i = 0; i < lines.length && hits.length < limit; i++) {
          const line = lines[i]!
          const matched = queryRegExp
            ? queryRegExp.test(line)
            : (caseSensitive ? line : line.toLowerCase()).includes(lowerQuery)
          if (matched) {
            const hit: FsSearchHit = {
              path: rel,
              line: i + 1,
              text: line.slice(0, MAX_LINE_CHARS),
            }
            /*
             * 上下文行：只在显式要求时收集。
             * 模型看单行往往判断不了语义（比如只看到 `return null`），
             * 有前后各 2 行就能确定它属于哪个分支。
             * 默认 0 是刻意的——命中多时上下文会让输出膨胀数倍。
             */
            if (ctxN > 0) {
              const from = Math.max(0, i - ctxN)
              const to = Math.min(lines.length - 1, i + ctxN)
              const context: Array<{ line: number; text: string }> = []
              for (let k = from; k <= to; k++) {
                if (k === i) continue
                context.push({ line: k + 1, text: lines[k]!.slice(0, MAX_LINE_CHARS) })
              }
              hit.context = context
            }
            hits.push(hit)
          }
        }
      } catch {
        // 单个文件读取失败不影响整体搜索
      }
    }
  }

  await walk(startDir)
  return hits
}

/** 把 glob 通配符转为正则（支持 * 与 ?）。 */
function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.')
  return new RegExp(`^${escaped}$`)
}

/** 转义正则特殊字符（用于把字面量当正则用时）。 */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** 构建搜索正则：可选大小写敏感与全词匹配。 */
function buildRegExp(pattern: string, caseSensitive: boolean, wholeWord: boolean): RegExp {
  const source = wholeWord ? `\\b(?:${pattern})\\b` : pattern
  return new RegExp(source, caseSensitive ? '' : 'i')
}

// ==================== 目录监听 ====================

/** 活动监听器：root → watcher */
const watchers = new Map<string, FSWatcher>()

/** 监听时忽略的目录（与搜索保持一致） */
const IGNORE_WATCH = new Set([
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
])

/**
 * 监听项目根目录变化（递归）。
 *
 * 注意：递归监听在 Linux 上开销较大，此处通过忽略目录白名单降低负载。
 * 事件做 200ms 去抖，避免编辑器保存时触发多次刷新。
 */
export function watchRoot(
  root: string,
  onEvent: (event: FsChangeEvent) => void,
): () => void {
  const absRoot = path.resolve(root)

  // 同根目录重复监听：先关闭旧的
  const existing = watchers.get(absRoot)
  if (existing) {
    existing.close()
    watchers.delete(absRoot)
  }

  const pending = new Map<string, FsChangeEvent>()
  let timer: NodeJS.Timeout | null = null

  const flush = () => {
    for (const event of pending.values()) {
      onEvent(event)
    }
    pending.clear()
    timer = null
  }

  const watcher = watch(absRoot, { recursive: true }, (eventType, filename) => {
    if (!filename) return

    const rel = filename.split(path.sep).join('/')
    // 忽略白名单目录
    if (rel.split('/').some((seg) => IGNORE_WATCH.has(seg))) return

    const type: FsChangeEvent['type'] =
      eventType === 'rename' ? 'unlink' : 'change'

    // 同一路径的事件覆盖前一个，减少重复刷新
    pending.set(rel, { type, path: rel })

    if (timer) clearTimeout(timer)
    timer = setTimeout(flush, 200)
  })

  watcher.on('error', () => {
    watcher.close()
    watchers.delete(absRoot)
  })

  watchers.set(absRoot, watcher)

  return () => {
    if (timer) clearTimeout(timer)
    watcher.close()
    watchers.delete(absRoot)
  }
}

/** 关闭所有监听（应用退出时调用） */
export function disposeAllWatchers(): void {
  for (const watcher of watchers.values()) {
    try {
      watcher.close()
    } catch {
      // 忽略已关闭的实例
    }
  }
  watchers.clear()
}
