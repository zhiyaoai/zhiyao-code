/**
 * MCP 客户端接入（渲染层）。
 *
 * 职责：把「用户配置的 MCP 服务器」翻译成 agent-core 能用的工具 schema，
 * 并把模型对 `mcp__<serverId>__<tool>` 的调用路由回对应服务器。
 *
 * 为什么配置存本地而不是后端：
 * MCP 服务器多数是 stdio 本地进程（如 npx 起的文件系统服务器），
 * 凭据和环境变量属于「这台机器」而非「这个账号」，上传到服务端既无意义
 * 又增加泄露面。等团队共享需求出现时再加服务端同步。
 */

import type { ToolDefinition } from '@zhiyao/protocol'
import type { McpServerConfig, McpToolDef } from '../../shared/ipc.js'

/** 存储键 */
const STORAGE_KEY = 'zhiyao.mcp.servers'

/** 工具名前缀分隔符：mcp__<serverId>__<toolName> */
const PREFIX = 'mcp__'

/** 一个已连接服务器的运行时信息 */
interface ConnectedServer {
  config: McpServerConfig
  tools: McpToolDef[]
}

/** 已连接的服务器（按 id 索引，进程内缓存） */
let connected: ConnectedServer[] = []
/** 当前连接对应的配置指纹，配置变化时重连 */
let connectedFingerprint = ''

/** 读取本地配置 */
export function loadMcpConfigs(): McpServerConfig[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter(isValidConfig)
  } catch {
    return []
  }
}

/** 保存本地配置 */
export function saveMcpConfigs(configs: McpServerConfig[]): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(configs))
}

function isValidConfig(value: unknown): value is McpServerConfig {
  if (!value || typeof value !== 'object') return false
  const cfg = value as Partial<McpServerConfig>
  return (
    typeof cfg.id === 'number' &&
    typeof cfg.name === 'string' &&
    (cfg.transport === 'sse' || cfg.transport === 'streamable' || cfg.transport === 'stdio') &&
    (cfg.transport === 'stdio' ? typeof cfg.command === 'string' : typeof cfg.url === 'string')
  )
}

/** 把 MCP 工具名编码成全局唯一的工具名 */
function encodeToolName(serverId: number, toolName: string): string {
  return `${PREFIX}${serverId}__${toolName}`
}

/** 解析全局工具名；非 MCP 工具返回 null */
export function parseMcpToolName(
  name: string,
): { serverId: number; toolName: string } | null {
  if (!name.startsWith(PREFIX)) return null

  const rest = name.slice(PREFIX.length)
  const separator = rest.indexOf('__')
  if (separator <= 0) return null

  const serverId = Number(rest.slice(0, separator))
  const toolName = rest.slice(separator + 2)
  if (!Number.isInteger(serverId) || !toolName) return null

  return { serverId, toolName }
}

/** 把 MCP 的 inputSchema 转成 OpenAI function 参数（缺省时给空对象） */
function toParameters(schema: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!schema || typeof schema !== 'object') {
    return { type: 'object', properties: {} }
  }
  return schema
}

/** 服务器配置指纹：任何字段变化都视为需要重连 */
function fingerprint(configs: McpServerConfig[]): string {
  return JSON.stringify(
    [...configs].sort((a, b) => a.id - b.id).map((c) => ({
      id: c.id,
      transport: c.transport,
      url: c.url,
      command: c.command,
      args: c.args,
      env: c.env,
    })),
  )
}

/**
 * 连接全部已配置的服务器，返回可下发的工具 schema。
 *
 * 单个服务器连接失败不影响其他服务器：配置错一个不该让整套 MCP 失效，
 * 失败信息通过返回值带回给 UI 提示。
 */
export async function loadMcpTools(): Promise<{
  tools: ToolDefinition[]
  errors: Array<{ name: string; error: string }>
}> {
  const mcp = window.desktopAPI?.mcp
  if (!mcp) return { tools: [], errors: [] }

  const configs = loadMcpConfigs()
  if (configs.length === 0) {
    connected = []
    connectedFingerprint = ''
    return { tools: [], errors: [] }
  }

  // 配置未变时复用已有连接，避免每次对话都重连（stdio 重连要重启进程）
  const current = fingerprint(configs)
  if (current === connectedFingerprint && connected.length > 0) {
    return { tools: buildSchemas(connected), errors: [] }
  }

  const errors: Array<{ name: string; error: string }> = []
  const next: ConnectedServer[] = []

  for (const config of configs) {
    const result = await mcp.connect(config)
    if (result.ok) {
      next.push({ config, tools: result.tools ?? [] })
    } else {
      errors.push({ name: config.name, error: result.error ?? '连接失败' })
    }
  }

  connected = next
  connectedFingerprint = current

  return { tools: buildSchemas(connected), errors }
}

