/**
 * Git 服务（主进程）：调用系统 git 命令。
 *
 * 设计原则（对应 docs/01-PRD.md §4.1 真实 Git 集成）：
 * 1. 直接调用真实 git，不用内存模拟
 * 2. 所有命令走 execFile（不经 shell），避免注入
 * 3. 参数中的路径经过校验，禁止逃逸项目根目录
 * 4. 输出解析为结构化数据，便于 UI 消费
 */

import { execFile } from 'node:child_process'
import path from 'node:path'
import { promises as fs } from 'node:fs'

import type {
  GitBranch,
  GitCommit,
  GitFileStatus,
  GitStatusResult,
} from '../../shared/ipc.js'

/** 命令超时 */
const GIT_TIMEOUT_MS = 15_000

/** 执行 git 命令，返回 stdout */
function runGit(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      args,
      { cwd, timeout: GIT_TIMEOUT_MS, maxBuffer: 10 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        if (error) {
          // git 未安装
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            reject(new Error('未检测到 git，请先安装 Git'))
            return
          }
          reject(new Error(stderr.trim() || error.message))
          return
        }
        resolve(stdout)
      },
    )
  })
}

/** 校验工作目录存在且为绝对路径 */
async function ensureCwd(root: string): Promise<string> {
  if (!root || !path.isAbsolute(root)) {
    throw new Error(`工作目录必须是绝对路径: ${root}`)
  }
  const stat = await fs.stat(root).catch(() => null)
  if (!stat?.isDirectory()) {
    throw new Error(`工作目录不存在: ${root}`)
  }
  return root
}

/** 校验文件路径未逃逸根目录 */
function ensureInRoot(root: string, relPath: string): string {
  if (path.isAbsolute(relPath) || relPath.startsWith('..')) {
    throw new Error(`非法路径: ${relPath}`)
  }
  const abs = path.resolve(root, relPath)
  if (abs !== root && !abs.startsWith(path.resolve(root) + path.sep)) {
    throw new Error(`路径越界: ${relPath}`)
  }
  return relPath
}

/**
 * 获取仓库状态。
 *
 * 用 porcelain=v1 -z 格式解析：比普通 status 稳定，且能处理文件名含空格。
 */
export async function getStatus(root: string): Promise<GitStatusResult> {
  const cwd = await ensureCwd(root)

  // 判断是否 Git 仓库
  try {
    await runGit(cwd, ['rev-parse', '--is-inside-work-tree'])
  } catch {
    return {
      isRepo: false,
      branch: null,
      upstream: null,
      ahead: 0,
      behind: 0,
      files: [],
      clean: true,
    }
  }

  // 分支
  let branch: string | null = null
  try {
    branch = (await runGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim()
  } catch {
    branch = null
  }

  // 上游与领先/落后
  let upstream: string | null = null
  let ahead = 0
  let behind = 0
  try {
    upstream = (await runGit(cwd, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'])).trim()
    const counts = (await runGit(cwd, ['rev-list', '--left-right', '--count', `HEAD...@{u}`])).trim()
    const [a, b] = counts.split(/\s+/)
    ahead = Number(a ?? 0)
    behind = Number(b ?? 0)
  } catch {
    // 无上游分支，忽略
  }

  // 文件状态
  const raw = await runGit(cwd, ['status', '--porcelain=v1', '-z'])
  const files: GitFileStatus[] = []
  // -z 格式：每项以 \0 分隔；重命名项为 "XY old\0new\0"
  const parts = raw.split('\0').filter(Boolean)
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i]!
    if (entry.length < 3) continue

    const index = entry[0]!
    const worktree = entry[1]!
    let filePath = entry.slice(3)

    // 重命名/复制：下一个字段是新路径
    if (index === 'R' || index === 'C') {
      const newPath = parts[++i]
      if (newPath) filePath = newPath
    }

    files.push({ path: filePath, index, worktree })
  }

  return {
    isRepo: true,
    branch,
    upstream,
    ahead,
    behind,
    files,
    clean: files.length === 0,
  }
}

/** 暂存文件 */
export async function stage(root: string, paths: string[]): Promise<null> {
  const cwd = await ensureCwd(root)
  if (paths.length === 0) throw new Error('未指定文件')
  const safe = paths.map((p) => ensureInRoot(cwd, p))
  await runGit(cwd, ['add', '--', ...safe])
  return null
}

/** 取消暂存 */
export async function unstage(root: string, paths: string[]): Promise<null> {
  const cwd = await ensureCwd(root)
  if (paths.length === 0) throw new Error('未指定文件')
  const safe = paths.map((p) => ensureInRoot(cwd, p))
  // 首次提交前没有 HEAD，用 rm --cached
  try {
    await runGit(cwd, ['reset', 'HEAD', '--', ...safe])
  } catch {
    await runGit(cwd, ['rm', '--cached', '-r', '--', ...safe])
  }
  return null
}

/**
 * 把 git 的原始报错翻译成用户能照着做的提示。
 *
 * 最常见的一类是「未配置提交身份」：
 *   Author identity unknown
 *   *** Please tell me who you are.
 *   fatal: unable to auto-detect email address
 * 原文直接抛给界面，用户只会看到一串英文，不知道要做什么。
 * 这里换成中文步骤（不改用户的 git 配置——那是用户的机器，不该被应用偷偷改）。
 */
function translateGitError(raw: string): string {
  if (
    /Author identity unknown|Please tell me who you are|unable to auto-detect email address/i.test(
      raw,
    )
  ) {
    return (
      '提交失败：本机 Git 还没有配置提交身份（用户名与邮箱）。' +
      '请在终端执行 git config --global user.name "你的名字" 与 ' +
      'git config --global user.email "you@example.com" 后重试。'
    )
  }
  if (/nothing to commit|no changes added to commit/i.test(raw)) {
    return '提交失败：没有已暂存的改动。请先暂存要提交的文件。'
  }
  if (/Please enter a commit message|Aborting commit due to empty commit message/i.test(raw)) {
    return '提交失败：提交信息不能为空。'
  }
  return raw
}

/** 提交 */
export async function commit(root: string, message: string): Promise<{ hash: string }> {
  const cwd = await ensureCwd(root)
  const trimmed = message.trim()
  if (!trimmed) throw new Error('提交信息不能为空')

  try {
    await runGit(cwd, ['commit', '-m', trimmed])
  } catch (err) {
    throw new Error(translateGitError((err as Error).message))
  }
  const hash = (await runGit(cwd, ['rev-parse', 'HEAD'])).trim()
  return { hash }
}

/** 分支列表 */
export async function listBranches(root: string): Promise<GitBranch[]> {
  const cwd = await ensureCwd(root)

  const current = (await runGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => '')).trim()

  const local = (await runGit(cwd, ['branch', '--format=%(refname:short)'])).split('\n').filter(Boolean)
  const remote = (await runGit(cwd, ['branch', '-r', '--format=%(refname:short)'])
    .catch(() => ''))
    .split('\n')
    .filter(Boolean)

  return [
    ...local.map((name) => ({ name, current: name === current, remote: false })),
    ...remote.map((name) => ({ name, current: false, remote: true })),
  ]
}

