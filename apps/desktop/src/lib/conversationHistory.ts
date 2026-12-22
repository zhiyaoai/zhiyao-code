/**
 * 会话历史的序列化与还原（纯函数，无平台依赖）。
 *
 * 背景：工具在**桌面端**执行，服务端只看到 assistant 的 tool_calls，
 * 看不到工具结果。因此完整消息链只能由本地保存（与 Trae 一致：
 * 完整链留本地、服务端只收摘要），本模块负责两侧转换：
 *
 *   runtime.history  →  StoredChatMessage[]   （落盘）
 *   StoredChatMessage[]  →  ChatMessage[]      （喂模型，需修复配对）
 *   StoredChatMessage[]  →  UiMessage[]        （渲染时间线）
 *
 * 为什么独立成文件：这三段都是纯数据变换，是历史回放正确性的核心，
 * 必须能脱离 zustand / Electron 单测。放进 store 会导致测试被迫加载
 * 整个 UI 依赖图。
 */

import type { ChatMessage } from '@zywork/protocol'

import type { StoredChatMessage } from '../../shared/ipc.js'

import type { MessageBlock, UiMessage, UiToolCall } from '@/stores/useChatStore'

/**
 * 从落库的 tool_calls 字段里取出调用数组。
 *
 * 兼容两种存法：`{ tool_calls: [...] }`（服务端 JSON 列）与裸数组。
 */
export function extractToolCalls(raw: unknown): NonNullable<ChatMessage['tool_calls']> {
  if (!raw || typeof raw !== 'object') return []
  const obj = raw as Record<string, unknown>
  if (Array.isArray(obj.tool_calls)) {
    return obj.tool_calls as NonNullable<ChatMessage['tool_calls']>
  }
  if (Array.isArray(raw)) {
    return raw as NonNullable<ChatMessage['tool_calls']>
  }
  return []
}

/**
 * 把运行时历史转成可落库的消息链。
 *
 * 必须取 `runtime.history` 而不是 UI 消息：只有前者包含
 * assistant.tool_calls 与配对的 tool 结果。
 *
 * **丢弃 synthetic 消息**：那是运行时为满足协议（图片必须挂 user 消息）
 * 或提醒模型（步数警告）而合成的内容，不是用户输入。存下去会导致
 * 回放时出现用户从没发过的气泡。
 */
export function snapshotHistory(history: readonly ChatMessage[]): StoredChatMessage[] {
  return history
    .filter((m) => !m.synthetic)
    .map((m) => {
      const msg: StoredChatMessage = { role: m.role, content: m.content ?? null }
      if (m.tool_calls?.length) msg.tool_calls = { tool_calls: m.tool_calls }
      if (m.tool_call_id) msg.tool_call_id = m.tool_call_id
      return msg
    })
}

/**
 * 判断一条已落库的 user 消息是否是「运行时合成」的。
 *
 * 为什么需要内容识别而不是只看标记：
 * synthetic 字段是后加的，**旧会话已经把它存成普通 user 消息了**
 * （用户反馈：一次输入在历史里被拆成好几条用户气泡）。要修复这些
 * 存量数据，只能按内容特征识别。
 *
 * 两个已知形态：
 * 1. 工具图片载体：「以上工具读取的图片（N 张）：」
 * 2. 步数提醒：「[系统提示] 已执行 N 步，接近单次任务上限…」
 */
function isSyntheticUserContent(content: string | null): boolean {
  if (!content) return false
  return (
    /^以上工具读取的图片（\d+ 张）：$/.test(content.trim()) ||
    content.startsWith('[系统提示] 已执行')
  )
}

/**
 * 把消息链截断到「第 ordinal 条真实用户消息之前」。
 *
 * 撤回（rewindTo）用它同步截断 runtime.history，保证模型看到的上下文
 * 与界面一致。两个必须注意的点：
 *
 * 1. **按序号而不是按内容匹配**：用户可能重复发同一句话，
 *    按内容从后往前找会命中错误的轮次。
 * 2. **跳过 synthetic 的 user 消息**：它们是运行时合成的（图片载体、
 *    步数提醒），界面里不存在，计入序号会让截断位置错位。
 *
 * 找不到（历史与界面不一致）返回 null，由调用方走兜底重建。
 */
export function cutHistoryBeforeUser(
  history: readonly ChatMessage[],
  ordinal: number,
): ChatMessage[] | null {
  let seen = 0
  for (let i = 0; i < history.length; i++) {
    const m = history[i]!
    if (m.role !== 'user' || m.synthetic) continue
    if (seen === ordinal) return history.slice(0, i)
    seen++
  }
  return null
}

