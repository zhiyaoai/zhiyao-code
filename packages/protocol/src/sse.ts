/**
 * SSE 流解析器。
 *
 * 设计要点：
 * 1. 与运行时无关：接受 ReadableStream<Uint8Array>，浏览器与 Node 18+ 通用。
 * 2. 增量解析：按 \n\n 切分事件，跨 chunk 的半截数据留到下次。
 * 3. 容错：非 JSON 数据（心跳、注释行）跳过而不中断流。
 * 4. 可取消：通过 AbortSignal 支持中止。
 *
 * 对应 docs/05-API规范.md §3.1 的事件序列。
 */

import type { StreamEvent } from './chat.js'

/** 单条 SSE 事件的原始结构 */
interface RawSseEvent {
  event?: string
  data: string
}

/**
 * 将字节流解析为 SSE 事件序列。
 *
 * @example
 * ```ts
 * const res = await fetch('/api/client/chat/stream', { ... })
 * for await (const evt of parseSseStream(res.body!)) {
 *   if (evt.type === 'text') process.stdout.write(evt.delta ?? '')
 * }
 * ```
 */
export async function* parseSseStream(
  stream: ReadableStream<Uint8Array>,
): AsyncGenerator<StreamEvent> {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let buffer = ''

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break

      buffer += decoder.decode(value, { stream: true })

      // SSE 事件以空行分隔；保留最后一个不完整片段
      const chunks = splitEvents(buffer)
      buffer = chunks.pop() ?? ''

      for (const chunk of chunks) {
        const raw = parseRawEvent(chunk)
        if (!raw) continue

        const event = toStreamEvent(raw)
        if (event) yield event
      }
    }

    // 处理流结束时残留的完整事件（无结尾空行的情况）
    const tail = parseRawEvent(buffer)
    if (tail) {
      const event = toStreamEvent(tail)
      if (event) yield event
    }
  } finally {
    reader.releaseLock()
  }
}

/**
 * 按空行切分事件，兼容三种行结束符。
 *
 * SSE 规范允许 \r\n、\r、\n。若中间隔了反代（部分网关会把 \n 改写为
 * \r\n），只按 `\n\n` 切分会导致一个事件都切不出来——表现为流式输出
 * 一直转圈没有任何内容。这里先把 \r\n 与 \r 统一成 \n 再切。
 */
function splitEvents(buffer: string): string[] {
  return buffer.replace(/\r\n?/g, '\n').split('\n\n')
}

/** 解析单条 SSE 文本块为 { event, data } */
function parseRawEvent(chunk: string): RawSseEvent | null {
  const lines = chunk.replace(/\r\n?/g, '\n').split('\n')
  let eventName: string | undefined
  const dataLines: string[] = []

  for (const line of lines) {
    // 注释行（心跳）以 : 开头
    if (line.startsWith(':')) continue

    if (line.startsWith('event:')) {
      eventName = line.slice(6).trim()
    } else if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).trimStart())
    }
  }

  // error 事件即使没有 data 也要保留，否则上游断流会完全静默
  if (dataLines.length === 0) {
    return eventName === 'error' ? { event: 'error', data: '' } : null
  }
  return eventName !== undefined
    ? { event: eventName, data: dataLines.join('\n') }
    : { data: dataLines.join('\n') }
}

/** 将原始 SSE 事件转为领域事件；无法解析时返回 null */
function toStreamEvent(raw: RawSseEvent): StreamEvent | null {
  // 兼容旧格式：[DONE] 结束标记
  if (raw.data === '[DONE]') {
    return { type: 'done', finish_reason: 'stop' }
  }

  let payload: Record<string, unknown>
  try {
    payload = JSON.parse(raw.data) as Record<string, unknown>
  } catch {
    /*
     * 非 JSON 数据。
     *
     * 普通事件（心跳、纯文本）跳过是正确的；但 `event: error` 必须保留——
     * 网关/反代拦截时返回的往往是纯文本（如 "502 Bad Gateway"），
     * 直接丢弃会让用户看到「流莫名其妙断了」而没有任何错误提示。
     */
    if (raw.event === 'error') {
      const text = raw.data.trim()
      return { type: 'error', error: text || '服务端返回了未说明原因的错误' }
    }
    return null
  }

  // 优先使用 event: 字段，其次 payload.type
  const type = (raw.event ?? payload.type) as StreamEvent['type'] | undefined
  if (!type) return null

  switch (type) {
    case 'start': {
      const conversationId = asNumber(payload.conversation_id)
      const messageId = asNumber(payload.message_id)
      return {
        type,
        ...(conversationId !== undefined ? { conversation_id: conversationId } : {}),
        ...(messageId !== undefined ? { message_id: messageId } : {}),
      }
    }
    case 'text':
    case 'thinking': {
      const delta = asString(payload.delta)
      return delta !== undefined ? { type, delta } : { type }
    }
    case 'tool_call': {
      const toolCall = payload.tool_call as StreamEvent['tool_call']
      return toolCall ? { type, tool_call: toolCall } : null
    }
    case 'usage': {
      const usage = payload.usage as StreamEvent['usage']
      return usage ? { type, usage } : null
    }
    case 'error': {
      const error = asString(payload.error) ?? asString(payload.message)
      const errorCode = asString(payload.error_code)
      return {
        type,
        ...(error !== undefined ? { error } : {}),
        ...(errorCode !== undefined ? { error_code: errorCode } : {}),
      }
    }
    case 'done': {
      const finishReason = payload.finish_reason as StreamEvent['finish_reason']
      return finishReason !== undefined ? { type, finish_reason: finishReason } : { type }
    }
    case 'keepalive':
      return { type }
    default:
      return null
  }
}

function asString(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined
}

function asNumber(v: unknown): number | undefined {
  return typeof v === 'number' ? v : undefined
}