/** 切换分支 */
export async function checkout(root: string, branch: string): Promise<null> {
  const cwd = await ensureCwd(root)
  if (!branch.trim()) throw new Error('分支名不能为空')
  await runGit(cwd, ['checkout', branch])
  return null
}

/** 创建并切换到新分支 */
export async function createBranch(root: string, name: string): Promise<null> {
  const cwd = await ensureCwd(root)
  const trimmed = name.trim()
  if (!trimmed) throw new Error('分支名不能为空')
  // 分支名合法性由 git 校验，这里只挡明显异常
  if (/[\s~^:?*[\\]/.test(trimmed)) {
    throw new Error('分支名包含非法字符')
  }
  await runGit(cwd, ['checkout', '-b', trimmed])
  return null
}

/** 查看文件 diff。filePath 为空时返回整个仓库的差异。 */
export async function getDiff(
  root: string,
  filePath: string,
  staged = false,
): Promise<string> {
  const cwd = await ensureCwd(root)
  /*
   * 空路径 = 查看全部变更。
   *
   * 不能直接传 `git diff -- ''`——那会被 git 当成一个空文件名，
   * 结果永远为空。必须完全不传 pathspec 才会输出整个仓库的 diff。
   */
  if (!filePath) {
    const args = staged ? ['diff', '--cached'] : ['diff']
    return runGit(cwd, args)
  }

  const safe = ensureInRoot(cwd, filePath)
  const args = staged ? ['diff', '--cached', '--', safe] : ['diff', '--', safe]
  return runGit(cwd, args)
}

/** 提交历史 */
export async function getLog(root: string, limit = 20): Promise<GitCommit[]> {
  const cwd = await ensureCwd(root)
  // 用 \x1f 分隔字段，\x1e 分隔记录，避免提交信息含换行时解析错乱
  const raw = await runGit(cwd, [
    'log',
    `-${Math.max(1, limit)}`,
    '--pretty=format:%H\x1f%h\x1f%an\x1f%ad\x1f%s\x1e',
    '--date=iso',
  ])

  return raw
    .split('\x1e')
    .filter((record) => record.trim())
    .map((record) => {
      const [hash = '', shortHash = '', author = '', date = '', message = ''] = record
        .replace(/^\n/, '')
        .split('\x1f')
      return { hash, shortHash, author, date, message }
    })
}
