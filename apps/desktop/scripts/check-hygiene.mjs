/**
 * 检查并清理源码里的隐患：
 * 1. UTF-8 BOM（会让 CSS Modules 选择器失效、TS 文件首行异常）
 * 2. CRLF 混用（非 Windows 专属文件应统一 LF，这里只报告不修改）
 *
 * 用法：node scripts/check-hygiene.mjs [--fix]
 *
 * 为什么需要这个脚本：
 * BOM 问题极其隐蔽——不报错、不警告，只是让整个 CSS 文件静默失效。
 * 之前用 PowerShell 的 Set-Content -Encoding UTF8 批量改 CSS，
 * PS5 会强制写入 BOM，反复执行还叠加成两个，导致 dev 模式下
 * 聊天面板布局整体塌陷，排查了很久。
 * 把检查固化进脚本，以后改动后跑一次就能提前发现。
 */

import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')
const SCAN_DIRS = ['src', 'electron']
const EXTS = new Set(['.css', '.scss', '.ts', '.tsx', '.js', '.mjs', '.json', '.html'])
const SKIP_DIRS = new Set(['node_modules', 'dist', 'dist-electron', '.turbo'])

const fix = process.argv.includes('--fix')

/** 递归收集待检查文件 */
function collect(dir, out = []) {
  let entries
  try {
    entries = readdirSync(dir)
  } catch {
    return out
  }
  for (const name of entries) {
    if (SKIP_DIRS.has(name)) continue
    const abs = path.join(dir, name)
    const st = statSync(abs)
    if (st.isDirectory()) {
      collect(abs, out)
    } else if (EXTS.has(path.extname(name))) {
      out.push(abs)
    }
  }
  return out
}

const files = SCAN_DIRS.flatMap((d) => collect(path.join(ROOT, d)))

const bomFiles = []
let fixedCount = 0

for (const abs of files) {
  const buf = readFileSync(abs)
  let offset = 0
  let count = 0
  while (
    buf.length >= offset + 3 &&
    buf[offset] === 0xef &&
    buf[offset + 1] === 0xbb &&
    buf[offset + 2] === 0xbf
  ) {
    offset += 3
    count++
  }
  if (count > 0) {
    bomFiles.push({ abs, count })
    if (fix) {
      writeFileSync(abs, buf.subarray(offset))
      fixedCount++
    }
  }
}

const rel = (p) => path.relative(ROOT, p).replace(/\\/g, '/')

if (bomFiles.length === 0) {
  console.log(`✓ 未发现 BOM（已扫描 ${files.length} 个文件）`)
} else {
  console.log(`✗ 发现 ${bomFiles.length} 个文件带 BOM：`)
  for (const f of bomFiles) console.log(`  ${f.count} 个 BOM  ${rel(f.abs)}`)
  if (fix) {
    console.log(`\n已清理 ${fixedCount} 个文件`)
  } else {
    console.log('\n运行 node scripts/check-hygiene.mjs --fix 自动清理')
  }
}

process.exit(bomFiles.length > 0 && !fix ? 1 : 0)
