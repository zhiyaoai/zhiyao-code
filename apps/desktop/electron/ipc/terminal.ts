/**
 * 终端服务（主进程）：基于 node-pty 的真实 PTY。
 *
 * 安全设计：
 * 1. 工作目录必须是绝对路径且存在
 * 2. 环境变量剔除敏感项（与命令执行一致）
 * 3. 每个终端独立生命周期，窗口关闭时统一清理
 * 4. 输出通过事件推送，不阻塞主进程
 */

import { BrowserWindow } from 'electron'
import os from 'node:os'
import path from 'node:path'
import { promises as fs } from 'node:fs'

import type { IPty } from 'node-pty'
import * as pty from 'node-pty'

import {
  TERMINAL_CHANNELS,
  type TerminalCreateParams,
  type TerminalDataEvent,
  type TerminalExitEvent,
} from '../../shared/ipc.js'

/** 活动终端表：id → pty 实例 */
const terminals = new Map<string, IPty>()

/** 剔除敏感环境变量，避免泄露给终端子进程 */
function sanitizeEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const blocked = /^(.*_KEY|.*_SECRET|.*_TOKEN|.*PASSWORD|AWS_.*|GITHUB_TOKEN)$/i
  const result: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && !blocked.test(key)) {
      result[key] = value
    }
  }
  return result
}

/** 默认 shell：Windows 用 PowerShell，其他用 $SHELL */
function defaultShell(): { file: string; args: string[] } {
  if (process.platform === 'win32') {
    return { file: 'powershell.exe', args: ['-NoLogo'] }
  }
  const shell = process.env.SHELL || '/bin/bash'
  return { file: shell, args: [] }
}

/** 创建终端 */
export async function createTerminal(params: TerminalCreateParams): Promise<{ id: string }> {
  const { id } = params

  if (!id) throw new Error('终端 id 不能为空')

  /*
   * 未打开项目时前端传空 cwd，这里回退到用户主目录。
   *
   * 为什么不在前端算：渲染进程拿不到可靠的 home 路径
   * （没有暴露 env.homeDir，硬编码 C:\Users\xxx 跨平台会错）。
   * 主进程本来就能直接拿到，兜底放在这里最准确。
   */
  const cwd = params.cwd || os.homedir()

  if (!path.isAbsolute(cwd)) {
    throw new Error(`工作目录必须是绝对路径: ${cwd}`)
  }

  const stat = await fs.stat(cwd).catch(() => null)
  if (!stat?.isDirectory()) {
    throw new Error(`工作目录不存在: ${cwd}`)
  }

  // 同 id 重复创建：先清理旧实例
  const existing = terminals.get(id)
  if (existing) {
    existing.kill()
    terminals.delete(id)
  }

  const { file, args } = defaultShell()
  const ptyProcess = pty.spawn(file, args, {
    name: 'xterm-256color',
    cols: params.cols ?? 80,
    rows: params.rows ?? 24,
    cwd,
    env: sanitizeEnv(process.env),
    // Windows 需要 utf8 才能正确显示中文
    ...(process.platform === 'win32' ? { useConpty: true } : {}),
  })

  terminals.set(id, ptyProcess)

  // 输出推送到所有窗口（单窗口场景下等价于推给当前窗口）
  ptyProcess.onData((data: string) => {
    const payload: TerminalDataEvent = { id, data }
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        win.webContents.send(TERMINAL_CHANNELS.data, payload)
      }
    }
  })

  ptyProcess.onExit(({ exitCode }: { exitCode: number }) => {
    terminals.delete(id)
    const payload: TerminalExitEvent = { id, exitCode }
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        win.webContents.send(TERMINAL_CHANNELS.exit, payload)
      }
    }
  })

  return { id }
}

/** 写入数据（键盘输入） */
export function writeTerminal(id: string, data: string): null {
  const term = terminals.get(id)
  if (!term) throw new Error(`终端不存在: ${id}`)
  term.write(data)
  return null
}

/** 调整尺寸 */
export function resizeTerminal(id: string, cols: number, rows: number): null {
  const term = terminals.get(id)
  if (!term) throw new Error(`终端不存在: ${id}`)
  // 尺寸异常会导致渲染错乱，做边界保护
  term.resize(Math.max(1, Math.floor(cols)), Math.max(1, Math.floor(rows)))
  return null
}

/** 关闭终端 */
export function killTerminal(id: string): null {
  const term = terminals.get(id)
  if (term) {
    term.kill()
    terminals.delete(id)
  }
  return null
}

/** 关闭所有终端（应用退出时调用） */
export function disposeAllTerminals(): void {
  for (const [id, term] of terminals) {
    try {
      term.kill()
    } catch {
      // 忽略已退出的实例
    }
    terminals.delete(id)
  }
}

/** 默认工作目录（用户主目录），供渲染层无项目时兜底 */
export function defaultCwd(): string {
  return os.homedir()
}
