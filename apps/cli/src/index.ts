/**
 * CLI 入口。
 *
 * 命令：
 *   zhiyaoc login              登录
 *   zhiyaoc logout             登出
 *   zhiyaoc config             查看当前配置
 *   zhiyaoc models             列出可用模型
 *   zhiyaoc quota              查看额度
 *   zhiyaoc chat               进入交互式对话（默认命令）
 *   zhiyaoc run "<任务>"       单次执行任务后退出（适合脚本 / CI）
 *
 * 设计（docs/01-PRD.md §4.3）：
 * - 复用 agent-core，与桌面端同一套 ReAct 循环
 * - 纯 JS 依赖，可直接在 Termux 跑
 * - 非交互模式供 CI 集成
 */

import path from 'node:path'
import process from 'node:process'
import readline from 'node:readline'

import { AgentRuntime, type ApprovalDecision } from '@zhiyao/agent-core'

import {
  ApiError,
  fetchQuota,
  listModels,
  login,
  logout,
  syncTask,
  type ModelInfo,
} from './api.js'
import { clearAuth, loadConfig, saveConfig, type CliConfig } from './config.js'
import { CliModelClient } from './modelClient.js'
import { CliToolExecutor } from './toolExecutor.js'

/** 桌面端/CLI 共用的工具白名单 */
const TOOLS = [
  'read_file',
  'create_file',
  'edit_file',
  'delete_file',
  'list_directory',
  'search_files',
  'search_codebase',
  'run_command',
  'run_tests',
] as const

const HELP = `Zhiyao Code CLI — 终端里的 AI 编程助手

用法：
  zhiyaoc login                    登录（交互输入用户名密码）
  zhiyaoc logout                   登出
  zhiyaoc config [--base-url URL]  查看 / 设置后端地址
  zhiyaoc models                   列出可用模型
  zhiyaoc quota                    查看额度
  zhiyaoc chat [--dir DIR]         进入交互式对话
  zhiyaoc run "<任务>" [--dir DIR] 单次执行任务（脚本 / CI 用）

选项：
  --dir DIR         指定项目根目录（默认当前目录）
  --model ID        指定模型 id
  --yes             自动批准所有工具调用（谨慎使用）
  -h, --help        显示帮助
`

/** 主入口 */
async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  const command = argv[0] ?? 'chat'

  if (command === '-h' || command === '--help' || command === 'help') {
    process.stdout.write(HELP)
    return
  }

  const config = await loadConfig()

  switch (command) {
    case 'login':
      await cmdLogin(config)
      return
    case 'logout':
      await logout(config.baseUrl, config.token ?? '').catch(() => undefined)
      const cleared = await clearAuth()
      process.stdout.write(`已登出（${cleared.baseUrl}）\n`)
      return
    case 'config':
      await cmdConfig(config, argv)
      return
    case 'models':
      await cmdModels(config)
      return
    case 'quota':
      await cmdQuota(config)
      return
    case 'run':
      await cmdRun(config, argv)
      return
    case 'chat':
      await cmdChat(config, argv)
      return
    default:
      process.stdout.write(`未知命令：${command}\n\n${HELP}`)
      process.exitCode = 1
  }
}

// ==================== 命令实现 ====================

async function cmdLogin(config: CliConfig): Promise<void> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })

  const ask = (question: string): Promise<string> =>
    new Promise((resolve) => rl.question(question, (answer) => resolve(answer.trim())))

  try {
    const baseUrl = (await ask(`后端地址 [${config.baseUrl}]: `)) || config.baseUrl
    const username = await ask('用户名: ')
    const password = await askPassword('密码: ')

    if (!username || !password) {
      process.stderr.write('用户名与密码不能为空\n')
      process.exitCode = 1
      return
    }

    const result = await login(baseUrl, username, password)
    await saveConfig({
      ...config,
      baseUrl,
      token: result.access_token,
      username: result.user.display_name || result.user.username,
      modelId: config.modelId,
    })

    process.stdout.write(
      `\n登录成功：${result.user.display_name || result.user.username}\n` +
        `租户：${result.tenant.name}（${result.tenant.type}）\n`,
    )
  } catch (err) {
    process.stderr.write(`登录失败：${(err as Error).message}\n`)
    process.exitCode = 1
  } finally {
    rl.close()
  }
}

