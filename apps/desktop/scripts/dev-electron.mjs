/**
 * 桌面端开发模式启动器（渲染层热更新）。
 *
 * 为什么不用 `vite build && electron .`：
 * 那样每次改一行界面代码都要重新构建整个渲染层（十几秒），
 * 而 Electron 主进程侧本来就支持通过 ELECTRON_RENDERER_URL 加载 dev server。
 *
 * 本脚本做三件事：
 * 1. 编译主进程（tsconfig.electron.json → dist-electron）
 * 2. 拉起 Vite dev server（渲染层热更新）
 * 3. 等端口就绪后再启动 Electron，避免白屏
 *
 * 运行：pnpm --filter @zywork/desktop dev:electron
 * 前置：后端已在 127.0.0.1:8000 运行（否则登录会失败，但界面能打开）
 *
 * 注意：改 electron/ 目录下的主进程代码后需要重启本脚本；
 * 改 src/ 下的渲染层代码会热更新，无需重启。
 */

import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DEV_SERVER_URL = process.env.ELECTRON_RENDERER_URL ?? 'http://localhost:5173'
const READY_TIMEOUT_MS = 60_000

// Windows 上 pnpm 是 .cmd，必须经过 shell 才能 spawn
const useShell = process.platform === 'win32'
const children = []
let exiting = false

function run(args, env) {
  // Windows 上 pnpm 是 .cmd，必须经过 shell 解析。
  // 这里把整个命令行合成一个字符串、args 传空数组，
  // 既能走 shell，又不会触发 Node 的 DEP0190 警告（shell + 非空 args 不转义）。
  // args 全部是脚本内常量，不来自外部输入。
  const child = spawn(
    useShell ? `pnpm ${args.join(' ')}` : 'pnpm',
    useShell ? [] : args,
    {
      cwd: root,
      stdio: 'inherit',
      shell: useShell,
      env: env ?? process.env,
    },
  )
  children.push(child)
  return child
}

function shutdown(code) {
  if (exiting) return
  exiting = true
  for (const child of children) {
    if (!child.killed) child.kill()
  }
  process.exit(code)
}

/** 轮询等待 dev server 就绪，避免 Electron 加载到空白页 */
async function waitForServer(url) {
  const deadline = Date.now() + READY_TIMEOUT_MS
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url)
      if (res.ok) return true
    } catch {
      // 还没起来，继续等
    }
    await new Promise((resolve) => setTimeout(resolve, 300))
  }
  return false
}

function startElectron() {
  const electron = run(['exec', 'electron', '.'], {
    ...process.env,
    ELECTRON_RENDERER_URL: DEV_SERVER_URL,
  })
  // Windows 下关闭窗口的退出码不一定是 0，这里只负责收尾
  electron.on('exit', () => shutdown(0))
}

async function main() {
  console.log('[dev:electron] 编译主进程…')
  const tsc = run(['exec', 'tsc', '-p', 'tsconfig.electron.json'])
  const tscCode = await new Promise((resolve) => tsc.on('exit', resolve))
  if (tscCode !== 0) {
    console.error('[dev:electron] 主进程编译失败')
    shutdown(tscCode ?? 1)
    return
  }

  console.log(`[dev:electron] 启动 Vite dev server…`)
  const vite = run(['exec', 'vite'])
  vite.on('exit', (code) => shutdown(code ?? 0))

  const ready = await waitForServer(DEV_SERVER_URL)
  if (!ready) {
    console.error(`[dev:electron] 等待 ${DEV_SERVER_URL} 超时，Vite 可能启动失败`)
    shutdown(1)
    return
  }

  console.log(`[dev:electron] 打开 Electron 窗口（${DEV_SERVER_URL}）`)
  startElectron()
}

process.on('SIGINT', () => shutdown(0))
process.on('SIGTERM', () => shutdown(0))

main().catch((error) => {
  console.error('[dev:electron] 启动失败:', error)
  shutdown(1)
})
