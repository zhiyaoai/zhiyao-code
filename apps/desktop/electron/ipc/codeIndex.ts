/**
 * 代码索引：多语言符号抽取 + BM25 检索。
 *
 * 对应 docs/01-PRD.md §4.1「代码索引」与 §3.3 场景 C（代码库理解）。
 *
 * 设计取舍：
 * - 不引入 tree-sitter（原生模块，跨平台编译成本高、体积大），
 *   改用按语言的正则抽取，覆盖主流语言的顶层声明与常见成员声明。
 * - 索引常驻内存，按项目根目录缓存；文件变更时增量重建。
 * - 检索用 BM25（字段加权：符号名 > 路径 > 内容），返回可跳转的文件与行号。
 *
 * 红线：索引只读文件内容，绝不写盘；单文件大小与总文件数有上限。
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'

/** 索引跳过的目录 */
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
  'target',
  'out',
  'vendor',
])

/** 参与索引的扩展名 */
const INDEXED_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.vue',
  '.svelte',
  '.py',
  '.go',
  '.rs',
  '.java',
  '.kt',
  '.kts',
  '.cs',
  '.cpp',
  '.cc',
  '.c',
  '.h',
  '.hpp',
  '.rb',
  '.php',
  '.swift',
  '.m',
  '.mm',
  '.scala',
  '.sh',
  '.ps1',
  '.sql',
  '.css',
  '.scss',
  '.less',
  '.html',
  '.md',
  '.json',
  '.yaml',
  '.yml',
])

/** 单文件索引上限 */
const MAX_FILE_BYTES = 1_000_000 // 1MB
/** 单项目最多索引文件数 */
const MAX_FILES = 5000

/** 符号种类 */
export type SymbolKind =
  | 'function'
  | 'class'
  | 'interface'
  | 'type'
  | 'enum'
  | 'method'
  | 'variable'
  | 'struct'
  | 'trait'
  | 'module'
  | 'heading'

/** 符号定义 */
export interface CodeSymbol {
  /** 符号名 */
  name: string
  kind: SymbolKind
  /** 定义所在行（1 起） */
  line: number
}

/** 已索引文件 */
export interface IndexedFile {
  /** 项目相对路径（/ 分隔） */
  path: string
  symbols: CodeSymbol[]
  /** 分词后的内容（用于 BM25） */
  tokens: string[]
  /** 内容长度（token 数） */
  length: number
}

/** 检索命中 */
export interface IndexSearchHit {
  path: string
  /** 命中的符号（若命中符号名） */
  symbol: CodeSymbol | null
  /** 得分 */
  score: number
  /** 命中的行号（最佳行） */
  line: number
  /** 命中行摘要 */
  snippet: string
}

/** 索引统计 */
export interface IndexStats {
  files: number
  symbols: number
  updatedAt: number
}

// ==================== 符号抽取 ====================

/** 各语言的符号规则（按顺序匹配，先命中先返回） */
interface SymbolRule {
  regex: RegExp
  kind: SymbolKind
}