/** 隐藏输入读取密码（不回显） */
function askPassword(prompt: string): Promise<string> {
  return new Promise((resolve) => {
    process.stdout.write(prompt)

    const stdin = process.stdin
    const wasRaw = stdin.isRaw
    if (stdin.isTTY) stdin.setRawMode(true)
    stdin.resume()
    stdin.setEncoding('utf-8')

    let value = ''
    const onData = (char: string): void => {
      if (char === '\r' || char === '\n' || char === '\u0004') {
        cleanup()
        process.stdout.write('\n')
        resolve(value)
        return
      }
      if (char === '\u0003') {
        cleanup()
        process.stdout.write('\n')
        process.exit(130)
      }
      if (char === '\u007f' || char === '\b') {
        value = value.slice(0, -1)
        return
      }
      value += char
    }

    const cleanup = (): void => {
      stdin.removeListener('data', onData)
      if (stdin.isTTY) stdin.setRawMode(wasRaw ?? false)
      stdin.pause()
    }

    stdin.on('data', onData)
  })
}

async function cmdConfig(config: CliConfig, argv: string[]): Promise<void> {
  const flagIndex = argv.indexOf('--base-url')
  if (flagIndex >= 0) {
    const url = argv[flagIndex + 1]
    if (!url) {
      process.stderr.write('--base-url 需要一个地址\n')
      process.exitCode = 1
      return
    }
    await saveConfig({ ...config, baseUrl: url })
    process.stdout.write(`后端地址已设为 ${url}\n`)
    return
  }

  process.stdout.write(
    [
      `后端地址：${config.baseUrl}`,
      `登录状态：${config.token ? `已登录（${config.username ?? '未知用户'}）` : '未登录'}`,
      `默认模型：${config.modelId ?? '未设置（自动选默认）'}`,
      `项目目录：${config.projectRoot ?? '未设置（使用当前目录）'}`,
      '',
    ].join('\n'),
  )
}

async function cmdModels(config: CliConfig): Promise<void> {
  const token = requireToken(config)
  if (!token) return

  const models = await listModels(config.baseUrl, token)
  if (models.length === 0) {
    process.stdout.write('当前没有可用模型，请先在管理后台配置\n')
    return
  }

  process.stdout.write('可用模型：\n')
  for (const m of models) {
    const mark = m.is_default ? ' (默认)' : ''
    process.stdout.write(`  ${m.id}\t${m.name}${mark}\t${m.model_name}\n`)
  }
}

async function cmdQuota(config: CliConfig): Promise<void> {
  const token = requireToken(config)
  if (!token) return

  const quota = await fetchQuota(config.baseUrl, token)
  process.stdout.write(
    quota.unlimited
      ? '额度：不限（BYOK 租户）\n'
      : `额度余额：${quota.balance.toLocaleString('zh-CN')}\n`,
  )
}

async function cmdRun(config: CliConfig, argv: string[]): Promise<void> {
  const task = argv[1]
  if (!task || task.startsWith('--')) {
    process.stderr.write('缺少任务内容，例如：zhiyaoc run "把 README 翻译成英文"\n')
    process.exitCode = 1
    return
  }

  const opts = parseOptions(argv)
  const runtime = await createRuntime(config, opts)
  if (!runtime) return

  const report = await runtime.runtime.send(task)
  process.stdout.write(`\n【任务${report.status === 'completed' ? '完成' : '结束'}】${report.status}\n`)
  if (report.reason) process.stderr.write(`${report.reason}\n`)

  process.exitCode = report.status === 'completed' ? 0 : 1
}

async function cmdChat(config: CliConfig, argv: string[]): Promise<void> {
  const opts = parseOptions(argv)
  const created = await createRuntime(config, opts)
  if (!created) return

  const { runtime, modelId, root } = created

  process.stdout.write(
    `\nZhiyao Code CLI · 模型 ${modelId} · 目录 ${root}\n` +
      `输入内容开始对话；/exit 退出，/clear 清空上下文，/models 查看模型\n\n`,
  )

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })

  const ask = (): Promise<string> =>
    new Promise((resolve) => rl.question('你 > ', (answer) => resolve(answer)))

  // 逐轮对话，运行时跨轮复用保留上下文
  for (;;) {
    const input = (await ask()).trim()

    if (!input) continue
    if (input === '/exit' || input === '/quit') break
    if (input === '/clear') {
      runtime.reset()
      process.stdout.write('上下文已清空\n')
      continue
    }
    if (input === '/models') {
      await cmdModels(config).catch((err: Error) => process.stderr.write(`${err.message}\n`))
      continue
    }

    process.stdout.write('\n助手 > ')
    try {
      const report = await runtime.send(input)
      if (report.status !== 'completed' && report.reason) {
        process.stderr.write(`\n${report.reason}\n`)
      }
      process.stdout.write('\n')
    } catch (err) {
      process.stderr.write(`\n执行失败：${(err as Error).message}\n`)
    }
  }

  rl.close()
}

