/**
 * 上下文压缩。
 *
 * 对应 docs/04-Agent运行时.md §3.3。
 *
 * 策略（渐进丢弃，够用就停）：
 * 1. 头部保留首条 user 消息（任务目标不能丢）
 * 2. 尾部保留最近 N 条消息（当前工作现场）
 * 3. 中段从**最旧的**开始逐组成组丢弃，一旦降到目标 token 以下立即停止
 * 4. 被丢弃的内容生成一条摘要 system 消息插入
 *
 * 为什么不是「一刀切」：旧实现是「中间段只留最后 1 组、其余全丢」，
 * 压缩一次丢太多信息，模型失忆后会重新 read_file 把预算吃回去，
 * 形成「压缩 → 重读 → 再压缩」的震荡。渐进丢弃只丢掉「刚好够」的部分。
 *
 * 关键约束：不能把 assistant 的 tool_calls 与对应的 tool 结果拆散，
 * 否则会导致协议不合法（OpenAI 要求 tool 消息必须紧跟 tool_calls）。
 */

import type { ChatMessage } from '@zywork/protocol'

/** 工具结果的保留方式 */
export type ToolResultMode = 'keep-recent' | 'summary-only' | 'drop-all'

/** 用户可调的压缩偏好（持久化在桌面端，手动与自动压缩共用） */
export interface CompressionPrefs {
  /** 保留最近多少条消息的全量原文，默认 12（约 3~4 轮 ReAct） */
  keepTail?: number
  /** 工具结果处理方式，默认 keep-recent */
  toolResults?: ToolResultMode
  /** 是否保留图片，默认 true */
  keepImages?: boolean
}

/** 压缩配置 */
export interface CompressionOptions extends CompressionPrefs {
  /** 目标 token 数：压到不超过这个值就停手 */
  targetTokens?: number
  /** 单条消息的 token 估算函数（由调用方注入，保持本模块零依赖） */
  estimateTokens?: (messages: readonly ChatMessage[]) => number
  /** 摘要消息的固定前缀 */
  summaryPrefix?: string
}

/** 压缩结果 */
export interface CompressionResult {
  messages: ChatMessage[]
  /** 被丢弃的消息数 */
  droppedCount: number
  /** 摘要文本（供调用方决定是否二次摘要） */
  summary: string
}

/** 默认 token 估算（调用方未注入时兜底，口径与 runtime 保持一致） */
function defaultEstimate(messages: readonly ChatMessage[]): number {
  return messages.reduce((n, m) => {
    const content = m.content ?? ''
    const cjk = (content.match(/[\u4e00-\u9fa5]/g) ?? []).length
    const other = content.length - cjk
    let tokens = cjk + Math.ceil(other / 4)
    for (const call of m.tool_calls ?? []) {
      tokens += 10 + Math.ceil((call.function?.arguments?.length ?? 0) / 4)
    }
    tokens += (m.images?.length ?? 0) * 800
    return n + tokens
  }, 0)
}

/**
 * 执行压缩。
 *
 * @param messages 完整消息列表（不含 system，system 由调用方单独管理）
 * @param options 压缩选项
 */
export function compressMessages(
  messages: ChatMessage[],
  options: CompressionOptions = {},
): CompressionResult {
  const keepTail = options.keepTail ?? 12
  const summaryPrefix = options.summaryPrefix ?? '[历史对话摘要]'
  const toolResults = options.toolResults ?? 'keep-recent'
  const keepImages = options.keepImages ?? true
  const estimate = options.estimateTokens ?? defaultEstimate

  // 没给目标就不压（调用方必须明确「要压到多少」）
  if (options.targetTokens === undefined) {
    return { messages: [...messages], droppedCount: 0, summary: '' }
  }
  const targetTokens = options.targetTokens

  if (messages.length === 0) {
    return { messages: [...messages], droppedCount: 0, summary: '' }
  }

  /*
   * 头部：首条 user 消息（任务目标）。
   *
   * 不能简单取 messages[0]——压缩后的历史里可能已经有一条摘要 system 消息
   * 排在前面，此时真正的任务目标在它后面。
   */
  let headEnd = 0
  for (let i = 0; i < messages.length; i++) {
    if (messages[i]!.role === 'user') {
      headEnd = i + 1
      break
    }
  }
  const head = messages.slice(0, headEnd)
  const rest = messages.slice(headEnd)

  // 尾部：最近 keepTail 条
  const tailStart = Math.max(0, rest.length - keepTail)
  const middle = rest.slice(0, tailStart)
  const tail = rest.slice(tailStart)

  // 中段按原子对成组，避免拆散 tool_calls 与 tool 结果
  const groups = groupAtomic(middle)

  /*
   * 渐进丢弃：从最旧的组开始丢，够了就停。
   *
   * 注意 tail 不参与丢弃（它是「当前工作现场」，丢了模型就不知道刚才在干什么）；
   * 如果丢完整个 middle 仍超标，只能保留现状——此时该由调用方决定
   * 是否进一步收紧 keepTail 或清空上下文。
   *
   * 摘要消息本身也占 token，所以每一轮都要把「新摘要」算进总量再判断，
   * 否则会出现「丢掉 10 条、插入 1 条摘要、结果还是超标」的漏算。
   */
  const dropped: ChatMessage[] = []
  let droppedGroups = 0

  /** 用当前丢弃进度组装一次结果并计算总量 */
  const assemble = () => {
    const summary = dropped.length > 0 ? buildSummary(dropped, summaryPrefix) : ''
    const survivors = applyToolResultPrefs(
      [...groups.slice(droppedGroups).flat(), ...tail],
      toolResults,
      keepImages,
    )
    const finalMessages: ChatMessage[] = [
      ...head,
      ...(summary ? [{ role: 'system' as const, content: summary }] : []),
      ...survivors,
    ]
    return { summary, finalMessages, tokens: estimate(finalMessages) }
  }

  let state = assemble()

  while (state.tokens > targetTokens && droppedGroups < groups.length) {
    dropped.push(...groups[droppedGroups]!)
    droppedGroups++
    state = assemble()
  }

  // 没有任何丢弃且偏好处理也没改动内容 → 视为未压缩
  const nothingChanged =
    droppedGroups === 0 && toolResults === 'keep-recent' && keepImages
  if (nothingChanged) {
    return { messages: [...messages], droppedCount: 0, summary: '' }
  }

  return {
    messages: state.finalMessages,
    droppedCount: dropped.length,
    summary: state.summary,
  }
}