const TS_RULES: SymbolRule[] = [
  { regex: /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/, kind: 'function' },
  { regex: /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/, kind: 'class' },
  { regex: /^\s*(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/, kind: 'interface' },
  { regex: /^\s*(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\s*[=<]/, kind: 'type' },
  { regex: /^\s*(?:export\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/, kind: 'enum' },
  { regex: /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*[:=]/, kind: 'variable' },
  // 类成员方法：2 空格缩进 + 名字 + (
  { regex: /^\s{2,}(?:public\s+|private\s+|protected\s+|static\s+|async\s+|readonly\s+)*([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?::|{)/, kind: 'method' },
]

const PY_RULES: SymbolRule[] = [
  { regex: /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/, kind: 'function' },
  { regex: /^\s*class\s+([A-Za-z_]\w*)/, kind: 'class' },
  { regex: /^([A-Z][A-Z0-9_]*)\s*=/, kind: 'variable' },
]

const GO_RULES: SymbolRule[] = [
  { regex: /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/, kind: 'function' },
  { regex: /^type\s+([A-Za-z_]\w*)\s+struct/, kind: 'struct' },
  { regex: /^type\s+([A-Za-z_]\w*)\s+interface/, kind: 'interface' },
  { regex: /^type\s+([A-Za-z_]\w*)\s+/, kind: 'type' },
]

const RS_RULES: SymbolRule[] = [
  { regex: /^\s*(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)/, kind: 'function' },
  { regex: /^\s*(?:pub\s+)?struct\s+([A-Za-z_]\w*)/, kind: 'struct' },
  { regex: /^\s*(?:pub\s+)?trait\s+([A-Za-z_]\w*)/, kind: 'trait' },
  { regex: /^\s*(?:pub\s+)?enum\s+([A-Za-z_]\w*)/, kind: 'enum' },
  { regex: /^\s*(?:pub\s+)?mod\s+([A-Za-z_]\w*)/, kind: 'module' },
  { regex: /^\s*(?:pub\s+)?(?:struct|enum|trait)\s+\w+/, kind: 'type' },
]

const JAVA_RULES: SymbolRule[] = [
  { regex: /^\s*(?:public\s+|private\s+|protected\s+)?(?:static\s+)?(?:final\s+)?class\s+([A-Za-z_]\w*)/, kind: 'class' },
  { regex: /^\s*(?:public\s+|private\s+|protected\s+)?interface\s+([A-Za-z_]\w*)/, kind: 'interface' },
  { regex: /^\s*(?:public\s+|private\s+|protected\s+)?enum\s+([A-Za-z_]\w*)/, kind: 'enum' },
  { regex: /^\s*(?:public\s+|private\s+|protected\s+)?(?:static\s+)?(?:final\s+)?[\w<>\[\],\s]+\s+([A-Za-z_]\w*)\s*\([^)]*\)\s*\{/, kind: 'method' },
]

const CS_RULES: SymbolRule[] = [
  { regex: /^\s*(?:public\s+|private\s+|protected\s+|internal\s+)?(?:static\s+)?(?:abstract\s+)?class\s+([A-Za-z_]\w*)/, kind: 'class' },
  { regex: /^\s*(?:public\s+|private\s+|protected\s+|internal\s+)?interface\s+([A-Za-z_]\w*)/, kind: 'interface' },
  { regex: /^\s*(?:public\s+|private\s+|protected\s+|internal\s+)?(?:static\s+)?(?:async\s+)?[\w<>\[\],\s]+\s+([A-Za-z_]\w*)\s*\([^)]*\)\s*$/, kind: 'method' },
]

const RUBY_RULES: SymbolRule[] = [
  { regex: /^\s*def\s+(?:self\.)?([A-Za-z_]\w*[?!=]?)/, kind: 'function' },
  { regex: /^\s*class\s+([A-Za-z_]\w*)/, kind: 'class' },
  { regex: /^\s*module\s+([A-Za-z_]\w*)/, kind: 'module' },
]

const PHP_RULES: SymbolRule[] = [
  { regex: /^\s*(?:public\s+|private\s+|protected\s+)?function\s+([A-Za-z_]\w*)/, kind: 'function' },
  { regex: /^\s*(?:abstract\s+|final\s+)?class\s+([A-Za-z_]\w*)/, kind: 'class' },
  { regex: /^\s*interface\s+([A-Za-z_]\w*)/, kind: 'interface' },
]

const SWIFT_RULES: SymbolRule[] = [
  { regex: /^\s*(?:public\s+|private\s+|internal\s+)?(?:static\s+)?func\s+([A-Za-z_]\w*)/, kind: 'function' },
  { regex: /^\s*(?:public\s+|private\s+|internal\s+)?class\s+([A-Za-z_]\w*)/, kind: 'class' },
  { regex: /^\s*(?:public\s+|private\s+|internal\s+)?struct\s+([A-Za-z_]\w*)/, kind: 'struct' },
  { regex: /^\s*(?:public\s+|private\s+|internal\s+)?protocol\s+([A-Za-z_]\w*)/, kind: 'interface' },
  { regex: /^\s*(?:public\s+|private\s+|internal\s+)?enum\s+([A-Za-z_]\w*)/, kind: 'enum' },
]

const C_RULES: SymbolRule[] = [
  { regex: /^\s*(?:static\s+|inline\s+|extern\s+)?[\w*&<>,:\s]+\s+([A-Za-z_]\w*)\s*\([^;]*\)\s*\{?\s*$/, kind: 'function' },
  { regex: /^\s*(?:class|struct)\s+([A-Za-z_]\w*)/, kind: 'class' },
  { regex: /^\s*#define\s+([A-Za-z_]\w*)/, kind: 'variable' },
]

const SHELL_RULES: SymbolRule[] = [
  { regex: /^\s*(?:function\s+)?([A-Za-z_]\w*)\s*\(\)\s*\{/, kind: 'function' },
]

const SQL_RULES: SymbolRule[] = [
  { regex: /^\s*CREATE\s+(?:OR\s+REPLACE\s+)?(?:TABLE|VIEW|INDEX|PROCEDURE|FUNCTION)\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z_][\w.]*)/i, kind: 'class' },
]

const MARKDOWN_RULES: SymbolRule[] = [
  { regex: /^(#{1,6})\s+(.+)$/, kind: 'heading' },
]

/** 按扩展名选择规则集 */
function rulesFor(ext: string): SymbolRule[] {
  switch (ext) {
    case '.ts':
    case '.tsx':
    case '.js':
    case '.jsx':
    case '.mjs':
    case '.cjs':
    case '.vue':
    case '.svelte':
      return TS_RULES
    case '.py':
      return PY_RULES
    case '.go':
      return GO_RULES
    case '.rs':
      return RS_RULES
    case '.java':
    case '.kt':
    case '.kts':
    case '.scala':
      return JAVA_RULES
    case '.cs':
      return CS_RULES
    case '.rb':
      return RUBY_RULES
    case '.php':
      return PHP_RULES
    case '.swift':
    case '.m':
    case '.mm':
      return SWIFT_RULES
    case '.c':
    case '.cc':
    case '.cpp':
    case '.h':
    case '.hpp':
      return C_RULES
    case '.sh':
    case '.ps1':
      return SHELL_RULES
    case '.sql':
      return SQL_RULES
    case '.md':
      return MARKDOWN_RULES
    default:
      return []
  }
}

/** 抽取文件符号 */
export function extractSymbols(content: string, ext: string): CodeSymbol[] {
  const rules = rulesFor(ext)
  if (rules.length === 0) return []

  const symbols: CodeSymbol[] = []
  const lines = content.split('\n')

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    // 跳过纯注释行，减少噪音
    const trimmed = line.trimStart()
    if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue

    for (const rule of rules) {
      const m = rule.regex.exec(line)
      if (m && m[1]) {
        // Markdown 标题把整段文字作为名字
        const name = rule.kind === 'heading' ? m[2]?.trim() ?? '' : m[1]
        if (name) {
          symbols.push({ name, kind: rule.kind, line: i + 1 })
        }
        break
      }
    }
  }

  return symbols
}

// ==================== 分词 ====================

/**
 * 分词：同时按"整词"和"驼峰/下划线拆分"产出 token。
 *
 * 例如 `getUserById` → [`getuserbyid`, `get`, `user`, `by`, `id`]
 * 这样搜 "user" 也能命中。
 *
 * 中日韩文字没有空格分词，改用 bigram（相邻两字），
 * 例如「鉴权设计」→ [`鉴权`, `权设`, `设计`]，搜「鉴权」即可命中。
 */
export function tokenize(text: string): string[] {
  const tokens: string[] = []

  // 1. 标识符与数字
  const raw = text.match(/[A-Za-z_][A-Za-z0-9_]*|\d+/g)
  if (raw) {
    for (const word of raw) {
      const lower = word.toLowerCase()
      tokens.push(lower)

      // 驼峰 / 下划线拆分（仅对足够长的标识符）
      if (word.length >= 5) {
        const parts = word
          .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
          .replace(/_/g, ' ')
          .toLowerCase()
          .split(/\s+/)
          .filter((p) => p.length >= 2)
        if (parts.length > 1) tokens.push(...parts)
      }
    }
  }

  // 2. 中日韩文字：按 bigram 切分
  const cjk = text.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]+/g)
  if (cjk) {
    for (const segment of cjk) {
      if (segment.length === 1) {
        tokens.push(segment)
        continue
      }
      for (let i = 0; i < segment.length - 1; i += 1) {
        tokens.push(segment.slice(i, i + 2))
      }
    }
  }

  return tokens
}

// ==================== BM25 ====================

/** BM25 参数 */
const K1 = 1.5
const B = 0.75
/** 字段权重：符号名命中 > 路径命中 > 内容命中 */
const WEIGHT_SYMBOL = 3
const WEIGHT_PATH = 2
const WEIGHT_CONTENT = 1

/** 单个项目的索引 */
interface ProjectIndex {
  root: string
  files: Map<string, IndexedFile>
  /** 词 → 文档频次 */
  docFreq: Map<string, number>
  /** 平均文档长度 */
  avgLength: number
  updatedAt: number
}

/** 索引缓存（按项目根目录） */
const indexes = new Map<string, ProjectIndex>()

/** 判断是否应跳过 */
function shouldSkipDir(name: string): boolean {
  return SKIP_DIRS.has(name)
}

/** 递归收集待索引文件 */
async function collectFiles(root: string): Promise<string[]> {
  const result: string[] = []

  async function walk(dir: string, rel: string): Promise<void> {
    if (result.length >= MAX_FILES) return

    let entries
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }

    for (const entry of entries) {
      if (result.length >= MAX_FILES) return
      const relPath = rel ? `${rel}/${entry.name}` : entry.name

      if (entry.isDirectory()) {
        if (shouldSkipDir(entry.name)) continue
        await walk(path.join(dir, entry.name), relPath)
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase()
        if (INDEXED_EXTENSIONS.has(ext)) {
          result.push(relPath)
        }
      }
    }
  }

  await walk(root, '')
  return result
}

/** 构建索引 */
export async function buildIndex(root: string): Promise<IndexStats> {
  const absRoot = path.resolve(root)
  const relPaths = await collectFiles(absRoot)

  const files = new Map<string, IndexedFile>()
  const docFreq = new Map<string, number>()
  let totalLength = 0

  for (const relPath of relPaths) {
    const absPath = path.join(absRoot, relPath)
    let content: string
    try {
      const stat = await fs.stat(absPath)
      if (stat.size > MAX_FILE_BYTES) continue
      content = await fs.readFile(absPath, 'utf-8')
      if (content.includes('\u0000')) continue
    } catch {
      continue
    }

    const ext = path.extname(relPath).toLowerCase()
    const symbols = extractSymbols(content, ext)

    // 文档 = 路径词 + 符号名 + 内容词
    const tokens = [
      ...tokenize(relPath),
      ...symbols.flatMap((s) => tokenize(s.name)),
      ...tokenize(content),
    ]

    // 统计文档频次（每个词在本文件只计一次）
    const unique = new Set(tokens)
    for (const token of unique) {
      docFreq.set(token, (docFreq.get(token) ?? 0) + 1)
    }

    files.set(relPath, { path: relPath, symbols, tokens, length: tokens.length })
    totalLength += tokens.length
  }

  const index: ProjectIndex = {
    root: absRoot,
    files,
    docFreq,
    avgLength: files.size > 0 ? totalLength / files.size : 0,
    updatedAt: Date.now(),
  }
  indexes.set(absRoot, index)

  const symbolCount = Array.from(files.values()).reduce((sum, f) => sum + f.symbols.length, 0)
  return { files: files.size, symbols: symbolCount, updatedAt: index.updatedAt }
}

/** 获取已构建索引（不存在则返回 null） */
export function getIndexStats(root: string): IndexStats | null {
  const index = indexes.get(path.resolve(root))
  if (!index) return null
  const symbolCount = Array.from(index.files.values()).reduce(
    (sum, f) => sum + f.symbols.length,
    0,
  )
  return { files: index.files.size, symbols: symbolCount, updatedAt: index.updatedAt }
}

/** 移除某个文件的索引（文件变更时增量更新） */
export function invalidateFile(root: string, relPath: string): void {
  const index = indexes.get(path.resolve(root))
  if (!index) return
  index.files.delete(relPath)
  // 文档频次需要重建，成本可控（仅在下次查询前懒重建）
  index.updatedAt = 0
}

/** 单文件重新索引（增量更新用） */
export async function reindexFile(root: string, relPath: string): Promise<void> {
  const index = indexes.get(path.resolve(root))
  if (!index) return

  const absRoot = path.resolve(root)
  const absPath = path.join(absRoot, relPath)
  const ext = path.extname(relPath).toLowerCase()

  try {
    const stat = await fs.stat(absPath)
    if (stat.size > MAX_FILE_BYTES) {
      index.files.delete(relPath)
      return
    }
    const content = await fs.readFile(absPath, 'utf-8')
    if (content.includes('\u0000')) {
      index.files.delete(relPath)
      return
    }

    const symbols = extractSymbols(content, ext)
    const tokens = [
      ...tokenize(relPath),
      ...symbols.flatMap((s) => tokenize(s.name)),
      ...tokenize(content),
    ]
    index.files.set(relPath, { path: relPath, symbols, tokens, length: tokens.length })
    // 文档频次与平均长度需要重建
    rebuildStats(index)
  } catch {
    index.files.delete(relPath)
    rebuildStats(index)
  }
}

/** 重建文档频次与平均长度 */
function rebuildStats(index: ProjectIndex): void {
  index.docFreq.clear()
  let totalLength = 0
  for (const file of index.files.values()) {
    const unique = new Set(file.tokens)
    for (const token of unique) {
      index.docFreq.set(token, (index.docFreq.get(token) ?? 0) + 1)
    }
    totalLength += file.length
  }
  index.avgLength = index.files.size > 0 ? totalLength / index.files.size : 0
  index.updatedAt = Date.now()
}

/** 从文件内容里找最佳命中行 */
function bestLine(content: string[], terms: string[]): { line: number; snippet: string } | null {
  let bestIdx = -1
  let bestScore = 0

  for (let i = 0; i < content.length; i += 1) {
    const lineLower = (content[i] ?? '').toLowerCase()
    let score = 0
    for (const term of terms) {
      if (lineLower.includes(term)) score += 1
    }
    if (score > bestScore) {
      bestScore = score
      bestIdx = i
    }
  }

  if (bestIdx < 0) return null
  const raw = (content[bestIdx] ?? '').trim()
  return {
    line: bestIdx + 1,
    snippet: raw.length > 200 ? `${raw.slice(0, 200)}…` : raw,
  }
}

/** BM25 检索 */
export async function searchIndex(
  root: string,
  query: string,
  limit = 20,
): Promise<IndexSearchHit[]> {
  const absRoot = path.resolve(root)
  const index = indexes.get(absRoot)
  if (!index || index.files.size === 0) return []

  const terms = Array.from(new Set(tokenize(query)))
  if (terms.length === 0) return []

  const totalDocs = index.files.size
  const scores: Array<{ file: IndexedFile; score: number }> = []

  for (const file of index.files.values()) {
    // 词频统计
    const tf = new Map<string, number>()
    for (const token of file.tokens) {
      tf.set(token, (tf.get(token) ?? 0) + 1)
    }

    const pathLower = file.path.toLowerCase()
    const symbolNames = file.symbols.map((s) => s.name.toLowerCase())

    let score = 0
    for (const term of terms) {
      const freq = tf.get(term) ?? 0
      const df = index.docFreq.get(term) ?? 0
      if (freq === 0 && !pathLower.includes(term) && !symbolNames.some((n) => n.includes(term))) {
        continue
      }

      // IDF（加 1 平滑，避免除零）
      const idf = Math.log(1 + (totalDocs - df + 0.5) / (df + 0.5))
      // BM25 词频饱和
      const denom = freq + K1 * (1 - B + (B * file.length) / (index.avgLength || 1))
      const bm25 = (freq * (K1 + 1)) / (denom || 1)

      let termScore = idf * bm25 * WEIGHT_CONTENT

      // 符号名精确/前缀命中加权
      if (symbolNames.some((n) => n === term)) termScore += idf * WEIGHT_SYMBOL * 2
      else if (symbolNames.some((n) => n.includes(term))) termScore += idf * WEIGHT_SYMBOL

      // 路径命中加权
      if (pathLower.includes(term)) termScore += idf * WEIGHT_PATH

      score += termScore
    }

    if (score > 0) scores.push({ file, score })
  }

  scores.sort((a, b) => b.score - a.score)
  const top = scores.slice(0, limit)

  // 补充命中行与摘要
  const hits: IndexSearchHit[] = []
  for (const { file, score } of top) {
    // 符号选择优先级：完全相等 > 前缀 > 包含，避免 "Auth" 抢先命中 AuthOptions
    let matchedSymbol: CodeSymbol | null = null
    for (const level of ['exact', 'prefix', 'includes'] as const) {
      for (const symbol of file.symbols) {
        const lower = symbol.name.toLowerCase()
        const hit = terms.some((t) => {
          if (level === 'exact') return lower === t
          if (level === 'prefix') return lower.startsWith(t)
          return lower.includes(t)
        })
        if (hit) {
          matchedSymbol = symbol
          break
        }
      }
      if (matchedSymbol) break
    }

    // 读取内容定位最佳行（只对 top 结果读盘，避免全量 IO）
    let line = matchedSymbol?.line ?? 1
    let snippet = ''
    try {
      const content = await fs.readFile(path.join(absRoot, file.path), 'utf-8')
      const lines = content.split('\n')
      if (matchedSymbol) {
        snippet = (lines[matchedSymbol.line - 1] ?? '').trim().slice(0, 200)
      } else {
        const best = bestLine(lines, terms)
        if (best) {
          line = best.line
          snippet = best.snippet
        }
      }
    } catch {
      // 读失败时保留符号行号
    }

    hits.push({ path: file.path, symbol: matchedSymbol, score, line, snippet })
  }

  return hits
}

/** 查找符号定义（供"跳转到定义"使用） */
export function findSymbol(root: string, name: string): Array<{ path: string; symbol: CodeSymbol }> {
  const index = indexes.get(path.resolve(root))
  if (!index) return []

  const target = name.toLowerCase()
  const result: Array<{ path: string; symbol: CodeSymbol }> = []

  for (const file of index.files.values()) {
    for (const symbol of file.symbols) {
      if (symbol.name.toLowerCase() === target) {
        result.push({ path: file.path, symbol })
      }
    }
  }

  return result
}

/** 清空索引（切换项目时） */
export function clearIndex(root?: string): void {
  if (root) {
    indexes.delete(path.resolve(root))
  } else {
    indexes.clear()
  }
}
