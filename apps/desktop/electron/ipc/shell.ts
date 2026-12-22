/**
 * Shell 服务（主进程）：命令执行与系统对话框。
 *
 * 安全设计：
 * 1. 命令执行使用 shell:false + 参数数组，避免注入
 * 2. 工作目录必须是绝对路径且存在
 * 3. 超时强制终止，防止挂死
 * 4. 输出截断，防止超大输出撑爆 IPC
 *
 * 注意：危险命令的审批在渲染层的 agent-core 中完成，
 * 此处只负责执行，不重复判定（职责分离）。
 */

import { execFile, spawn } from 'node:child_process'
import { promises as fs } from 'node:fs'
import path from 'node:path'

import { dialog, shell } from 'electron'

import type { PickedAttachment, RunCommandParams, RunCommandResult } from '../../shared/ipc.js'

/** 单次命令默认超时 */
const DEFAULT_TIMEOUT_MS = 120_000
/** 输出截断上限（字符） */
const MAX_OUTPUT_CHARS = 30_000

/**
 * 执行命令。
 *
 * Windows 使用 PowerShell，macOS/Linux 使用 bash -c。
 * 命令通过 -Command / -c 传入，因此仍存在 shell 解析，
 * 但这是执行用户/AI 意图命令的必然代价；危险命令由上层审批拦截。
 */
export async function runCommand(params: RunCommandParams): Promise<RunCommandResult> {
  const { cwd, command } = params
  const timeoutMs = params.timeoutMs ?? DEFAULT_TIMEOUT_MS

  if (!cwd || !path.isAbsolute(cwd)) {
    throw new Error(`工作目录必须是绝对路径: ${cwd}`)
  }

  // 校验目录存在
  const stat = await fs.stat(cwd).catch(() => null)
  if (!stat?.isDirectory()) {
    throw new Error(`工作目录不存在: ${cwd}`)
  }

  const isWindows = process.platform === 'win32'
  const file = isWindows ? 'powershell.exe' : '/bin/bash'
  const args = isWindows
    ? ['-NoProfile', '-NonInteractive', '-Command', command]
    : ['-lc', command]

  return new Promise<RunCommandResult>((resolve, reject) => {
    const child = execFile(
      file,
      args,
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: 10 * 1024 * 1024,
        windowsHide: true,
        // 继承环境但剔除敏感变量（防泄露到子进程日志）
        env: sanitizeEnv(process.env),
      },
      (error, stdout, stderr) => {
        if (error && (error as NodeJS.ErrnoException).code === 'ENOENT') {
          reject(new Error(`命令解释器不可用: ${file}`))
          return
        }

        const timedOut = Boolean(error && (error as { killed?: boolean }).killed)

        /*
         * 超时必须杀掉**整个进程树**，不能只依赖 execFile 的 timeout。
         *
         * execFile 的 timeout 只 kill 直接子进程（powershell.exe / bash），
         * 但它启动的孙进程（`pnpm dev` 起的 node、`uvicorn`、watch 构建等）
         * 会继续存活。表现为：工具已报「超时结束」→ 从运行中列表移除，
         * 但进程其实还在跑，用户看到「列表说没了、后台还在跑」的矛盾。
         *
         * 放在 callback 里做而不是监听 exit：callback 拿到的是最终
         * timedOut 判定，语义明确；exit 事件拿不到可靠的「是否超时」信号
         * （child.killed 只表示调用过 kill，不代表超时）。
         */
        if (timedOut && child.pid !== undefined) {
          killProcessTree(child.pid)
        }

        resolve({
          stdout: truncate(stdout ?? ''),
          stderr: truncate(stderr ?? ''),
          // execFile 的 error.code 是退出码（数字），无错误则为 0
          exitCode: error ? Number((error as { code?: number }).code ?? 1) : 0,
          timedOut,
        })
      },
    )
  })
}

/**
 * 递归杀掉进程树（含所有子孙进程）。
 *
 * 为什么需要：execFile 超时只杀直接子进程，shell 启动的孙进程会被孤儿化
 * 并继续占用端口 / CPU。用户会看到「列表说命令结束了，后台进程还在跑」。
 *
 * Windows 用 taskkill /T 递归；类 Unix 用进程组负 pid（需要子进程
 * 以 detached 方式启动才成组，这里兜底尝试，失败则不影响主流程）。
 */
