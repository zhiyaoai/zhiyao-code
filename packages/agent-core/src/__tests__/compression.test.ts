import { describe, expect, it } from 'vitest'

import type { ChatMessage } from '@zhiyao/protocol'

import { compressMessages, groupAtomic } from '../compression.js'

/** 构造一条普通消息 */
function msg(role: ChatMessage['role'], content: string): ChatMessage {
  return { role, content }
}

/** 构造一组 assistant + tool 原子对 */
function atomicPair(name: string): ChatMessage[] {
  return [
    {
      role: 'assistant',
      content: null,
      tool_calls: [
        { id: `call_${name}`, type: 'function', function: { name, arguments: '{}' } },
      ],
    },
    { role: 'tool', content: `result of ${name}`, tool_call_id: `call_${name}` },
  ]
}

/** 用「每条消息固定 token」的估算器，让测试可精确控制预算 */
function fixedEstimate(perMessage: number) {
  return (msgs: readonly ChatMessage[]) => msgs.length * perMessage
}

describe('groupAtomic', () => {
  it('将 assistant.tool_calls 与其后的 tool 消息归为一组', () => {
    const messages = [
      msg('user', 'u1'),
      ...atomicPair('read_file'),
      msg('user', 'u2'),
    ]

    const groups = groupAtomic(messages)

    expect(groups).toHaveLength(3)
    expect(groups[0]).toHaveLength(1)
    expect(groups[1]).toHaveLength(2)
    expect(groups[2]).toHaveLength(1)
  })

  it('支持一个 assistant 带多个 tool 结果', () => {
    const messages: ChatMessage[] = [
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'c1', type: 'function', function: { name: 'a', arguments: '{}' } },
          { id: 'c2', type: 'function', function: { name: 'b', arguments: '{}' } },
        ],
      },
      { role: 'tool', content: 'r1', tool_call_id: 'c1' },
      { role: 'tool', content: 'r2', tool_call_id: 'c2' },
    ]

    const groups = groupAtomic(messages)

    expect(groups).toHaveLength(1)
    expect(groups[0]).toHaveLength(3)
  })

  it('普通 assistant 消息单独成组', () => {
    const groups = groupAtomic([msg('assistant', 'hello'), msg('user', 'hi')])
    expect(groups).toHaveLength(2)
  })
})

describe('compressMessages', () => {
  it('未给 targetTokens 时不压缩（调用方必须明确目标）', () => {
    const messages = [msg('user', 'a'), msg('assistant', 'b')]
    const result = compressMessages(messages)

    expect(result.droppedCount).toBe(0)
    expect(result.messages).toEqual(messages)
  })

  it('已在目标以下时不压缩', () => {
    const messages = [msg('user', 'a'), msg('assistant', 'b')]
    const result = compressMessages(messages, {
      targetTokens: 1000,
      estimateTokens: fixedEstimate(10),
    })

    expect(result.droppedCount).toBe(0)
  })

  it('超目标时压缩中段并插入摘要', () => {
    const messages: ChatMessage[] = [msg('user', '原始任务目标')]
    for (let i = 0; i < 30; i++) {
      messages.push(msg('user', `第 ${i} 轮提问`))
      messages.push(msg('assistant', `第 ${i} 轮回答`))
    }

    const result = compressMessages(messages, {
      keepTail: 10,
      targetTokens: 20,
      estimateTokens: fixedEstimate(10),
    })

    expect(result.droppedCount).toBeGreaterThan(0)
    expect(result.summary).toContain('已省略')

    // 头部保留
    expect(result.messages[0]).toEqual(msg('user', '原始任务目标'))
    // 第二条是摘要
    expect(result.messages[1]?.role).toBe('system')
    expect(result.messages[1]?.content).toContain('[历史对话摘要]')
    // 压缩后条数明显减少
    expect(result.messages.length).toBeLessThan(messages.length)
  })

  it('渐进丢弃：够了就停，不多丢', () => {
    // 61 条消息，每条 10 token；keepTail=10 → 头部 1 + 尾部 10
    const messages: ChatMessage[] = [msg('user', '目标')]
    for (let i = 0; i < 30; i++) {
      messages.push(msg('user', `问${i}`))
      messages.push(msg('assistant', `答${i}`))
    }

    const estimate = fixedEstimate(10)
    const result = compressMessages(messages, {
      keepTail: 10,
      targetTokens: 300, // 30 条消息的额度
      estimateTokens: estimate,
    })

    // 压完必须达标
    expect(estimate(result.messages)).toBeLessThanOrEqual(300)
    // 且不应把中间段全丢光（渐进丢弃而非一刀切）
    expect(result.droppedCount).toBeLessThan(50)
  })

  it('压缩不会拆散 tool_calls 与 tool 结果的配对', () => {
    const messages: ChatMessage[] = [msg('user', '任务')]
    for (let i = 0; i < 15; i++) {
      messages.push(...atomicPair(`tool${i}`))
    }
    messages.push(msg('user', '最后的问题'))

    const result = compressMessages(messages, {
      keepTail: 4,
      targetTokens: 20,
      estimateTokens: fixedEstimate(10),
    })

    // 校验：每个 assistant 带 tool_calls 后，紧跟的必须是 tool
    for (let i = 0; i < result.messages.length; i++) {
      const m = result.messages[i]!
      if (m.role === 'assistant' && (m.tool_calls?.length ?? 0) > 0) {
        const next = result.messages[i + 1]
        expect(next?.role).toBe('tool')
      }
    }
  })

  it('摘要包含此前用户诉求的线索', () => {
    const messages: ChatMessage[] = [msg('user', '初始目标')]
    for (let i = 0; i < 20; i++) {
      messages.push(msg('user', `需求${i}`))
      messages.push(msg('assistant', `回复${i}`))
    }

    const result = compressMessages(messages, {
      keepTail: 6,
      targetTokens: 30,
      estimateTokens: fixedEstimate(10),
    })

    expect(result.summary).toContain('此前用户提出过')
  })

  it('toolResults=drop-all 时清除保留的工具结果正文', () => {
    const messages: ChatMessage[] = [msg('user', '任务')]
    for (let i = 0; i < 8; i++) {
      messages.push(...atomicPair(`tool${i}`))
    }

    const result = compressMessages(messages, {
      keepTail: 4,
      targetTokens: 1000, // 不靠丢弃，靠偏好处理
      toolResults: 'drop-all',
      estimateTokens: fixedEstimate(10),
    })

    const toolMsgs = result.messages.filter((m) => m.role === 'tool')
    expect(toolMsgs.length).toBeGreaterThan(0)
    for (const t of toolMsgs) {
      expect(t.content).toContain('已按压缩设置清除')
    }
  })

  it('keepImages=false 时移除图片附件', () => {
    const messages: ChatMessage[] = [
      msg('user', '看这张图'),
      { role: 'user', content: '图片', images: [{ dataUrl: 'data:image/png;base64,xxx' }] },
    ]

    const result = compressMessages(messages, {
      keepTail: 10,
      targetTokens: 1000,
      keepImages: false,
      estimateTokens: fixedEstimate(10),
    })

    const withImages = result.messages.filter((m) => (m.images?.length ?? 0) > 0)
    expect(withImages).toHaveLength(0)
  })
})
