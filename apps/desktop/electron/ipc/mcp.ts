/**
 * MCP 客户端（主进程）。
 *
 * MCP（Model Context Protocol）是工具生态的唯一扩展点：没有它，
 * 每接入一个外部工具都要改我们的代码；有了它，用户可以自己配服务器。
 *
 * 支持三种传输，按探测自动协商：
 * - sse          经典 SSE（MCP 2024-11-05）：GET 事件流拿 endpoint，POST JSON-RPC
 * - streamable   Streamable HTTP（MCP 2025-03-26）：单一 URL 直接 POST
 * - stdio        本地命令：spawn 子进程，stdin/stdout 行式 JSON-RPC
 *
 * 连接放在主进程而非渲染进程：stdio 需要 spawn 子进程，渲染进程没有该能力；
 * 且 MCP 服务器通常需要访问本机文件或内网服务，渲染层受 CSP 与沙箱限制。
 */

import { spawn, type ChildProcess } from 'node:child_process'
import {
  request as nodeHttpRequest,
  type ClientRequest,
  type IncomingMessage,
} from 'node:http'
import { request as nodeHttpsRequest } from 'node:https'
import { createInterface } from 'node:readline'

import type {
  McpCallResult,
  McpConnectResult,
  McpServerConfig,
  McpToolDef,
} from '../../shared/ipc.js'

/** JSON-RPC 响应 */
interface JsonRpcResponse {
  jsonrpc: '2.0'
  id?: number | string
  result?: unknown
  error?: { code: number; message: string }
}

interface PendingCall {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

/** 协议版本：优先用新版，老服务器会在 initialize 响应里协商回落到自己的版本 */
const PROTOCOL_VERSION = '2025-03-26'
const CONNECT_TIMEOUT_MS = 15_000
const CALL_TIMEOUT_MS = 120_000
/** 空闲连接回收阈值 */
const POOL_TTL_MS = 30 * 60 * 1000
/** 错误文本回传给模型时的截断长度 */
const ERROR_TEXT_MAX = 500

/**
 * 单个服务器连接。
 *
 * 三种传输的差异只体现在「怎么把 JSON-RPC 发出去 / 收回来」，
 * initialize、tools/list、tools/call 的语义完全相同，
 * 因此上层 call() 只做一次分派，不重复写三套流程。
 */
class McpConnection {
  private process: ChildProcess | null = null
  private endpoint: string | null = null
  private sessionId: string | null = null
  private nextId = 1
  private readonly pending = new Map<number, PendingCall>()
  private sseAbort: AbortController | null = null
  /** stdio 首次收到消息即视为就绪 */
  private stdioReady = false
  private readonly readyWaiters: Array<() => void> = []

  lastUsedAt = Date.now()

  constructor(private readonly config: McpServerConfig) {}

  /** 建连 + initialize + tools/list */
  async connect(): Promise<McpToolDef[]> {
    if (this.config.transport === 'stdio') {
      await this.startStdio()
    } else {
      await this.negotiateHttp()
    }

    await this.call('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'Zhiyao Code', version: '1.0.0' },
    })
    await this.notify('notifications/initialized', {})

    return this.listTools()
  }

  async listTools(): Promise<McpToolDef[]> {
    const result = (await this.call('tools/list', {})) as { tools?: McpToolDef[] } | null
    return result?.tools ?? []
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    const result = await this.call('tools/call', { name, arguments: args }, CALL_TIMEOUT_MS)

    /*
     * MCP 用 result.isError 表达工具执行失败（不是 JSON-RPC error 层）。
     * 不读这个字段，GitHub token 失效之类的失败会被当成「成功但空结果」
     * 上抛，模型据此做出错误判断。
     */
    if (result && typeof result === 'object' && (result as { isError?: unknown }).isError === true) {
      throw new Error(`MCP 工具执行失败：${extractText(result) || '服务器未返回错误详情'}`)
    }
    return result
  }

  async close(): Promise<void> {
    this.sseAbort?.abort()

    for (const [, call] of this.pending) {
      clearTimeout(call.timer)
      call.reject(new Error('连接已关闭'))
    }
    this.pending.clear()

    if (this.process) {
      try {
        this.process.kill()
      } catch {
        // 进程可能已自行退出
      }
      this.process = null
    }
  }