function killProcessTree(pid: number): void {
  if (process.platform === 'win32') {
    try {
      spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      })
    } catch {
      // taskkill 不可用时忽略：execFile 自身的 kill 已清掉直接子进程
    }
    return
  }
  try {
    // 负 pid = 整个进程组
    process.kill(-pid, 'SIGKILL')
  } catch {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // 进程已退出或权限不足，忽略
    }
  }
}

/** 打开文件夹选择对话框。 */
export async function openFolderDialog(): Promise<string | null> {
  const result = await dialog.showOpenDialog({
    properties: ['openDirectory', 'createDirectory'],
    title: '选择项目文件夹',
  })

  if (result.canceled || result.filePaths.length === 0) {
    return null
  }
  return result.filePaths[0] ?? null
}

/** 支持的图片格式（与 fs.readImage 保持一致） */
const PICK_IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
}

/** 单张图片上限 8MB：base64 后约 10.7MB，再大 IPC 与上游都会吃力 */
const MAX_PICK_IMAGE_BYTES = 8 * 1024 * 1024

/**
 * 文本附件上限 1MB。
 *
 * 为什么比图片小得多：文本要拼进 prompt，直接吃模型的上下文窗口。
 * 1MB 纯文本约 25 万 token，已经超过多数模型的窗口；实际还会按
 * MAX_TEXT_CHARS 再截断一次。设这个上限是为了在读盘阶段就挡住
 * 误选的大文件（比如误选了几个 G 的日志）。
 */
const MAX_TEXT_BYTES = 1024 * 1024

/**
 * 文本附件读取上限（字符）。
 *
 * 与 MAX_TEXT_BYTES 是两道独立闸门：
 * - MAX_TEXT_BYTES 挡「文件本身太大」
 * - MAX_TEXT_CHARS 挡「读出来拼进 prompt 后太长」
 * 8 万字符 ≈ 2.7 万 token，足够放一个中等源码文件，
 * 同时保证单次对话不会被一个文件吃掉全部上下文。
 */
const MAX_TEXT_CHARS = 80_000

/**
 * 判定「按文本读」的扩展名。
 *
 * 用白名单而不是「排除二进制」：宁可漏判成 rejected 让用户看到明确提示，
 * 也不要把一个二进制文件当文本读进来，塞一堆乱码给模型。
 */
const TEXT_EXTENSIONS = new Set([
  // 代码
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.vue', '.svelte',
  '.py', '.go', '.rs', '.java', '.kt', '.c', '.h', '.cpp', '.hpp', '.cs',
  '.rb', '.php', '.swift', '.scala', '.lua', '.r', '.dart', '.ex', '.exs',
  // 标记 / 样式
  '.html', '.htm', '.css', '.scss', '.sass', '.less', '.xml', '.svg',
  // 数据 / 配置
  '.json', '.jsonc', '.yaml', '.yml', '.toml', '.ini', '.env', '.conf',
  '.csv', '.tsv', '.sql', '.graphql', '.gql', '.proto',
  // 文档
  '.md', '.mdx', '.txt', '.log', '.rst', '.tex',
  // 脚本
  '.sh', '.bash', '.zsh', '.ps1', '.bat', '.cmd',
  // 其它纯文本
  '.gitignore', '.dockerignore', '.editorconfig', '.prettierrc', '.eslintrc',
])

/** 无扩展名但确实是文本的文件名（Dockerfile / Makefile 之类） */
const TEXT_FILENAMES = new Set([
  'dockerfile',
  'makefile',
  'license',
  'readme',
  'changelog',
  '.gitignore',
  '.env',
  '.editorconfig',
  '.npmrc',
  '.prettierrc',
])

/** 判断是否按文本读取 */
function isTextFile(filePath: string): boolean {
  const base = path.basename(filePath).toLowerCase()
  if (TEXT_FILENAMES.has(base)) return true
  const ext = path.extname(base)
  return TEXT_EXTENSIONS.has(ext)
}

/**
 * 选择附件（图片 / 文本 / 二进制）。
 *
 * 三种结果分别处理：
 * - 图片 → base64，走多模态附件
 * - 文本 → 读成字符串，由渲染层拼进 prompt
 * - 其它二进制 → rejected，带原因提示用户（不静默丢弃）
 *
 * 为什么必须给出 rejected 而不是过滤掉：用户选了 pdf/zip，
 * 界面上什么都不出现，会以为「功能坏了」。明确提示「不支持二进制文件」
 * 才能让用户改用「@ 引用」或其它方式。
 */
