/**
 * HTTP 模型客户端。
 *
 * 把 agent-core 的 ModelClient 接口映射到后端 `/api/client/chat/stream`。
 * 复用 @zhiyao/protocol 的 SSE 解析器，把后端事件转为统一的 StreamEvent。
 */

import type { ModelClient } from '@zhiyao/agent-core'
import {
  parseSseStream,
  type ChatMessage,
  type StreamEvent,
  type TokenUsage,
  type ToolDefinition,
} from '@zhiyao/protocol'

export interface HttpModelClientOptions {
  /** 后端地址，如 http://localhost:8000 */
  baseUrl: string
  /** 模型 id */
  modelId: number
  /** 获取 JWT 的函数（每次请求时调用，支持刷新） */
  getToken: () => string | null
  /**
   * 当前会话 id。
   *
   * 不传时后端每次都会新建会话——那样同一个窗口里连续几轮对话
   * 会在服务端变成多个孤立会话，历史面板里看到一堆碎会话。
   * 因此这里必须把已建立的会话 id 带回去，实现真正的续聊。
   */
  getConversationId?: () => number | null
  /** 后端在 start 事件里返回会话 id，回调给上层保存 */
  onConversationId?: (conversationId: number) => void
  /**
   * 是否开启思考过程。
   *
   * 默认开启：这是用户可感知的功能（界面上有「思考过程」折叠块），
   * 由后端按模型能力决定是否真的转发——不支持的模型会忽略该字段，
   * 不会报错也不会多花钱，所以这里不做前端判断。
   */
  enableThinking?: boolean
  /**
   * 思考强度取值（从模型配置的可选值里选一个）。
   *
   * 具体写进上游请求体的哪个字段由后端按模型配置决定
   * （thinking_param），前端只负责传「选了哪个值」。
   * 不传表示不发送该参数。
   */
  thinkingValue?: string | null
  /**
   * 是否把本轮对话保存到服务端会话历史，默认 true。
   *
   * 子代理必须传 false：子代理的中间过程（十几次工具调用）如果落进
   * 主会话历史，用户点开历史会话会看到一堆自己没参与的对话，
   * 而且下次续聊时这些内容会作为上下文再发给模型，白白烧 token。
   * 关掉后子代理只走「无状态推理」，结论由主代理整合。
   */
  saveConversation?: boolean
  /**
   * 是否携带 conversation_id，默认 true。
   *
   * 子代理传 false：即使 save=false，带上 conversation_id 也可能让后端
   * 把它当成某会话的延续（不同实现处理不同）。子代理是独立上下文，
   * 语义上不应该挂靠任何会话。
   */
  attachConversation?: boolean
}

export class HttpModelClient implements ModelClient {
  constructor(private readonly options: HttpModelClientOptions) {}

  async *streamChat(params: {
    messages: ChatMessage[]
    tools: ToolDefinition[]
    signal: AbortSignal
  }): AsyncGenerator<StreamEvent> {
    const token = this.options.getToken()
    if (!token) {
      yield { type: 'error', error: '未登录，请先登录后再对话' }
      return
    }

    const url = `${this.options.baseUrl.replace(/\/+$/, '')}/api/client/chat/stream`
    const attachConversation = this.options.attachConversation ?? true
    const conversationId = attachConversation ? (this.options.getConversationId?.() ?? null) : null

    let response: Response
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          Accept: 'text/event-stream',
        },
        body: JSON.stringify({
          model_id: this.options.modelId,
          messages: params.messages,
          tools: params.tools.length > 0 ? params.tools : null,
          save: this.options.saveConversation ?? true,
          // 思考开关：后端只在模型支持时透传给上游（见 adapters.py）
          enable_thinking: this.options.enableThinking ?? true,
          // 思考强度：后端按模型配置的 thinking_param 决定写到请求体哪个字段
          ...(this.options.thinkingValue ? { thinking_value: this.options.thinkingValue } : {}),
          ...(conversationId ? { conversation_id: conversationId } : {}),
        }),
        signal: params.signal,
      })
    } catch (err) {
      if (params.signal.aborted) return
      yield { type: 'error', error: `请求失败: ${(err as Error).message}` }
      return
    }

    if (!response.ok || !response.body) {
      // 尝试读取错误体（后端统一响应格式）
      const text = await response.text().catch(() => '')
      let message = `服务端返回 ${response.status}`
      try {
        const json = JSON.parse(text) as { message?: string; data?: { error_code?: string } }
        if (json.message) message = json.message
        yield { type: 'error', error: message, ...(json.data?.error_code ? { error_code: json.data.error_code } : {}) }
      } catch {
        yield { type: 'error', error: message }
      }
      return
    }

    for await (const event of parseSseStream(response.body)) {
      // start 事件带回会话 id：首次对话时由后端新建，后续轮次沿用
      if (event.type === 'start' && typeof event.conversation_id === 'number') {
        this.options.onConversationId?.(event.conversation_id)
      }
      const normalized = normalizeEvent(event)
      if (normalized) yield normalized
    }
  }
}

/** 把 protocol 的 StreamEvent 规整为 agent-core 期望的形态 */
function normalizeEvent(event: StreamEvent): StreamEvent | null {
  switch (event.type) {
    case 'text':
      return event.delta ? { type: 'text', delta: event.delta } : null
    case 'thinking':
      return event.delta ? { type: 'thinking', delta: event.delta } : null
    case 'tool_call':
      return event.tool_call ? event : null
    case 'usage': {
      const usage: TokenUsage = {
        input: event.usage?.input ?? 0,
        output: event.usage?.output ?? 0,
        cached: event.usage?.cached ?? 0,
      }
      return { type: 'usage', usage }
    }
    case 'done':
      return { type: 'done', finish_reason: event.finish_reason ?? 'stop' }
    case 'error':
      return event
    default:
      return null
  }
}

/** 非流式补全（供内联补全等场景使用）。 */
export async function fetchCompletion(
  options: HttpModelClientOptions,
  messages: ChatMessage[],
): Promise<string> {
  const token = options.getToken()
  if (!token) throw new Error('未登录')

  const url = `${options.baseUrl.replace(/\/+$/, '')}/api/client/chat/completion`
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ model_id: options.modelId, messages }),
  })

  if (!response.ok) {
    throw new Error(`补全失败: ${response.status}`)
  }

  const json = (await response.json()) as { data?: { content?: string } }
  return json.data?.content ?? ''
}
