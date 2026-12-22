/**
 * 自定义模型直连客户端（BYOK）。
 *
 * 与 `HttpModelClient` 的区别：完全不经过后端，直接请求用户配置的上游
 * `/chat/completions`。因此：
 * - **不扣积分**：后端计费链路根本不在调用路径上
 * - **Key 不出本机**：只在渲染进程内用于构造请求头
 *
 * 兼容性：只实现 OpenAI 兼容协议（`/v1/chat/completions`）。
 * 绝大多数国内外厂商（DeepSeek、Moonshot、通义、OpenAI 兼容网关）
 * 都支持这套协议，是自定义模型场景下性价比最高的选择。
 */

import type { ModelClient } from '@zywork/agent-core'
import type {
  ChatMessage,
  StreamEvent,
  TokenUsage,
  ToolDefinition,
} from '@zywork/protocol'

import { coerceValue, setBodyParam } from '@/lib/paramPath'

export interface DirectModelClientOptions {
  /** 上游地址，如 https://api.deepseek.com/v1 */
  baseUrl: string
  /** 上游模型名 */
  model: string
  /** 明文 API Key（调用前由 store 解密取得） */
  apiKey: string
  /** 单次最大输出 */
  maxTokens: number
  /**
   * 采样温度（0~2）。
   *
   * 不传表示「用上游默认值」——不能默认填 0.7，那会覆盖用户对
   * 推理类模型的官方推荐设置（部分模型只接受 1）。
   */
  temperature?: number
  /**
   * 思考强度：参数路径 + 取值（BYOK 直连时由桌面端自己写入请求体）。
   *
   * 平台模型由后端按模型配置写入，这里只服务直连场景。
   * 路径非法（含 __proto__ 等）时静默跳过——不能因为一个可选参数
   * 把整轮对话打断，用户仍能正常使用。
   */
  thinking?: { param: string; value: string }
}

interface OpenAiDelta {
  choices?: Array<{
    delta?: {
      content?: string | null
      reasoning_content?: string | null
      tool_calls?: Array<{
        index: number
        id?: string
        function?: { name?: string; arguments?: string }
      }>
    }
    finish_reason?: string | null
  }>
  usage?: { prompt_tokens?: number; completion_tokens?: number }
}

export class DirectModelClient implements ModelClient {
  constructor(private readonly options: DirectModelClientOptions) {}

  async *streamChat(params: {
    messages: ChatMessage[]
    tools: ToolDefinition[]
    signal: AbortSignal
  }): AsyncGenerator<StreamEvent> {
    const url = `${this.options.baseUrl.replace(/\/+$/, '')}/chat/completions`

    /*
     * 请求体先构造成对象再序列化：思考强度需要按点号路径写入，
     * 用字面量无法动态加键。写入失败（路径非法）只跳过该参数，
     * 不影响本轮对话。
     */
    const body: Record<string, unknown> = {
      model: this.options.model,
      messages: toOpenAiMessages(params.messages),
      max_tokens: this.options.maxTokens,
      // 未配置时不发该字段，让上游用官方默认值
      ...(this.options.temperature !== undefined
        ? { temperature: this.options.temperature }
        : {}),
      stream: true,
      // 不开这个开关，OpenAI 兼容协议下流式请求默认不返回 usage
      stream_options: { include_usage: true },
      ...(params.tools.length > 0 ? { tools: params.tools, tool_choice: 'auto' } : {}),
    }
    if (this.options.thinking) {
      try {
        setBodyParam(
          body,
          this.options.thinking.param,
          coerceValue(this.options.thinking.value),
        )
      } catch {
        // 路径非法：跳过思考强度，其余参数照常发送
      }
    }

    let response: Response
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.options.apiKey}`,
          Accept: 'text/event-stream',
        },
        body: JSON.stringify(body),
        signal: params.signal,
      })
    } catch (err) {
      if (params.signal.aborted) return
      yield { type: 'error', error: `连接上游失败：${(err as Error).message}` }
      return
    }

    if (!response.ok || !response.body) {
      const text = await response.text().catch(() => '')
      yield {
        type: 'error',
        error: `上游返回 ${response.status}${text ? `：${text.slice(0, 200)}` : ''}`,
      }
      return
    }

    yield* this.parseStream(response.body, params.signal)
  }

  /** 解析 OpenAI 兼容 SSE 流 */
  private async *parseStream(
    body: ReadableStream<Uint8Array>,
    signal: AbortSignal,
  ): AsyncGenerator<StreamEvent> {
    const reader = body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let usage: TokenUsage | null = null

    // 工具调用的分片聚合：index -> 累积内容
    const toolCalls = new Map<number, { id: string; name: string; args: string }>()

    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break

        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split('\n')
        // 最后一段可能不完整，留到下次
        buffer = lines.pop() ?? ''

        for (const raw of lines) {
          const line = raw.trim()
          if (!line.startsWith('data:')) continue
          const payload = line.slice(5).trim()
          if (!payload || payload === '[DONE]') continue

          let chunk: OpenAiDelta
          try {
            chunk = JSON.parse(payload) as OpenAiDelta
          } catch {
            continue
          }

          if (chunk.usage) {
            usage = {
              input: chunk.usage.prompt_tokens ?? 0,
              output: chunk.usage.completion_tokens ?? 0,
              cached: 0,
            }
          }

          const delta = chunk.choices?.[0]?.delta
          if (!delta) continue

          // 推理过程（DeepSeek-R1 等模型的 reasoning_content）
          if (delta.reasoning_content) {
            yield { type: 'thinking', delta: delta.reasoning_content }
          }
          if (delta.content) {
            yield { type: 'text', delta: delta.content }
          }

          for (const tc of delta.tool_calls ?? []) {
            const acc = toolCalls.get(tc.index) ?? { id: '', name: '', args: '' }
            if (tc.id) acc.id = tc.id
            if (tc.function?.name) acc.name = tc.function.name
            if (tc.function?.arguments) acc.args += tc.function.arguments
            toolCalls.set(tc.index, acc)
          }
        }
      }

      if (signal.aborted) {
        yield { type: 'done', finish_reason: 'aborted' }
        return
      }

      // 工具调用一次性发出（上游是分片给的，聚合后才完整）
      for (const [, call] of toolCalls) {
        yield {
          type: 'tool_call',
          tool_call: {
            id: call.id,
            type: 'function',
            function: { name: call.name, arguments: call.args || '{}' },
          },
        }
      }

      if (usage) yield { type: 'usage', usage }
      yield {
        type: 'done',
        finish_reason: toolCalls.size > 0 ? 'tool_calls' : 'stop',
      }
    } finally {
      reader.releaseLock()
    }
  }
}

/** 把内部消息格式转成 OpenAI 兼容格式 */
function toOpenAiMessages(messages: ChatMessage[]): Array<Record<string, unknown>> {
  return messages.map((m) => ({
    role: m.role,
    content: m.content,
    ...(m.tool_calls ? { tool_calls: m.tool_calls } : {}),
    ...(m.tool_call_id ? { tool_call_id: m.tool_call_id } : {}),
  }))
}
