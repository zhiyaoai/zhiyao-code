/**
 * HTTP 模型客户端测试。
 *
 * 用 mock fetch 验证：鉴权、SSE 解析、错误处理、事件规整。
 */

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { StreamEvent } from '@zywork/protocol'

import { HttpModelClient } from '../httpModelClient'

/** 构造 SSE 响应体 */
function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk))
      }
      controller.close()
    },
  })
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  })
}

/** 收集客户端产出的事件 */
async function collect(client: HttpModelClient): Promise<StreamEvent[]> {
  const events: StreamEvent[] = []
  const iterator = client.streamChat({
    messages: [{ role: 'user', content: 'hi' }],
    tools: [],
    signal: new AbortController().signal,
  })
  for await (const event of iterator) {
    events.push(event)
  }
  return events
}

describe('HttpModelClient', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('未登录时返回错误事件', async () => {
    const client = new HttpModelClient({
      baseUrl: 'http://localhost:8000',
      modelId: 1,
      getToken: () => null,
    })

    const events = await collect(client)

    expect(events).toHaveLength(1)
    expect(events[0]?.type).toBe('error')
    expect(events[0]?.error).toContain('未登录')
  })

  it('解析文本流', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      sseResponse([
        'event: start\ndata: {"conversation_id":1}\n\n',
        'event: text\ndata: {"delta":"你好"}\n\n',
        'event: text\ndata: {"delta":"，世界"}\n\n',
        'event: done\ndata: {"finish_reason":"stop"}\n\n',
      ]),
    )

    const client = new HttpModelClient({
      baseUrl: 'http://localhost:8000',
      modelId: 1,
      getToken: () => 'token-123',
    })

    const events = await collect(client)
    const texts = events.filter((e) => e.type === 'text').map((e) => e.delta)

    expect(texts).toEqual(['你好', '，世界'])
    expect(events.some((e) => e.type === 'done')).toBe(true)
  })

  it('携带正确的鉴权头与请求体', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(sseResponse(['event: done\ndata: {}\n\n']))

    const client = new HttpModelClient({
      baseUrl: 'http://localhost:8000',
      modelId: 42,
      getToken: () => 'my-token',
    })

    await collect(client)

    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('http://localhost:8000/api/client/chat/stream')
    expect((init.headers as Record<string, string>)['Authorization']).toBe('Bearer my-token')

    const body = JSON.parse(init.body as string)
    expect(body.model_id).toBe(42)
    expect(body.save).toBe(true)
  })

  it('解析 tool_call 事件', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      sseResponse([
        'event: tool_call\ndata: {"tool_call":{"id":"c1","type":"function","function":{"name":"read_file","arguments":"{}"}}}\n\n',
        'event: done\ndata: {"finish_reason":"tool_calls"}\n\n',
      ]),
    )

    const client = new HttpModelClient({
      baseUrl: 'http://localhost:8000',
      modelId: 1,
      getToken: () => 't',
    })

    const events = await collect(client)
    const toolCall = events.find((e) => e.type === 'tool_call')

    expect(toolCall?.tool_call?.function.name).toBe('read_file')
  })

  it('解析 usage 事件并规整字段', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      sseResponse([
        'event: usage\ndata: {"usage":{"input":100,"output":50,"cached":30}}\n\n',
        'event: done\ndata: {}\n\n',
      ]),
    )

    const client = new HttpModelClient({
      baseUrl: 'http://localhost:8000',
      modelId: 1,
      getToken: () => 't',
    })

    const events = await collect(client)
    const usage = events.find((e) => e.type === 'usage')

    expect(usage?.usage).toEqual({ input: 100, output: 50, cached: 30 })
  })

  it('HTTP 错误时读取后端错误信息', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          code: 402,
          message: '额度不足',
          data: { error_code: 'QUOTA_EXCEEDED' },
        }),
        { status: 402, headers: { 'Content-Type': 'application/json' } },
      ),
    )

    const client = new HttpModelClient({
      baseUrl: 'http://localhost:8000',
      modelId: 1,
      getToken: () => 't',
    })

    const events = await collect(client)

    expect(events[0]?.type).toBe('error')
    expect(events[0]?.error).toContain('额度不足')
    expect(events[0]?.error_code).toBe('QUOTA_EXCEEDED')
  })

  it('网络异常时返回错误事件而非抛出', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('ECONNREFUSED'))

    const client = new HttpModelClient({
      baseUrl: 'http://localhost:8000',
      modelId: 1,
      getToken: () => 't',
    })

    const events = await collect(client)

    expect(events[0]?.type).toBe('error')
    expect(events[0]?.error).toContain('请求失败')
  })

  it('忽略心跳与未知事件', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      sseResponse([
        ': keepalive\n\n',
        'event: text\ndata: {"delta":"a"}\n\n',
        'event: unknown\ndata: {"foo":1}\n\n',
        'event: done\ndata: {}\n\n',
      ]),
    )

    const client = new HttpModelClient({
      baseUrl: 'http://localhost:8000',
      modelId: 1,
      getToken: () => 't',
    })

    const events = await collect(client)
    expect(events.filter((e) => e.type === 'text')).toHaveLength(1)
  })
})
