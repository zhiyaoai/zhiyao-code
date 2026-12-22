import { describe, expect, it } from 'vitest'

import { parseSseStream } from '../sse.js'
import type { StreamEvent } from '../chat.js'

/** 把字符串数组按顺序构造为字节流，模拟网络分片 */
function makeStream(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  let index = 0
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index >= chunks.length) {
        controller.close()
        return
      }
      controller.enqueue(encoder.encode(chunks[index]!))
      index++
    },
  })
}

async function collect(stream: ReadableStream<Uint8Array>): Promise<StreamEvent[]> {
  const events: StreamEvent[] = []
  for await (const evt of parseSseStream(stream)) {
    events.push(evt)
  }
  return events
}

describe('parseSseStream', () => {
  it('解析标准 SSE 事件序列', async () => {
    const raw =
      'event: start\ndata: {"conversation_id":1,"message_id":2}\n\n' +
      'event: text\ndata: {"delta":"你好"}\n\n' +
      'event: done\ndata: {"finish_reason":"stop"}\n\n'

    const events = await collect(makeStream([raw]))

    expect(events).toHaveLength(3)
    expect(events[0]).toEqual({ type: 'start', conversation_id: 1, message_id: 2 })
    expect(events[1]).toEqual({ type: 'text', delta: '你好' })
    expect(events[2]).toEqual({ type: 'done', finish_reason: 'stop' })
  })

  it('正确处理跨 chunk 切断的事件', async () => {
    // 事件被切成三段，中间断开在 JSON 内部
    const chunks = ['event: text\ndata: {"del', 'ta":"半截"}\n', '\nevent: done\ndata: {}\n\n']

    const events = await collect(makeStream(chunks))

    expect(events).toHaveLength(2)
    expect(events[0]).toEqual({ type: 'text', delta: '半截' })
    expect(events[1]?.type).toBe('done')
  })

  it('忽略注释行（心跳）', async () => {
    const raw =
      ': keepalive\n\n' +
      'event: text\ndata: {"delta":"a"}\n\n' +
      ': keepalive\n\n'

    const events = await collect(makeStream([raw]))

    expect(events).toHaveLength(1)
    expect(events[0]).toEqual({ type: 'text', delta: 'a' })
  })

  it('忽略非 JSON 的 data 而不中断流', async () => {
    const raw =
      'event: text\ndata: 这不是JSON\n\n' + 'event: text\ndata: {"delta":"b"}\n\n'

    const events = await collect(makeStream([raw]))

    expect(events).toHaveLength(1)
    expect(events[0]).toEqual({ type: 'text', delta: 'b' })
  })

  it('兼容旧格式 [DONE] 结束标记', async () => {
    const events = await collect(makeStream(['data: [DONE]\n\n']))

    expect(events).toHaveLength(1)
    expect(events[0]).toEqual({ type: 'done', finish_reason: 'stop' })
  })

  it('解析 tool_call 事件', async () => {
    const payload = {
      tool_call: {
        id: 'call_1',
        type: 'function',
        function: { name: 'read_file', arguments: '{"path":"a.ts"}' },
      },
    }
    const raw = `event: tool_call\ndata: ${JSON.stringify(payload)}\n\n`

    const events = await collect(makeStream([raw]))

    expect(events).toHaveLength(1)
    expect(events[0]?.tool_call?.function.name).toBe('read_file')
  })

  it('解析 error 事件并保留错误码', async () => {
    const raw = 'event: error\ndata: {"error":"额度不足","error_code":"QUOTA_EXCEEDED"}\n\n'

    const events = await collect(makeStream([raw]))

    expect(events).toHaveLength(1)
    expect(events[0]?.error).toBe('额度不足')
    expect(events[0]?.error_code).toBe('QUOTA_EXCEEDED')
  })

  it('处理无结尾空行的残留事件', async () => {
    const events = await collect(makeStream(['event: text\ndata: {"delta":"尾"}\n']))

    expect(events).toHaveLength(1)
    expect(events[0]).toEqual({ type: 'text', delta: '尾' })
  })

  it('兼容 CRLF 行结束符（反代常见改写）', async () => {
    const raw =
      'event: start\r\ndata: {"conversation_id":1,"message_id":2}\r\n\r\n' +
      'event: text\r\ndata: {"delta":"hi"}\r\n\r\n' +
      'event: done\r\ndata: {}\r\n\r\n'

    const events = await collect(makeStream([raw]))

    expect(events).toHaveLength(3)
    expect(events[0]).toEqual({ type: 'start', conversation_id: 1, message_id: 2 })
    expect(events[1]).toEqual({ type: 'text', delta: 'hi' })
    expect(events[2]?.type).toBe('done')
  })

  it('兼容裸 CR 行结束符', async () => {
    const raw = 'event: text\rdata: {"delta":"cr"}\r\r'

    const events = await collect(makeStream([raw]))

    expect(events).toHaveLength(1)
    expect(events[0]).toEqual({ type: 'text', delta: 'cr' })
  })

  it('CRLF 事件被切断在 \\r 与 \\n 之间也能正确拼接', async () => {
    // 分片边界正好落在 \r\n 中间，这是最容易出错的位置
    const chunks = ['event: text\r\ndata: {"delta":"a"}\r', '\n\r\nevent: done\r\ndata: {}\r\n\r\n']

    const events = await collect(makeStream(chunks))

    expect(events).toHaveLength(2)
    expect(events[0]).toEqual({ type: 'text', delta: 'a' })
    expect(events[1]?.type).toBe('done')
  })

  it('error 事件的 data 不是 JSON 时仍然上报，而不是静默丢弃', async () => {
    const raw = 'event: error\ndata: 502 Bad Gateway\n\n'

    const events = await collect(makeStream([raw]))

    expect(events).toHaveLength(1)
    expect(events[0]?.type).toBe('error')
    expect(events[0]?.error).toContain('502 Bad Gateway')
  })

  it('error 事件没有 data 时也上报，避免断流完全静默', async () => {
    const events = await collect(makeStream(['event: error\n\n']))

    expect(events).toHaveLength(1)
    expect(events[0]?.type).toBe('error')
    expect(events[0]?.error).toBeTruthy()
  })

  it('普通事件的非 JSON data 仍然跳过（心跳不受影响）', async () => {
    const raw = 'event: keepalive\ndata: ping\n\n' + 'event: text\ndata: {"delta":"ok"}\n\n'

    const events = await collect(makeStream([raw]))

    expect(events).toHaveLength(1)
    expect(events[0]).toEqual({ type: 'text', delta: 'ok' })
  })

  it('空流返回空数组', async () => {
    const events = await collect(makeStream([]))
    expect(events).toEqual([])
  })
})
