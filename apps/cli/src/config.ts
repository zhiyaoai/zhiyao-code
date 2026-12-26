/**
 * CLI 配置读写。
 *
 * 位置：~/.zhiyao/config.json
 * 安全：文件权限 0600（仅本人可读写），token 存本地不落日志。
 */

import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** 默认后端地址 */
export const DEFAULT_BASE_URL = 'http://localhost:8000'

export interface CliConfig {
  /** 后端地址 */
  baseUrl: string
  /** 访问令牌 */
  token: string | null
  /** 用户名（展示用） */
  username: string | null
  /** 默认模型 id */
  modelId: number | null
  /** 默认项目根目录 */
  projectRoot: string | null
}

const EMPTY_CONFIG: CliConfig = {
  baseUrl: DEFAULT_BASE_URL,
  token: null,
  username: null,
  modelId: null,
  projectRoot: null,
}

/** 配置目录 */
export function configDir(): string {
  return path.join(os.homedir(), '.zhiyao')
}

/** 配置文件路径 */
export function configPath(): string {
  return path.join(configDir(), 'config.json')
}

/** 读取配置（不存在返回默认值） */
export async function loadConfig(): Promise<CliConfig> {
  try {
    const raw = await fs.readFile(configPath(), 'utf-8')
    const parsed = JSON.parse(raw) as Partial<CliConfig>
    return { ...EMPTY_CONFIG, ...parsed }
  } catch {
    return { ...EMPTY_CONFIG }
  }
}

/** 写入配置（0600 权限） */
export async function saveConfig(config: CliConfig): Promise<void> {
  await fs.mkdir(configDir(), { recursive: true })
  await fs.writeFile(configPath(), JSON.stringify(config, null, 2), {
    encoding: 'utf-8',
    mode: 0o600,
  })
}

/** 清空登录态（保留服务地址与项目目录） */
export async function clearAuth(): Promise<CliConfig> {
  const config = await loadConfig()
  const next: CliConfig = { ...config, token: null, username: null }
  await saveConfig(next)
  return next
}