// ==================== 共用 ====================

interface RunOptions {
  dir?: string
  model?: string
  yes: boolean
}

function parseOptions(argv: string[]): RunOptions {
  const options: RunOptions = { yes: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--dir') {
      const value = argv[i + 1]
      if (value) {
        options.dir = value
        i += 1
      }
    } else if (arg === '--model') {
      const value = argv[i + 1]
      if (value) {
        options.model = value
        i += 1
      }
    } else if (arg === '--yes' || arg === '-y') {
      options.yes = true
    }
  }
  return options
}

function requireToken(config: CliConfig): string | null {
  if (!config.token) {
    process.stderr.write('尚未登录，请先执行：zhiyaoc login\n')
    process.exitCode = 1
    return null
  }
  return config.token
}

async function createRuntime(
  config: CliConfig,
  opts: RunOptions,
): Promise<{ runtime: AgentRuntime; modelId: number; root: string } | null> {
  const token = requireToken(config)
  if (!token) return null

  const root = path.resolve(opts.dir ?? config.projectRoot ?? process.cwd())

  // 解析模型 id
  let modelId = opts.model ? Number(opts.model) : (config.modelId ?? 0)
  if (!modelId) {
    const models = await listModels(config.baseUrl, token)
    const preferred: ModelInfo | undefined = models.find((m) => m.is_default) ?? models[0]
    if (!preferred) {
      process.stderr.write('当前没有可用模型，请先在管理后台配置\n')
      process.exitCode = 1
      return null
    }
    modelId = preferred.id
  }

  const runtime = new AgentRuntime({
    modelClient: new CliModelClient({
      baseUrl: config.baseUrl,
      modelId,
      getToken: () => config.token,
    }),
    toolExecutor: new CliToolExecutor({
      root,
      output: (text) => process.stdout.write(text),
    }),
    systemPrompt: buildSystemPrompt(root),
    projectRoot: root,
    approvalMode: opts.yes ? 'full' : 'auto',
    allowedTools: TOOLS,
    events: {
      onTextDelta: (delta) => process.stdout.write(delta),
      onThinkingDelta: () => undefined,
      onToolStart: (name, args) => {
        const brief = JSON.stringify(args).slice(0, 120)
        process.stdout.write(`\n⚙ ${name} ${brief}\n`)
      },
      onToolEnd: (name, result) => {
        const flag = result.success ? '✓' : '✕'
        process.stdout.write(`${flag} ${name}\n`)
      },
      onApprovalRequest: (req) =>
        requestApproval(req.toolName, req.reason).then((decision) => decision),
      onError: (err) => process.stderr.write(`\n错误：${err.message}\n`),
    },
  })

  return { runtime, modelId, root }
}

/** 交互式审批（`--yes` 模式下不会走到这里） */
async function requestApproval(toolName: string, reason: string): Promise<ApprovalDecision> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  const answer = await new Promise<string>((resolve) =>
    rl.question(`\n需要确认：${toolName}（${reason}）\n批准？[y/N/a=全部批准] `, (a) =>
      resolve(a.trim().toLowerCase()),
    ),
  )
  rl.close()

  if (answer === 'a') return 'approve_all'
  if (answer === 'y' || answer === 'yes') return 'approve'
  return 'reject'
}

function buildSystemPrompt(projectRoot: string): string {
  return [
    '你是一个专业的编程助手，运行在用户的终端环境中。',
    `当前项目根目录：${projectRoot}`,
    '',
    '工作原则：',
    '1. 修改代码前先用 read_file 或 search_codebase 了解现状。',
    '2. 大文件请用大 limit 分段读取（建议 ≥400 行）。',
    '3. 优先用 edit_file 做精确替换，而不是重写整个文件。',
    '4. 所有路径使用项目相对路径。',
  ].join('\n')
}

// ==================== 启动 ====================

main().catch((err: unknown) => {
  if (err instanceof ApiError) {
    process.stderr.write(`请求失败：${err.message}\n`)
  } else {
    process.stderr.write(`未处理错误：${(err as Error).message}\n`)
  }
  process.exitCode = 1
})

/** 供测试与外部调用 */
export { syncTask }