/**
 * 按偏好调整工具结果与图片。
 *
 * 只在用户显式选择更激进的策略时生效；默认 keep-recent 不改任何内容。
 */
function applyToolResultPrefs(
  messages: ChatMessage[],
  mode: ToolResultMode,
  keepImages: boolean,
): ChatMessage[] {
  // 默认策略不改任何内容：返回原数组引用，让调用方能判定「没改动」
  if (mode === 'keep-recent' && keepImages) return messages

  let changed = false
  const next = messages.map((m) => {
    let cur = m

    if (m.role === 'tool') {
      if (mode === 'drop-all') {
        cur = { ...cur, content: '（工具结果已按压缩设置清除）' }
        changed = true
      } else if (mode === 'summary-only') {
        cur = { ...cur, content: summarizeToolOutput(m.content ?? '') }
        changed = true
      }
    }

    if (!keepImages && cur.images?.length) {
      const { images: _drop, ...rest } = cur
      cur = { ...rest, content: `${cur.content ?? ''}\n（图片已按压缩设置移除）` }
      changed = true
    }

    return cur
  })

  return changed ? next : messages
}

/** 把工具结果压成一行摘要（保留工具名与规模，丢掉正文） */
function summarizeToolOutput(content: string): string {
  const lines = content.split('\n').length
  const chars = content.length
  const firstLine = content.split('\n')[0]?.slice(0, 80) ?? ''
  return `（工具结果已摘要：共 ${lines} 行 / ${chars} 字符${firstLine ? `，开头：${firstLine}` : ''}）`
}

/**
 * 将消息按原子对分组。
 *
 * 规则：assistant 带 tool_calls 时，其后紧跟的 tool 消息属于同一组。
 * 其他消息各自成组。
 */
export function groupAtomic(messages: ChatMessage[]): ChatMessage[][] {
  const groups: ChatMessage[][] = []
  let i = 0

  while (i < messages.length) {
    const msg = messages[i]!
    const hasToolCalls = msg.role === 'assistant' && (msg.tool_calls?.length ?? 0) > 0

    if (hasToolCalls) {
      const group: ChatMessage[] = [msg]
      let j = i + 1
      // 收集紧随其后的 tool 消息
      while (j < messages.length && messages[j]!.role === 'tool') {
        group.push(messages[j]!)
        j++
      }
      groups.push(group)
      i = j
    } else {
      groups.push([msg])
      i++
    }
  }

  return groups
}

/** 生成摘要文本 */
function buildSummary(dropped: ChatMessage[], prefix: string): string {
  const userMsgs = dropped.filter((m) => m.role === 'user')
  const assistantMsgs = dropped.filter((m) => m.role === 'assistant' && m.content)
  const toolCount = dropped.filter((m) => m.role === 'tool').length

  const parts: string[] = [`${prefix} 已省略 ${dropped.length} 条历史消息。`]

  if (userMsgs.length > 0) {
    const topics = userMsgs
      .map((m) => truncate(m.content ?? '', 60))
      .filter(Boolean)
      .slice(-3)
    if (topics.length > 0) {
      parts.push(`此前用户提出过：${topics.join('；')}。`)
    }
  }

  if (assistantMsgs.length > 0) {
    const last = assistantMsgs[assistantMsgs.length - 1]!
    parts.push(`助手最后回复要点：${truncate(last.content ?? '', 120)}。`)
  }

  if (toolCount > 0) {
    parts.push(`期间执行了 ${toolCount} 次工具调用。`)
  }

  return parts.join(' ')
}

/** 截断文本并补省略号 */
function truncate(text: string, max: number): string {
  const cleaned = text.replace(/\s+/g, ' ').trim()
  return cleaned.length <= max ? cleaned : `${cleaned.slice(0, max)}…`
}
