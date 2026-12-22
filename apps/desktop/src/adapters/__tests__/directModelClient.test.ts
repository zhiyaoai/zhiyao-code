/**
 * 自定义模型直连客户端测试。
 *
 * 核心验证点：
 * 1. 请求打到用户配置的 baseUrl，且带 Bearer Key
 * 2. 不经过后端（无 /api/client 前缀）
 * 3. OpenAI 兼容 SSE 的文本/推理/工具调用/用量解析正确
 */

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { StreamEvent } from '@zywork/protocol'

import { DirectModelClient } from '../directModelClient'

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

async function collect(client: DirectModelClient): Promise<StreamEvent[]> {
  const events: StreamEvent[] = []
  for await (const event of client.streamChat({
    messages: [{ role: 'user', content: 'hi' }],
    tools: [],
    signal: new AbortController().signal,
  })) {
    events.push(event)
  }
  return events
}

function makeClient(overrides: Partial<ConstructorParameters<typeof DirectModelClient>[0]> = {}): DirectModelClient {
  return new DirectModelClient({
    baseUrl: 'https://api.example.com/v1/',
    model: 'my-model',
    apiKey: 'sk-secret',
    maxTokens: 1024,
    ...overrides,
  })
}

describe('DirectModelClient', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('直连上游地址并带 Bearer Key，不经过后端', async () => {
    const fetchMock = vi.fn().mockResolvedValue(sseResponse(['data: {"choices":[{"delta":{"content":"你好"}}]}\n', 'data: [DONE]\n']))
    vi.stubGlobal('fetch', fetchMock)

    await collect(makeClient())

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    // 尾部斜杠被规范化，且路径是上游的 /chat/completions
    expect(url).toBe('https://api.example.com/v1/chat/completions')
    expect(url).not.toContain('/api/client')
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer sk-secret')
    expect(JSON.parse(init.body as string).model).toBe('my-model')
  })

  it('解析文本与推理增量', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        sseResponse([
          'data: {"choices":[{"delta":{"reasoning_content":"思考中"}}]}\n',
          'data: {"choices":[{"delta":{"content":"回答"}}]}\n',
          'data: [DONE]\n',
        ]),
      ),
    )

    const events = await collect(makeClient())

    expect(events.some((e) => e.type === 'thinking' && e.delta === '思考中')).toBe(true)
    expect(events.some((e) => e.type === 'text' && e.delta === '回答')).toBe(true)
    expect(events.at(-1)?.type).toBe('done')
  })

  it('聚合分片工具调用', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        sseResponse([
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"read_file","arguments":"{\\"pa"}}]}}]}\n',
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"th\\":\\"a.ts\\"}"}}]}}]}\n',
          'data: [DONE]\n',
        ]),
      ),
    )

    const events = await collect(makeClient())
    const toolCall = events.find((e) => e.type === 'tool_call')

    expect(toolCall?.tool_call?.function.name).toBe('read_file')
    expect(JSON.parse(toolCall!.tool_call!.function.arguments)).toEqual({ path: 'a.ts' })
    expect(events.at(-1)?.finish_reason).toBe('tool_calls')
  })

  it('上报用量', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        sseResponse([
          'data: {"choices":[{"delta":{"content":"x"}}],"usage":{"prompt_tokens":10,"completion_tokens":5}}\n',
          'data: [DONE]\n',
        ]),
      ),
    )

    const events = await collect(makeClient())
    const usage = events.find((e) => e.type === 'usage')

    expect(usage?.usage).toEqual({ input: 10, output: 5, cached: 0 })
  })

  it('配置了温度时随请求发出', async () => {
    const fetchMock = vi.fn().mockResolvedValue(sseResponse(['data: [DONE]\n']))
    vi.stubGlobal('fetch', fetchMock)

    await collect(makeClient({ temperature: 0.2 }))

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(JSON.parse(init.body as string).temperature).toBe(0.2)
  })

  it('未配置温度时不发该字段（让上游用官方默认值）', async () => {
    const fetchMock = vi.fn().mockResolvedValue(sseResponse(['data: [DONE]\n']))
    vi.stubGlobal('fetch', fetchMock)

    await collect(makeClient())

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(JSON.parse(init.body as string)).not.toHaveProperty('temperature')
  })

  it('上游错误转为 error 事件', async () => {    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response('unauthorized', { status: 401 })),
    )

    const events = await collect(makeClient())

    expect(events).toHaveLength(1)
    expect(events[0]?.type).toBe('error')
    expect(events[0]?.error).toContain('401')
  })
})