/**
 * 把落库的消息链还原成可喂模型的消息，并修复工具链配对。
 *
 * 为什么必须校验：OpenAI / Anthropic 要求每条 assistant.tool_calls
 * 都有对应 tool_call_id 的 tool 消息。若历史里缺了（旧版本没存 tool 消息、
 * 或写入中途中断），直接喂给模型会被判协议非法，整个会话不可用。
 *
 * 处理策略（与运行时 repairOrphanToolCalls 一致）：
 * - 缺结果的 tool_call → 补一条占位 tool 消息，保留上下文连续性
 * - 孤儿 tool 消息（找不到对应调用）→ 丢弃
 */
export function restoreMessages(stored: StoredChatMessage[]): ChatMessage[] {
  const result: ChatMessage[] = []
  let i = 0

  while (i < stored.length) {
    const msg = stored[i]!

    /*
     * 走到这里的 tool 消息说明前面没有 assistant 消费它（没有 tool_calls），
     * 属于孤儿：保留会让请求被判协议非法，直接丢弃。
     */
    if (msg.role === 'tool') {
      i++
      continue
    }

    /*
     * 跳过运行时合成的 user 消息（旧会话可能已存盘）。
     *
     * 不跳过的话，续聊时会把「以上工具读取的图片（1 张）：」
     * 「[系统提示] 已执行 N 步…」当成用户的话重发给模型，
     * 模型会误以为用户反复强调这些内容。
     */
    if (msg.role === 'user' && isSyntheticUserContent(msg.content)) {
      i++
      continue
    }

    if (msg.role === 'assistant' && msg.tool_calls) {
      const calls = extractToolCalls(msg.tool_calls)
      if (calls.length === 0) {
        result.push({ role: 'assistant', content: msg.content })
        i++
        continue
      }

      result.push({ role: 'assistant', content: msg.content, tool_calls: calls })

      /*
       * 紧随其后的连续 tool 消息属于本组，一次性消费掉。
       *
       * 必须先收完再补占位：如果边收边补，补出来的占位会挡在
       * 后续真实 tool 消息前面，导致真实结果被误判为孤儿而丢失。
       */
      const answered = new Set<string>()
      let j = i + 1
      while (j < stored.length && stored[j]!.role === 'tool') {
        const id = stored[j]!.tool_call_id
        if (id && !answered.has(id)) {
          answered.add(id)
          result.push({ role: 'tool', content: stored[j]!.content, tool_call_id: id })
        }
        j++
      }

      // 补齐缺失的 tool 结果，避免残缺链导致下一轮报错
      for (const call of calls) {
        if (answered.has(call.id)) continue
        result.push({
          role: 'tool',
          content: '该操作未执行完成（历史记录缺失结果）。',
          tool_call_id: call.id,
        })
      }

      i = j
      continue
    }

    result.push({ role: msg.role, content: msg.content })
    i++
  }

  return result
}/**
 * 把完整消息链还原成 UI 消息（含工具链时间线）。
 *
 * 与 restoreMessages 的区别：这里面向展示，需要把 assistant.tool_calls
 * 与 tool 结果合并成 blocks，让用户看到「先做了什么、再做了什么」。
 */
export function toUiMessages(stored: StoredChatMessage[]): UiMessage[] {
  const ui: UiMessage[] = []
  /** tool_call_id → 工具结果文本 */
  const toolResults = new Map<string, string>()
  for (const m of stored) {
    if (m.role === 'tool' && m.tool_call_id) {
      toolResults.set(m.tool_call_id, m.content ?? '')
    }
  }

  stored.forEach((m, index) => {
    if (m.role === 'user') {
      /*
       * 跳过运行时合成的消息：它们不是用户输入。
       * 不跳过的话，一次真实输入会显示成多个用户气泡
       * （中间夹着「以上工具读取的图片（1 张）：」）。
       */
      if (isSyntheticUserContent(m.content)) return
      ui.push({ id: `hist_${index}`, role: 'user', content: m.content ?? '' })
      return
    }
    if (m.role !== 'assistant') return

    const blocks: MessageBlock[] = []
    const tools: UiToolCall[] = []

    for (const call of extractToolCalls(m.tool_calls)) {
      const output = toolResults.get(call.id)
      const tool: UiToolCall = {
        id: call.id,
        name: call.function.name,
        args: call.function.arguments,
        // 历史里没记录失败原因，只能按「有没有结果」判定
        status: output === undefined ? 'failed' : 'success',
        ...(output !== undefined ? { output } : {}),
      }
      tools.push(tool)
      blocks.push({ kind: 'tool', id: call.id, tool })
    }

    if (m.content) {
      blocks.unshift({ kind: 'text', id: `hist_text_${index}`, text: m.content })
    }

    ui.push({
      id: `hist_${index}`,
      role: 'assistant',
      content: m.content ?? '',
      ...(blocks.length > 0 ? { blocks } : {}),
      ...(tools.length > 0 ? { tools } : {}),
    })
  })

  return ui
}