function buildSchemas(servers: ConnectedServer[]): ToolDefinition[] {
  const schemas: ToolDefinition[] = []

  for (const server of servers) {
    for (const tool of server.tools) {
      schemas.push({
        type: 'function',
        function: {
          name: encodeToolName(server.config.id, tool.name),
          // 带上服务器名，避免不同服务器有同名工具时模型分不清
          description: `[MCP: ${server.config.name}] ${tool.description ?? tool.name}`,
          parameters: toParameters(tool.inputSchema),
        },
      })
    }
  }

  return schemas
}

/**
 * 调用 MCP 工具。
 *
 * 返回结构化结果：MCP 的 content 是数组（文本 / 图片 / 资源引用），
 * 这里统一拍平成文本——模型对纯文本的理解最稳定，图片等富内容
 * 现阶段收益不足以抵消协议复杂度。
 */
export async function callMcpTool(
  name: string,
  args: Record<string, unknown>,
): Promise<{ success: boolean; output: string; errorCode?: string }> {
  const parsed = parseMcpToolName(name)
  if (!parsed) {
    return { success: false, output: `不是合法的 MCP 工具名: ${name}`, errorCode: 'TOOL_NOT_FOUND' }
  }

  const server = connected.find((s) => s.config.id === parsed.serverId)
  if (!server) {
    return {
      success: false,
      output: `MCP 服务器未连接（id=${parsed.serverId}），请检查配置`,
      errorCode: 'MCP_NOT_CONNECTED',
    }
  }

  const mcp = window.desktopAPI?.mcp
  if (!mcp) {
    return { success: false, output: 'MCP 不可用（请在 Electron 中运行）', errorCode: 'MCP_UNAVAILABLE' }
  }

  const result = await mcp.callTool(server.config, parsed.toolName, args)
  if (!result.ok) {
    return { success: false, output: result.error ?? '调用失败', errorCode: 'MCP_CALL_FAILED' }
  }

  return { success: true, output: flattenContent(result.result) }
}

/** 把 MCP 结果里的 content 数组拍平成文本 */
function flattenContent(result: unknown): string {
  if (!result || typeof result !== 'object') return String(result ?? '')

  const content = (result as { content?: unknown }).content
  if (!Array.isArray(content)) {
    return JSON.stringify(result, null, 2)
  }

  const parts = content.map((part) => {
    if (!part || typeof part !== 'object') return String(part)
    const item = part as { type?: string; text?: string; mimeType?: string; uri?: string }

    if (typeof item.text === 'string') return item.text
    if (item.type === 'image') return `[图片 ${item.mimeType ?? '未知类型'}]`
    if (item.type === 'resource') return `[资源 ${item.uri ?? ''}]`
    return JSON.stringify(part)
  })

  return parts.filter(Boolean).join('\n')
}

/** 关闭全部连接（配置变更时调用） */
export async function resetMcpConnections(): Promise<void> {
  const mcp = window.desktopAPI?.mcp
  const servers = connected
  connected = []
  connectedFingerprint = ''

  if (!mcp) return
  await Promise.all(servers.map((server) => mcp.close(server.config.id).catch(() => undefined)))
}

/**
 * 测试单个服务器配置。
 *
 * 设置页「测试连接」用它：只连这一台、只验证能列出工具，
 * 不影响已生效的连接池。测试通过后由调用方保存配置并重置连接，
 * 让下一次对话按新配置重连。
 */
export async function testMcpServer(
  config: McpServerConfig,
): Promise<{ ok: boolean; toolCount: number; error?: string }> {
  const mcp = window.desktopAPI?.mcp
  if (!mcp) return { ok: false, toolCount: 0, error: 'MCP 不可用（请在 Electron 中运行）' }

  const result = await mcp.connect(config)
  // 测完就关：测试连接不应占用连接池名额
  await mcp.close(config.id).catch(() => undefined)

  if (!result.ok) return { ok: false, toolCount: 0, error: result.error ?? '连接失败' }
  return { ok: true, toolCount: result.tools?.length ?? 0 }
}
