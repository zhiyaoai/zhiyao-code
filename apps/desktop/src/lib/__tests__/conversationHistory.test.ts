/**
 * 会话历史序列化 / 还原的单元测试。
 *
 * 重点覆盖「工具链配对修复」——这是历史回放最容易出错的地方：
 * 残缺的 tool_calls 会让下一轮模型请求被判协议非法。
 */

import { describe, expect, it } from 'vitest'

import {
  cutHistoryBeforeUser,
  extractToolCalls,
  restoreMessages,
  snapshotHistory,
  toUiMessages,
} from '../conversationHistory'

import type { ChatMessage } from '@zywork/protocol'
import type { StoredChatMessage } from '../../../shared/ipc.js'

/** 构造一个 tool_call（非可选，避免 exactOptionalPropertyTypes 报错） */
function call(id: string, name = 'read_file'): NonNullable<ChatMessage['tool_calls']> {
  return [{ id, type: 'function', function: { name, arguments: '{}' } }]
}

describe('extractToolCalls', () => {
  it('解析服务端 JSON 列形态 { tool_calls: [...] }', () => {
    const raw = { tool_calls: call('c1') }
    expect(extractToolCalls(raw)).toHaveLength(1)
    expect(extractToolCalls(raw)[0]!.id).toBe('c1')
  })

  it('解析裸数组形态', () => {
    expect(extractToolCalls(call('c2'))).toHaveLength(1)
  })

  it('非法输入返回空数组', () => {
    expect(extractToolCalls(null)).toEqual([])
    expect(extractToolCalls('oops')).toEqual([])
    expect(extractToolCalls({})).toEqual([])
  })
})

describe('cutHistoryBeforeUser', () => {
  const history: ChatMessage[] = [
    { role: 'user', content: '第一问' },
    { role: 'assistant', content: '第一答' },
    // 运行时合成的消息，不占序号
    { role: 'user', content: '以上工具读取的图片（1 张）：', synthetic: true },
    { role: 'assistant', content: '补充' },
    { role: 'user', content: '第一问' },
    { role: 'assistant', content: '第二答' },
  ]

  it('ordinal=0 时清空到开头（撤回到第一条提问）', () => {
    expect(cutHistoryBeforeUser(history, 0)).toEqual([])
  })

  it('ordinal=1 时截到第二条真实提问之前', () => {
    const cut = cutHistoryBeforeUser(history, 1)!
    expect(cut).toHaveLength(4)
    expect(cut[cut.length - 1]!.content).toBe('补充')
  })

  it('跳过 synthetic 消息，重复内容按序号定位而不误命中', () => {
    // 两条真实提问内容相同，ordinal=1 必须截到第二处而不是第一处
    const cut = cutHistoryBeforeUser(history, 1)!
    // 真实提问只剩第一条（synthetic 的图片载体仍在，但它不是用户输入）
    expect(cut.filter((m) => m.role === 'user' && !m.synthetic)).toHaveLength(1)
  })

  it('序号越界返回 null（调用方走兜底重建）', () => {
    expect(cutHistoryBeforeUser(history, 5)).toBeNull()
  })
})

describe('snapshotHistory', () => {
  it('保留 tool_calls 与 tool_call_id，丢弃空字段', () => {
    const history: ChatMessage[] = [
      { role: 'user', content: '帮我读文件' },
      { role: 'assistant', content: null, tool_calls: call('c1') },
      { role: 'tool', content: '文件内容', tool_call_id: 'c1' },
      { role: 'assistant', content: '读完了' },
    ]

    const stored = snapshotHistory(history)

    expect(stored).toHaveLength(4)
    expect(stored[0]).toEqual({ role: 'user', content: '帮我读文件' })
    expect(stored[1]!.tool_calls).toEqual({ tool_calls: call('c1') })
    expect(stored[2]).toEqual({ role: 'tool', content: '文件内容', tool_call_id: 'c1' })
    // 无 tool_calls / tool_call_id 的消息不应带多余字段
    expect(stored[3]).toEqual({ role: 'assistant', content: '读完了' })
  })

  it('丢弃运行时合成的消息（图片载体 / 步数提醒）', () => {
    const history: ChatMessage[] = [
      { role: 'user', content: '帮我截个图' },
      { role: 'assistant', content: null, tool_calls: call('c1') },
      { role: 'tool', content: '已截取当前页面。', tool_call_id: 'c1' },
      // 运行时为满足协议而合成的图片消息
      { role: 'user', content: '以上工具读取的图片（1 张）：', synthetic: true },
      { role: 'assistant', content: '页面正常' },
    ]

    const stored = snapshotHistory(history)

    // 合成的 user 消息不应落盘，否则回放会多出一个用户气泡
    expect(stored.filter((m) => m.role === 'user')).toHaveLength(1)
    expect(stored[0]).toEqual({ role: 'user', content: '帮我截个图' })
  })
})

