/**
 * CLI 模型客户端。
 *
 * 把 agent-core 的 ModelClient 映射到后端 /api/client/chat/stream，
 * 复用 @zhiyao/protocol 的 SSE 解析器。
 */

import type { ModelClient } from '@zhiyao/agent-core'
import {
  parseSseStream,
  type ChatMessage,
  type StreamEvent,
  type ToolDefinition,
} from '@zhiyao/protocol'

export interface CliModelClientOptions {
  baseUrl: string
  modelId: number
  getToken: () => string | null
}

export class CliModelClient implements ModelClient {
  constructor(private readonly options: CliModelClientOptions) {}

  async *streamChat(params: {
    messages: ChatMessage[]
    tools: ToolDefinition[]
    signal: AbortSignal
  }): AsyncGenerator<StreamEvent> {
    const token = this.options.getToken()
    if (!token) {
      yield { type: 'error', error: '未登录，请先执行 zhiyaoc login' }
      return
    }

    const url = `${this.options.baseUrl.replace(/\/+$/, '')}/api/client/chat/stream`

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
          save: true,
        }),
        signal: params.signal,
      })
    } catch (err) {
      if (params.signal.aborted) return
      yield { type: 'error', error: `请求失败: ${(err as Error).message}` }
      return
    }

    if (!response.ok) {
      const text = await response.text()
      let message = `服务端返回 ${response.status}`
      try {
        const json = JSON.parse(text) as { message?: string }
        if (json.message) message = json.message
      } catch {
        // 非 JSON 响应
      }
      yield { type: 'error', error: message }
      return
    }

    if (!response.body) {
      yield { type: 'error', error: '响应无数据流' }
      return
    }

    for await (const event of parseSseStream(response.body)) {
      yield event
    }
  }
}