export async function pickAttachments(): Promise<PickedAttachment[]> {
  const result = await dialog.showOpenDialog({
    properties: ['openFile', 'multiSelections'],
    title: '选择文件',
    filters: [
      {
        name: '支持的文件',
        extensions: [
          // 图片
          'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp',
          // 代码 / 文本（其余扩展名靠「所有文件」兜底）
          'ts', 'tsx', 'js', 'jsx', 'py', 'go', 'rs', 'java', 'c', 'h', 'cpp',
          'md', 'txt', 'json', 'yaml', 'yml', 'toml', 'xml', 'html', 'css',
        ],
      },
      { name: '所有文件', extensions: ['*'] },
    ],
  })

  if (result.canceled || result.filePaths.length === 0) return []

  const picked: PickedAttachment[] = []
  for (const filePath of result.filePaths) {
    const name = path.basename(filePath)
    const ext = path.extname(filePath).toLowerCase()

    // 1. 图片：base64
    const imageMime = PICK_IMAGE_MIME[ext]
    if (imageMime) {
      const stat = await fs.stat(filePath)
      if (stat.size > MAX_PICK_IMAGE_BYTES) {
        picked.push({
          kind: 'rejected',
          path: filePath,
          name,
          reason: `图片过大（${(stat.size / 1024 / 1024).toFixed(1)}MB），上限 ${MAX_PICK_IMAGE_BYTES / 1024 / 1024}MB`,
        })
        continue
      }
      const buffer = await fs.readFile(filePath)
      picked.push({
        kind: 'image',
        path: filePath,
        name,
        mimeType: imageMime,
        data: buffer.toString('base64'),
        bytes: buffer.byteLength,
      })
      continue
    }

    // 2. 文本：读成字符串
    if (isTextFile(filePath)) {
      const stat = await fs.stat(filePath)
      if (stat.size > MAX_TEXT_BYTES) {
        picked.push({
          kind: 'rejected',
          path: filePath,
          name,
          reason: `文件过大（${(stat.size / 1024 / 1024).toFixed(1)}MB），文本附件上限 ${MAX_TEXT_BYTES / 1024 / 1024}MB`,
        })
        continue
      }
      const raw = await fs.readFile(filePath, 'utf8')
      const truncated = raw.length > MAX_TEXT_CHARS
      picked.push({
        kind: 'text',
        path: filePath,
        name,
        content: truncated ? raw.slice(0, MAX_TEXT_CHARS) : raw,
        bytes: stat.size,
        truncated,
      })
      continue
    }

    // 3. 其它：明确拒绝，不静默丢弃
    picked.push({
      kind: 'rejected',
      path: filePath,
      name,
      reason: '不支持二进制文件（目前支持图片与代码/文本类文件）',
    })
  }
  return picked
}

/**
 * 在系统文件管理器中显示并选中目标。
 *
 * 路径必须在项目根内：渲染层理论上只能拿到项目内路径，
 * 但 IPC 通道对渲染层是开放的，若被注入内容利用，
 * 不校验就等于给了一条「探测任意磁盘位置是否存在」的通道。
 * 校验与 fs.resolveInRoot 同源（复用其规则，避免两处实现漂移）。
 */
export async function showItemInFolder(params: { root: string; path: string }): Promise<null> {
  const absRoot = path.resolve(params.root)
  const target = path.resolve(absRoot, params.path)

  if (target !== absRoot && !target.startsWith(absRoot + path.sep)) {
    throw new Error(`路径越界: ${params.path}`)
  }

  const stat = await fs.stat(target).catch(() => null)
  if (!stat) throw new Error(`路径不存在: ${params.path}`)

  shell.showItemInFolder(target)
  return null
}

/** 剔除敏感环境变量，避免泄露给子进程。 */
function sanitizeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const blocked = /^(.*_KEY|.*_SECRET|.*_TOKEN|.*PASSWORD|AWS_.*|GITHUB_TOKEN)$/i
  const result: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(env)) {
    if (!blocked.test(key)) {
      result[key] = value
    }
  }
  return result
}

/** 截断过长输出。 */
function truncate(text: string): string {
  if (text.length <= MAX_OUTPUT_CHARS) return text
  const omitted = text.length - MAX_OUTPUT_CHARS
  return `${text.slice(0, MAX_OUTPUT_CHARS)}\n\n…（输出过长，已省略 ${omitted} 字符）`
}