describe('restoreMessages', () => {
  it('完整链路原样还原', () => {
    const stored: StoredChatMessage[] = [
      { role: 'user', content: '读文件' },
      { role: 'assistant', content: null, tool_calls: { tool_calls: call('c1') } },
      { role: 'tool', content: '内容', tool_call_id: 'c1' },
    ]

    const restored = restoreMessages(stored)

    expect(restored).toHaveLength(3)
    expect(restored[1]!.tool_calls?.[0]!.id).toBe('c1')
    expect(restored[2]!.tool_call_id).toBe('c1')
  })

  it('缺少 tool 结果时补占位消息，保证协议合法', () => {
    const stored: StoredChatMessage[] = [
      { role: 'user', content: '读文件' },
      { role: 'assistant', content: null, tool_calls: { tool_calls: call('c1') } },
      // 故意缺失 tool 消息
    ]

    const restored = restoreMessages(stored)

    const toolMsg = restored.find((m) => m.role === 'tool')
    expect(toolMsg).toBeDefined()
    expect(toolMsg!.tool_call_id).toBe('c1')
    expect(toolMsg!.content).toContain('未执行完成')
  })

  it('丢弃孤儿 tool 消息（找不到对应调用）', () => {
    const stored: StoredChatMessage[] = [
      { role: 'user', content: '你好' },
      { role: 'tool', content: '孤立结果', tool_call_id: 'ghost' },
    ]

    const restored = restoreMessages(stored)

    expect(restored).toHaveLength(1)
    expect(restored[0]!.role).toBe('user')
  })

  it('多个 tool_call 只补缺失的那一个', () => {
    const stored: StoredChatMessage[] = [
      { role: 'user', content: '读两个文件' },
      {
        role: 'assistant',
        content: null,
        tool_calls: {
          tool_calls: [
            ...call('c1', 'read_file'),
            ...call('c2', 'read_file'),
          ],
        },
      },
      { role: 'tool', content: 'A 的内容', tool_call_id: 'c1' },
    ]

    const restored = restoreMessages(stored)
    const toolMsgs = restored.filter((m) => m.role === 'tool')

    expect(toolMsgs).toHaveLength(2)
    expect(toolMsgs.find((m) => m.tool_call_id === 'c1')!.content).toBe('A 的内容')
    expect(toolMsgs.find((m) => m.tool_call_id === 'c2')!.content).toContain('未执行完成')
  })

  it('tool_calls 为空数组时退化为普通 assistant 消息', () => {
    const stored: StoredChatMessage[] = [
      { role: 'assistant', content: '纯文本', tool_calls: { tool_calls: [] } },
    ]

    const restored = restoreMessages(stored)

    expect(restored).toHaveLength(1)
    expect(restored[0]).toEqual({ role: 'assistant', content: '纯文本' })
  })
})

describe('toUiMessages', () => {
  it('跳过存量数据里的合成 user 消息（旧会话兼容）', () => {
    /*
     * 模拟「修复前已落盘」的旧会话：synthetic 标记还没加上，
     * 合成的图片消息被当成普通 user 存了下来。
     * 回放时必须按内容识别并跳过，否则用户会看到自己没发过的气泡。
     */
    const stored: StoredChatMessage[] = [
      { role: 'user', content: '帮我截个图' },
      { role: 'assistant', content: null, tool_calls: { tool_calls: call('c1') } },
      { role: 'tool', content: '已截取当前页面。', tool_call_id: 'c1' },
      { role: 'user', content: '以上工具读取的图片（1 张）：' },
      { role: 'assistant', content: '页面正常' },
    ]

    const ui = toUiMessages(stored)

    const userMsgs = ui.filter((m) => m.role === 'user')
    expect(userMsgs).toHaveLength(1)
    expect(userMsgs[0]!.content).toBe('帮我截个图')
  })

  it('跳过步数提醒这类合成消息', () => {
    const stored: StoredChatMessage[] = [
      { role: 'user', content: '改一下代码' },
      { role: 'user', content: '[系统提示] 已执行 160 步，接近单次任务上限（200 步）。请尽快收尾并给出结论。' },
    ]

    const ui = toUiMessages(stored)

    expect(ui.filter((m) => m.role === 'user')).toHaveLength(1)
  })

  it('把工具调用渲染成 blocks，并按 id 关联结果', () => {
    const stored: StoredChatMessage[] = [
      { role: 'user', content: '读文件' },
      { role: 'assistant', content: null, tool_calls: { tool_calls: call('c1') } },
      { role: 'tool', content: '文件内容', tool_call_id: 'c1' },
    ]

    const ui = toUiMessages(stored)

    expect(ui).toHaveLength(2)
    const assistant = ui[1]!
    expect(assistant.blocks).toHaveLength(1)
    const block = assistant.blocks![0]!
    expect(block.kind).toBe('tool')
    if (block.kind === 'tool') {
      expect(block.tool.status).toBe('success')
      expect(block.tool.output).toBe('文件内容')
    }
  })

  it('缺结果的工具标记为 failed', () => {
    const stored: StoredChatMessage[] = [
      { role: 'assistant', content: null, tool_calls: { tool_calls: call('c9') } },
    ]

    const ui = toUiMessages(stored)
    const block = ui[0]!.blocks![0]!
    if (block.kind === 'tool') {
      expect(block.tool.status).toBe('failed')
      expect(block.tool.output).toBeUndefined()
    }
  })

  it('有正文时正文块排在工具块之前', () => {
    const stored: StoredChatMessage[] = [
      {
        role: 'assistant',
        content: '我先读一下文件',
        tool_calls: { tool_calls: call('c1') },
      },
      { role: 'tool', content: '内容', tool_call_id: 'c1' },
    ]

    const ui = toUiMessages(stored)
    const blocks = ui[0]!.blocks!
    expect(blocks[0]!.kind).toBe('text')
    expect(blocks[1]!.kind).toBe('tool')
  })

  it('忽略 system 与 tool 消息，不单独成条', () => {
    const stored: StoredChatMessage[] = [
      { role: 'system', content: '系统提示' },
      { role: 'user', content: '你好' },
      { role: 'tool', content: '孤儿', tool_call_id: 'x' },
    ]

    const ui = toUiMessages(stored)

    expect(ui).toHaveLength(1)
    expect(ui[0]!.role).toBe('user')
  })
})