  // ---------- stdio ----------

  private startStdio(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (!this.config.command) {
        reject(new Error('stdio 模式缺少 command'))
        return
      }

      const args = parseArgs(this.config.args)
      if (args === null) {
        reject(new Error('args 不是合法的 JSON 字符串数组'))
        return
      }

      /*
       * Windows 下 npx / pnpm 等是 .cmd 包装脚本，不经 shell 无法直接 spawn。
       * 已带可执行后缀的（.exe / .cmd / .bat）保持原样，避免被 shell 二次解析。
       */
      const useShell = process.platform === 'win32' && !/\.(exe|bat|cmd)$/i.test(this.config.command)

      try {
        this.process = spawn(this.config.command, args, {
          env: { ...process.env, ...(this.config.env ?? {}) },
          shell: useShell,
          stdio: ['pipe', 'pipe', 'pipe'],
        })
      } catch (err) {
        reject(new Error(`启动失败: ${errorMessage(err)}`))
        return
      }

      const child = this.process
      let stderrTail = ''

      child.stderr?.setEncoding('utf-8')
      child.stderr?.on('data', (chunk: string) => {
        stderrTail = (stderrTail + chunk).slice(-2000)
      })

      child.on('error', (err) => reject(new Error(`启动失败: ${err.message}`)))
      child.on('exit', (code) => {
        if (!this.stdioReady) {
          const detail = stderrTail ? `：${stderrTail.slice(-300)}` : ''
          reject(new Error(`进程退出（code ${code}）${detail}`))
          return
        }
        this.rejectAllPending(new Error(`MCP 进程退出（code ${code}）`))
      })

      const reader = createInterface({ input: child.stdout! })
      reader.on('line', (line) => this.handleJsonLine(line))

      this.waitForFirstMessage().then(resolve, reject)
    })
  }

  /** stdio 没有显式握手，收到任意一行合法 JSON 即视为就绪 */
  private waitForFirstMessage(): Promise<void> {
    if (this.stdioReady) return Promise.resolve()

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(
          new Error(
            '等待 MCP 进程响应超时（15s）——请检查 command / args 是否正确、依赖是否已安装',
          ),
        )
      }, CONNECT_TIMEOUT_MS)

      this.readyWaiters.push(() => {
        clearTimeout(timer)
        resolve()
      })
    })
  }

  private handleJsonLine(line: string): void {
    const trimmed = line.trim()
    if (!trimmed) return

    let message: JsonRpcResponse
    try {
      message = JSON.parse(trimmed) as JsonRpcResponse
    } catch {
      // 服务器往 stdout 打日志是常见情况，忽略非 JSON 行
      return
    }

    if (!this.stdioReady) {
      this.stdioReady = true
      for (const waiter of this.readyWaiters) waiter()
      this.readyWaiters.length = 0
    }

    if (message.id === undefined) return
    this.settlePending(Number(message.id), message)
  }

  // ---------- HTTP（sse / streamable） ----------

  private async negotiateHttp(): Promise<void> {
    if (!this.config.url) throw new Error('HTTP 传输缺少 url')

    /*
     * 探测方式：先 GET 一次看 Content-Type。
     * - text/event-stream → 经典 SSE，需要在事件流里等 endpoint 事件
     * - 其他（application/json 等）→ Streamable HTTP，URL 即端点
     */
    const probe = await httpRequest('GET', this.config.url, {
      Accept: 'text/event-stream, application/json',
      ...this.authHeaders(),
    })

    const contentType = String(probe.headers['content-type'] ?? '').toLowerCase()
    if (contentType.includes('text/event-stream')) {
      this.endpoint = await this.sseHandshake()
      return
    }

    this.endpoint = this.config.url
  }

  /** SSE 握手：打开事件流，等 endpoint 事件拿到 POST 地址 */
  private sseHandshake(): Promise<string> {
    return new Promise((resolve, reject) => {
      const url = this.config.url!
      const controller = new AbortController()
      this.sseAbort = controller

      let settled = false
      const finish = (endpoint: string) => {
        if (settled) return
        settled = true
        resolve(endpoint)
      }
      const fail = (error: Error) => {
        if (settled) return
        settled = true
        reject(error)
      }

      const req = httpStream(
        'GET',
        url,
        { Accept: 'text/event-stream', ...this.authHeaders() },
        controller.signal,
        (response) => {
          if (response.statusCode && response.statusCode >= 300) {
            response.resume()
            fail(new Error(`SSE 握手失败：HTTP ${response.statusCode}`))
            return
          }

          response.setEncoding('utf-8')
          let buffer = ''

          response.on('data', (chunk: string) => {
            buffer += chunk

            let boundary = buffer.indexOf('\n\n')
            while (boundary >= 0) {
              const block = buffer.slice(0, boundary)
              buffer = buffer.slice(boundary + 2)

              const parsed = parseSseBlock(block)
              // 标准 SSE 服务器先推 endpoint，再推 message
              if (parsed.event === 'endpoint' && parsed.data) {
                finish(absolutize(parsed.data, url))
                return
              }
              // 少数服务器跳过 endpoint 直接推消息，此时 URL 兜底
              if (parsed.event === 'message' || parsed.data.startsWith('{')) {
                finish(url)
                return
              }

              boundary = buffer.indexOf('\n\n')
            }
          })

          response.on('error', (err) => fail(new Error(`SSE 流异常: ${err.message}`)))
          response.on('end', () => fail(new Error('SSE 流提前结束（未收到 endpoint）')))
        },
      )

      req.on('error', (err) => fail(new Error(`SSE 握手失败: ${err.message}`)))
      req.setTimeout(CONNECT_TIMEOUT_MS, () => {
        req.destroy(new Error('SSE 握手超时（15s）'))
      })
      req.end()
    })
  }

  /**
   * 远程 HTTP 服务器的鉴权头。
   *
   * 配置里没有独立的 token 字段（市场服务器的 token 统一放在 env），
   * 约定：键名以 TOKEN / SECRET / _KEY / APIKEY 结尾的值作为 Bearer token。
   * 只取第一个命中项，避免把多个凭据拼成一个非法头。
   */
  private authHeaders(): Record<string, string> {
    for (const [key, value] of Object.entries(this.config.env ?? {})) {
      if (value && /(TOKEN|SECRET|_KEY|APIKEY)$/i.test(key)) {
        return { Authorization: `Bearer ${value}` }
      }
    }
    return {}
  }

  // ---------- JSON-RPC 分派 ----------

  private async call(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = 30_000,
  ): Promise<unknown> {
    if (this.config.transport === 'stdio') {
      return this.callStdio(method, params, timeoutMs)
    }
    return this.callHttp(method, params, timeoutMs)
  }

  private callStdio(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<unknown> {
    if (!this.process?.stdin?.writable) {
      return Promise.reject(new Error('MCP 进程未运行'))
    }

    const id = this.nextId++
    const payload = `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`MCP 调用超时（${timeoutMs / 1000}s）：${method}`))
      }, timeoutMs)

      this.pending.set(id, { resolve, reject, timer })
      this.process!.stdin!.write(payload)
    })
  }

  private async callHttp(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<unknown> {
    if (!this.endpoint) throw new Error('MCP 连接尚未建立')

    const id = this.nextId++
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...this.authHeaders(),
    }
    if (this.sessionId) headers['Mcp-Session-Id'] = this.sessionId

    const body = JSON.stringify({ jsonrpc: '2.0', id, method, params })
    const response = await httpRequest('POST', this.endpoint, headers, body, timeoutMs)

    // Streamable HTTP 用响应头下发会话 id，后续请求必须带上
    const sessionId = response.headers['mcp-session-id']
    if (typeof sessionId === 'string') this.sessionId = sessionId

    if (response.status >= 400) {
      throw new Error(`HTTP ${response.status}: ${response.text.slice(0, ERROR_TEXT_MAX)}`)
    }

    const message = parseRpcBody(response.text, String(response.headers['content-type'] ?? ''))
    if (message.error) {
      throw new Error(`MCP error ${message.error.code}: ${message.error.message}`)
    }
    return message.result
  }

  private async notify(method: string, params: Record<string, unknown>): Promise<void> {
    if (this.config.transport === 'stdio') {
      this.process?.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
      return
    }
    if (!this.endpoint) return

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...this.authHeaders(),
    }
    if (this.sessionId) headers['Mcp-Session-Id'] = this.sessionId

    try {
      await httpRequest(
        'POST',
        this.endpoint,
        headers,
        JSON.stringify({ jsonrpc: '2.0', method, params }),
        10_000,
      )
    } catch {
      // notification 不要求响应，失败静默（协议允许）
    }
  }

  private settlePending(id: number, message: JsonRpcResponse): void {
    const call = this.pending.get(id)
    if (!call) return

    this.pending.delete(id)
    clearTimeout(call.timer)

    if (message.error) {
      call.reject(new Error(`MCP error ${message.error.code}: ${message.error.message}`))
      return
    }
    call.resolve(message.result)
  }

  private rejectAllPending(error: Error): void {
    for (const [, call] of this.pending) {
      clearTimeout(call.timer)
      call.reject(error)
    }
    this.pending.clear()
  }
}

// ==================== 连接池 ====================

const pool = new Map<number, McpConnection>()

function sweepStale(): void {
  const now = Date.now()
  for (const [id, connection] of pool) {
    if (now - connection.lastUsedAt > POOL_TTL_MS) {
      pool.delete(id)
      void connection.close()
    }
  }
}

/** 丢弃某个服务器的旧连接（配置变更或连接僵死时调用） */
async function dropConnection(serverId: number): Promise<void> {
  const connection = pool.get(serverId)
  pool.delete(serverId)
  await connection?.close().catch(() => undefined)
}

/** 建连并缓存；失败时清理半成品连接 */
async function openConnection(config: McpServerConfig): Promise<McpToolDef[]> {
  const connection = new McpConnection(config)
  try {
    const tools = await connection.connect()
    connection.lastUsedAt = Date.now()
    pool.set(config.id, connection)
    return tools
  } catch (err) {
    await connection.close().catch(() => undefined)
    throw err
  }
}

// ==================== 对外接口 ====================

/** 连接 + initialize + tools/list */
export async function connect(config: McpServerConfig): Promise<McpConnectResult> {
  sweepStale()
  await dropConnection(config.id)

  try {
    return { ok: true, tools: await openConnection(config) }
  } catch (err) {
    return { ok: false, error: errorMessage(err) }
  }
}

/**
 * 列出工具（池中已有连接则复用，否则建连）。
 *
 * 用 tools/list 本身当健康检查：能列出来就说明连接可用，
 * 比另外加 ping 更直接，也避免多一种服务器实现差异。
 */
export async function listTools(config: McpServerConfig): Promise<McpConnectResult> {
  sweepStale()

  const existing = pool.get(config.id)
  if (existing) {
    try {
      const tools = await existing.listTools()
      existing.lastUsedAt = Date.now()
      return { ok: true, tools }
    } catch {
      await dropConnection(config.id)
    }
  }

  try {
    return { ok: true, tools: await openConnection(config) }
  } catch (err) {
    return { ok: false, error: errorMessage(err) }
  }
}

/**
 * 调用工具。
 *
 * 失败后重建连接重试一次：MCP 服务器常因上游 token 过期、进程被回收
 * 而静默断开，此时连接对象还在池里但已不可用。直接重建比让用户
 * 手动重连的体验好得多。
 */
export async function callTool(
  config: McpServerConfig,
  toolName: string,
  args: Record<string, unknown>,
): Promise<McpCallResult> {
  sweepStale()

  try {
    return { ok: true, result: await invoke(config, toolName, args) }
  } catch (firstError) {
    await dropConnection(config.id)
    try {
      return { ok: true, result: await invoke(config, toolName, args) }
    } catch {
      return { ok: false, error: errorMessage(firstError) }
    }
  }
}

/** 关闭连接（配置更新 / 删除时调用） */
export async function close(serverId: number): Promise<void> {
  await dropConnection(serverId)
}

/** 关闭全部连接（应用退出时调用） */
export async function closeAll(): Promise<void> {
  const connections = [...pool.values()]
  pool.clear()
  await Promise.all(connections.map((connection) => connection.close().catch(() => undefined)))
}

// ==================== 工具函数 ====================

async function invoke(
  config: McpServerConfig,
  toolName: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  let connection = pool.get(config.id)
  if (!connection) {
    await openConnection(config)
    connection = pool.get(config.id)
  }
  if (!connection) throw new Error('连接失败')

  const result = await connection.callTool(toolName, args)
  connection.lastUsedAt = Date.now()
  return result
}

function parseArgs(raw: string | null): string[] | null {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return null
    return parsed.map(String)
  } catch {
    return null
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** 从 MCP 工具结果里拼出文本（用于错误详情） */
function extractText(result: unknown): string {
  const content = (result as { content?: unknown }).content
  if (!Array.isArray(content)) return ''

  return content
    .map((part) =>
      part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string'
        ? (part as { text: string }).text
        : '',
    )
    .filter(Boolean)
    .join('\n')
    .slice(0, ERROR_TEXT_MAX)
}

/** 解析单个 SSE 事件块 */
function parseSseBlock(block: string): { event: string; data: string } {
  let event = ''
  const dataLines: string[] = []

  for (const line of block.split('\n')) {
    if (line.startsWith('event:')) {
      event = line.slice(6).trim()
    } else if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).trim())
    }
  }

  return { event, data: dataLines.join('\n') }
}

/** 相对 endpoint 转绝对地址 */
function absolutize(endpoint: string, base: string): string {
  if (endpoint.startsWith('http')) return endpoint
  return new URL(endpoint, base).toString()
}

/**
 * 解析 JSON-RPC 响应体。
 *
 * Streamable HTTP 允许三种响应形态：application/json、text/plain 里的 JSON、
 * 以及 text/event-stream（取最后一个带 jsonrpc 的 data 行）。
 */
function parseRpcBody(text: string, contentType: string): JsonRpcResponse {
  if (contentType.includes('text/event-stream')) {
    const dataLines = text
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.startsWith('data:'))

    for (let i = dataLines.length - 1; i >= 0; i--) {
      try {
        const parsed = JSON.parse(dataLines[i]!.slice(5).trim()) as JsonRpcResponse
        if (parsed && typeof parsed === 'object' && 'jsonrpc' in parsed) return parsed
      } catch {
        // 不是完整 JSON，继续往前找
      }
    }
    throw new Error('SSE 响应中没有可解析的 JSON-RPC 消息')
  }

  return JSON.parse(text) as JsonRpcResponse
}

interface HttpResponse {
  status: number
  headers: Record<string, string | string[] | undefined>
  text: string
}

/**
 * 发起 HTTP 请求并交出响应流（不做缓冲）。
 *
 * SSE 握手需要在连接保持打开的情况下逐块读事件，因此必须暴露
 * 响应流本身；`httpRequest` 在其之上做「读完再返回」的封装。
 */
function httpStream(
  method: string,
  url: string,
  headers: Record<string, string>,
  signal: AbortSignal | undefined,
  onResponse: (response: IncomingMessage) => void,
): ClientRequest {
  const target = new URL(url)
  const transport = target.protocol === 'https:' ? nodeHttpsRequest : nodeHttpRequest

  return transport(
    {
      hostname: target.hostname,
      port: target.port || (target.protocol === 'https:' ? 443 : 80),
      path: `${target.pathname}${target.search}`,
      method,
      headers,
      ...(signal ? { signal } : {}),
    },
    onResponse,
  )
}

/**
 * HTTP 请求封装（主进程侧，无 CORS 顾虑）。
 *
 * 用 node:http / node:https 而不是全局 fetch：fetch 无法在
 * 「保持 SSE 流打开」的同时拿到响应头做协商判断，而 MCP 的
 * SSE 握手恰恰要求连接持续打开。
 */
function httpRequest(
  method: string,
  url: string,
  headers: Record<string, string>,
  body?: string,
  timeoutMs = 20_000,
): Promise<HttpResponse> {
  return new Promise((resolve, reject) => {
    const request = httpStream(method, url, headers, undefined, (response) => {
      const chunks: Buffer[] = []
      response.on('data', (chunk: Buffer) => chunks.push(chunk))
      response.on('end', () => {
        resolve({
          status: response.statusCode ?? 0,
          headers: response.headers,
          text: Buffer.concat(chunks).toString('utf-8'),
        })
      })
    })

    request.on('error', (err) => reject(new Error(`HTTP ${method} ${url} 失败: ${err.message}`)))
    request.setTimeout(timeoutMs, () => {
      request.destroy(new Error(`HTTP ${method} 超时（${timeoutMs / 1000}s）`))
    })

    if (body) {
      request.setHeader('Content-Length', Buffer.byteLength(body).toString())
      request.write(body)
    }
    request.end()
  })
}
