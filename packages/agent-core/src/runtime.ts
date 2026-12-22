/**
 * Agent 主运行时。
 *
 * 这是整个产品的技术核心。对应 docs/04-Agent运行时.md §2.2。
 *
 * 设计约束：
 * 1. 纯 TypeScript，零平台依赖（不 import React / Electron / node:fs）
 * 2. 所有外部能力通过构造参数注入
 * 3. 通过 events 回调向外推送状态，UI 只消费事件
 */

import type {
  ChatMessage,
  ImageAttachment,
  StreamEvent,
  ToolCall,
  TokenUsage,
} from '@zywork/protocol'
import { buildToolSchemas, getToolMeta, getToolRisk } from '@zywork/tool-registry'

import { classifyCommand, describeRisk, needsApproval } from './approval.js'
import { compressMessages } from './compression.js'
import type {
  AgentRuntimeConfig,
  ApprovalDecision,
  ApprovalMode,
  SubAgentMode,
  SubAgentReport,
  TaskReport,
} from './types.js'

const DEFAULT_MAX_ITERATIONS = 200
/** 默认上下文窗口（模型未声明时兜底） */
const DEFAULT_CONTEXT_WINDOW = 128_000
/**
 * 压缩触发比例：本轮上下文 token 达到窗口的这个比例时压缩。
 *
 * 为什么是「本轮上下文 / 窗口」而不是「累计 token / 固定预算」：
 * Agent 每轮都要重发完整上下文，累计值是「轮数 × 上下文大小」——
 * 那是**账单**，不是**油箱**。按累计值中断会在上下文才用掉 26% 时
 * 就把任务掐断（实测：36 轮、单轮最大 33K token、窗口 128K，
 * 却因累计 915K 撞破 80 万预算而中止）。
 *
 * 0.8 是行业通行的安全线：留 20% 给系统提示、工具 schema 与本轮回复。
 */
const COMPRESS_TRIGGER_RATIO = 0.8
/**
 * 压缩后目标占用比例：压到窗口的这个比例以下就停手。
 *
 * 为什么不压到 0：压缩是有损的，多丢一条就少一分信息。
 * 压到 60% 留出约 40% 的增长空间，避免「压完下一轮又立刻触发」的抖动。
 */
const COMPRESS_TARGET_RATIO = 0.6
/**
 * 迭代软收尾提示比例：跑到 80% 的 maxIterations 时提示模型收尾。
 *
 * 替代原先基于 token 的软提示——token 预算是错误口径，但「步数快用完了」
 * 是真实且可解释的信号（旧版用 SOFT_STEP_LIMIT 也是这个思路）。
 */
const ITERATION_WARN_RATIO = 0.8
/**
 * 死循环检测：同一调用允许连续重复的次数。
 *
 * 语义是「重复次数」而不是「总次数」：第一次调用时计数为 0，
 * 之后每出现一次相同签名 +1，达到本值即熔断。
 * 即 LOOP_THRESHOLD = 3 表示「同一调用连做 4 次就停」。
 */
const LOOP_THRESHOLD = 3
/** 工具默认超时（未在 meta 里声明时） */
const DEFAULT_TOOL_TIMEOUT_MS = 120_000
/**
 * 一张图片折算的 token 数（约 800~1600）。
 *
 * 图片在上下文里的真实成本远低于它的 base64 长度，按字节计会让
 * 「读了一张截图」直接触发压缩，把刚读到的内容丢掉。
 */
const IMAGE_TOKEN_EQUIVALENT = 800
/** 动态工具（MCP）默认超时：远端调用比本地文件操作慢得多 */
const MCP_TOOL_TIMEOUT_MS = 300_000

/** 单轮模型响应的解析结果 */
interface IterationResult {
  text: string
  toolCalls: ToolCall[]
  usage: TokenUsage
  aborted: boolean
}

/**
 * 单次工具执行的产出。
 *
 * 图片不能放进 tool 消息（OpenAI / Anthropic 的 tool 结果只接受文本），
 * 因此单独带出来，由调用方在 tool 消息之后补一条 user 消息承载。
 */
interface ToolExecutionOutcome {
  output: string
  images?: ImageAttachment[]
}

/**
 * 估算单条消息的 token 数。
 *
 * 为什么需要本地估算：压缩触发必须在**发请求之前**决定，而那时拿不到
 * 上游返回的 usage。字符数是 token 的粗略代理（中文约 1 字 = 1 token，
 * 英文约 4 字符 = 1 token），量级正确即可，不需要精确——真正的精确值
 * 由 `onTurnUsage` 在每轮结束后回传，用于 UI 展示。
 */
function estimateMessageTokens(msg: ChatMessage): number {
  const content = msg.content ?? ''
  // 中文字符按 1 token，其余按 4 字符 1 token
  const cjk = (content.match(/[\u4e00-\u9fa5]/g) ?? []).length
  const other = content.length - cjk
  let tokens = cjk + Math.ceil(other / 4)
  // 工具调用的 arguments 必须计入：edit_file/create_file 的参数可达数千 token，
  // 漏算会让「上下文明明很大却不触发压缩」
  for (const call of msg.tool_calls ?? []) {
    tokens += 10 + Math.ceil((call.function?.arguments?.length ?? 0) / 4)
  }
  // 图片按固定等价折算，base64 长度不能直接计
  tokens += (msg.images?.length ?? 0) * IMAGE_TOKEN_EQUIVALENT
  return tokens
}

/** 估算整组消息的 token 数 */
function estimateTokens(messages: readonly ChatMessage[]): number {
  return messages.reduce((n, m) => n + estimateMessageTokens(m), 0)
}

export class AgentRuntime {
  private readonly config: Required<Pick<AgentRuntimeConfig, 'systemPrompt' | 'projectRoot'>> &
    AgentRuntimeConfig
  private messages: ChatMessage[] = []
  private abortController: AbortController | null = null
  private readonly approvalMode: ApprovalMode
  private readonly maxIterations: number
  /** 模型上下文窗口（token），压缩触发与使用率展示的分母 */
  private readonly contextWindow: number
  private readonly defaultToolTimeoutMs: number

  /**
   * 压缩结果缓存。
   *
   * 压缩只影响「发给模型的上下文」，**不修改 this.messages**。
   * 原因：this.messages 是会话的唯一事实来源，历史必须保持完整
   * （与 Trae 一致：库里存全量，压缩只作用于上下文组装）。
   * 若把压缩结果写回 this.messages，落库的历史就成了摘要，
   * 用户永远看不到原始对话，也无法回滚到压缩前。
   *
   * 缓存键用消息条数：一轮任务内消息只增不减，条数变化即失效。
   */
  private compacted: { forLength: number; messages: ChatMessage[] } | null = null

  constructor(config: AgentRuntimeConfig) {
    this.config = config
    this.approvalMode = config.approvalMode ?? 'manual'
    this.maxIterations = config.maxIterations ?? DEFAULT_MAX_ITERATIONS
    this.contextWindow = config.contextWindow ?? DEFAULT_CONTEXT_WINDOW
    this.defaultToolTimeoutMs = config.toolTimeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS
  }

  /** 当前消息历史（只读副本） */
  get history(): readonly ChatMessage[] {
    return this.messages
  }

  /** 清空历史（保留 system 由调用方管理） */
  reset(): void {
    this.messages = []
    this.compacted = null
  }

  /**
   * 恢复历史上下文（切换到某个历史会话时使用）。
   *
   * 接受完整消息链（含 assistant.tool_calls 与配对的 tool 消息）：
   * 历史库里存的就是全量，回放时原样恢复，压缩交给 contextMessages()。
   *
   * 配对合法性由调用方保证（见 useChatStore.loadConversation 的校验）：
   * 缺结果的 tool_calls 会让下一轮请求被上游判协议非法，
   * 而运行时在 send() 结束时也会用 repairOrphanToolCalls() 兜底。
   */
  restore(messages: ChatMessage[]): void {
    this.messages = [...messages]
    this.compacted = null
  }

  /** 中止当前任务 */
  abort(): void {
    this.abortController?.abort()
  }

  /**
   * 发送用户消息，启动 ReAct 循环，直到任务完成。
   *
   * images 是可选的多模态附件（用户上传的图片）。
   * 与 content 并列挂在同一条 user 消息上，由各协议适配器转成
   * `image_url` / `image` 块——不在 content 里拼 base64，避免
   * 压缩、用量估算、历史回放等纯文本链路被污染。
   */
  async send(userInput: string, images?: ImageAttachment[]): Promise<TaskReport> {
    this.abortController = new AbortController()
    const signal = this.abortController.signal

    this.messages.push({
      role: 'user',
      content: userInput,
      ...(images && images.length > 0 ? { images } : {}),
    })

    const usage: TokenUsage = { input: 0, output: 0, cached: 0 }
    let iterations = 0
    let toolCallCount = 0
    let lastToolSignature: string | null = null
    let sameSignatureCount = 0
    /** 本会话内已选择"全部放行"的工具 */
    const approvedAll = new Set<string>()

    try {
      while (iterations < this.maxIterations) {
        if (signal.aborted) {
          return this.buildReport('aborted', '', iterations, usage, toolCallCount)
        }

        iterations++

        // 1. 构建上下文
        const contextMessages = this.buildContext()

        // 2. 调用模型
        const result = await this.runIteration(contextMessages, signal)
        /*
         * usage 是**任务累计值**，只用于计费统计与上报。
         *
         * 绝不能拿它判断「上下文是否要爆」：每轮都重发完整上下文，
         * 累计值 ≈ 轮数 × 上下文大小，跟窗口占用没有关系。
         * 判断窗口占用的是 `result.usage.input`（本轮真实 prompt_tokens）。
         */
        usage.input += result.usage.input
        usage.output += result.usage.output
        usage.cached += result.usage.cached
        this.config.events?.onUsage?.(usage)
        // 本轮真实上下文大小：UI 使用率与压缩触发都以它为准
        this.config.events?.onTurnUsage?.(result.usage, this.contextWindow)

        if (result.aborted) {
          return this.buildReport('aborted', result.text, iterations, usage, toolCallCount)
        }

        // 3. 无工具调用 → 任务完成
        if (result.toolCalls.length === 0) {
          this.messages.push({ role: 'assistant', content: result.text })
          this.config.events?.onMessageUpdate?.({ role: 'assistant', content: result.text })
          return this.buildReport('completed', result.text, iterations, usage, toolCallCount)
        }

        // 4. 记录 assistant 消息（含 tool_calls）
        const assistantMsg: ChatMessage = {
          role: 'assistant',
          content: result.text || null,
          tool_calls: result.toolCalls,
        }
        this.messages.push(assistantMsg)
        this.config.events?.onMessageUpdate?.(assistantMsg)

        // 5. 执行工具调用
        const batch = await this.executeToolBatch(
          result.toolCalls,
          signal,
          approvedAll,
          lastToolSignature,
          sameSignatureCount,
        )
        lastToolSignature = batch.lastSignature
        sameSignatureCount = batch.sameCount

        if (batch.loopDetected) {
          const msg = `检测到重复的工具调用（${batch.loopToolName}），已中止以避免死循环。`
          // 已产出的结果照常入队，保证 tool_call 都有对应 tool 消息
          for (let i = 0; i < result.toolCalls.length; i++) {
            const call = result.toolCalls[i]!
            const outcome = batch.outputs[i]
            this.messages.push({
              role: 'tool',
              content: outcome?.output ?? msg,
              tool_call_id: call.id,
            })
            if (outcome !== null) toolCallCount++
          }
          return this.buildReport('failed', result.text, iterations, usage, toolCallCount, msg)
        }

        /*
         * 先全部落 tool 消息，再补图片消息。
         *
         * OpenAI / Anthropic 都要求 assistant(tool_calls) 后面紧跟**连续**的
         * tool 消息；如果在一轮多个工具调用中间插一条 user 消息，
         * 后面那条 tool 就成了「孤儿」，整个请求会被判协议非法。
         * 因此图片必须等本轮所有 tool 消息落完再追加。
         */
        const pendingImages: ImageAttachment[] = []

        for (let i = 0; i < result.toolCalls.length; i++) {
          const call = result.toolCalls[i]!
          const outcome = batch.outputs[i]!

          // 批次被中止时，未执行的调用要补占位，避免留下孤儿 tool_call
          if (outcome === null) {
            return this.buildReport('aborted', result.text, iterations, usage, toolCallCount)
          }

          toolCallCount++
          this.messages.push({
            role: 'tool',
            content: outcome.output,
            tool_call_id: call.id,
          })

          if (outcome.images?.length) {
            pendingImages.push(...outcome.images)
          }
        }

        /*
         * 图片单独一条 user 消息。
         *
         * tool 消息在两种协议里都只接受文本 content，base64 塞进去会被
         * 上游拒绝；图片只能作为 user 消息的附件发送。
         *
         * **必须标记 synthetic**：这是运行时为了满足协议而合成的消息，
         * 不是用户输入。不标记的话，落盘回放时会被渲染成一条用户气泡
         * （用户看到自己没说过的话），续聊时还会重复注入。
         */
        if (pendingImages.length > 0) {
          this.messages.push({
            role: 'user',
            content: `以上工具读取的图片（${pendingImages.length} 张）：`,
            images: pendingImages,
            synthetic: true,
          })
        }

        /*
         * 6. 迭代软收尾提示
         *
         * 这里**不再有 token 预算中断**：累计 token 是账单不是油箱，
         * 按它中断会在上下文才用掉一小部分时就把任务掐断。
         *
         * 真正防止跑飞的是 maxIterations（硬上限）+ 这里的软提示：
         * 跑到 80% 步数时提醒模型收尾，给它留出主动总结的余量，
         * 避免「刚好第 200 步被硬截断」的生硬体验。
         *
         * 成本控制由积分体系负责（服务端 quota_service 按真实用量扣费），
         * agent-core 不再持有一份重复且口径错误的预算。
         */
        if (iterations === Math.floor(this.maxIterations * ITERATION_WARN_RATIO)) {
          this.messages.push({
            role: 'user',
            content: `[系统提示] 已执行 ${iterations} 步，接近单次任务上限（${this.maxIterations} 步）。请尽快收尾并给出结论。`,
            // 同上：运行时合成的提醒，不是用户输入，持久化与 UI 都要跳过
            synthetic: true,
          })
        }
      }

      return this.buildReport(
        'max_iterations',
        '',
        iterations,
        usage,
        toolCallCount,
        '达到迭代上限',
      )
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err))
      this.config.events?.onError?.(error)
      return this.buildReport('failed', '', iterations, usage, toolCallCount, error.message)
    } finally {
      this.abortController = null
      // 跨轮复用历史时，必须保证历史合法：
      // 中止/异常可能导致 assistant(tool_calls) 缺少对应的 tool 消息，
      // 直接进入下一轮会被模型 API 判为协议非法。
      this.repairOrphanToolCalls()
    }
  }

  /**
   * 为未响应的 tool_calls 补齐占位 tool 消息。
   *
   * OpenAI 协议要求每条 assistant.tool_calls 都必须有对应 tool_call_id 的 tool 消息，
   * 否则下一次请求会被拒绝。任务中止或异常时会出现这种不完整状态。
   */
  private repairOrphanToolCalls(): void {
    for (let i = 0; i < this.messages.length; i++) {
      const msg = this.messages[i]!
      if (msg.role !== 'assistant' || !msg.tool_calls?.length) continue

      // 统计紧随其后已响应的 tool_call_id
      const answered = new Set<string>()
      let j = i + 1
      while (j < this.messages.length && this.messages[j]!.role === 'tool') {
        const callId = this.messages[j]!.tool_call_id
        if (callId) answered.add(callId)
        j++
      }

      const missing = msg.tool_calls.filter((call) => !answered.has(call.id))
      if (missing.length > 0) {
        const placeholders: ChatMessage[] = missing.map((call) => ({
          role: 'tool',
          content: '该操作未执行完成（任务被中止或中断）。',
          tool_call_id: call.id,
        }))
        this.messages.splice(j, 0, ...placeholders)
        i = j + placeholders.length - 1
      }
    }
  }

  /**
   * 构建发给模型的上下文。
   *
   * 上下文 = system（固定前缀，可命中 prompt cache）+ 压缩后的消息历史。
   */
  private buildContext(): ChatMessage[] {
    const system: ChatMessage = { role: 'system', content: this.config.systemPrompt }

    return [system, ...this.contextMessages()]
  }

  /**
   * 计算「发给模型」的消息序列（可能已压缩）。
   *
   * 只读 this.messages，不写回——历史完整性由 this.messages 保证，
   * 压缩仅影响上下文体积（库里存全量，用户随时能回看原始对话）。
   *
   * **触发口径是「本轮上下文 token / 模型窗口」**，不是累计 token：
   * 每轮都要重发完整上下文，累计值 ≈ 轮数 × 上下文大小，那是账单不是油箱。
   */
  private contextMessages(): ChatMessage[] {
    // 复用缓存：同一轮内消息条数不变说明历史没变，压缩结果可直接复用
    if (this.compacted && this.compacted.forLength === this.messages.length) {
      return this.compacted.messages
    }

    const totalTokens = estimateTokens(this.messages)
    const triggerAt = Math.floor(this.contextWindow * COMPRESS_TRIGGER_RATIO)

    // 未达触发线：原样发送，并清掉可能过期的压缩缓存
    if (totalTokens <= triggerAt) {
      this.compacted = null
      return this.messages
    }

    /*
     * 超过触发线 → 压缩到目标比例。
     *
     * 目标不是 0 而是 60%：压缩有损，多丢一条就少一分信息；
     * 压到 60% 留出约 40% 的增长空间，避免「压完下一轮立刻又触发」的抖动。
     */
    const targetTokens = Math.floor(this.contextWindow * COMPRESS_TARGET_RATIO)
    const result = compressMessages(this.messages, {
      targetTokens,
      estimateTokens,
      ...this.config.compression,
    })
    if (result.droppedCount === 0) {
      this.compacted = null
      return this.messages
    }

    this.compacted = { forLength: this.messages.length, messages: result.messages }
    this.config.events?.onCompressed?.({
      droppedCount: result.droppedCount,
      beforeTokens: totalTokens,
      afterTokens: estimateTokens(result.messages),
      reason: 'auto',
    })
    return result.messages
  }

  /**
   * 手动压缩当前上下文（用户点「立即压缩」时调用）。
   *
   * 与自动压缩的区别：不受触发线限制，用户想压就压。
   * 压缩结果写进缓存，下一轮 buildContext 直接复用。
   *
   * @param targetTokens 目标 token 数；不传则按 COMPRESS_TARGET_RATIO 计算
   * @returns 压缩统计；未发生丢弃时 droppedCount 为 0
   */
  compactNow(targetTokens?: number): {
    droppedCount: number
    beforeTokens: number
    afterTokens: number
  } {
    const beforeTokens = estimateTokens(this.messages)
    const target = targetTokens ?? Math.floor(this.contextWindow * COMPRESS_TARGET_RATIO)

    const result = compressMessages(this.messages, {
      targetTokens: target,
      estimateTokens,
      ...this.config.compression,
    })
    const afterTokens = estimateTokens(result.messages)

    if (result.droppedCount > 0) {
      this.compacted = { forLength: this.messages.length, messages: result.messages }
    }
    this.config.events?.onCompressed?.({
      droppedCount: result.droppedCount,
      beforeTokens,
      afterTokens,
      reason: 'manual',
    })
    return { droppedCount: result.droppedCount, beforeTokens, afterTokens }
  }

  /** 执行单轮模型调用 */
  private async runIteration(
    messages: ChatMessage[],
    signal: AbortSignal,
  ): Promise<IterationResult> {
    /*
     * 工具 schema = 静态注册表（按白名单过滤）+ 动态工具（MCP）。
     *
     * 动态工具不再走白名单：白名单的语义是「本端允许模型用哪些内置工具」，
     * MCP 工具是否可用由用户在配置里决定（配了才注入），重复过滤只会
     * 让用户配了却用不上。
     */
    const tools = [
      ...buildToolSchemas(this.config.allowedTools),
      ...(this.config.extraTools ?? []),
    ]
    let text = ''
    const toolCalls: ToolCall[] = []
    let usage: TokenUsage = { input: 0, output: 0, cached: 0 }
    let aborted = false

    const stream = this.config.modelClient.streamChat({ messages, tools, signal })

    for await (const event of stream) {
      if (signal.aborted) {
        aborted = true
        break
      }
      this.handleStreamEvent(event, {
        onText: (delta) => {
          text += delta
          this.config.events?.onTextDelta?.(delta)
        },
        onThinking: (delta) => this.config.events?.onThinkingDelta?.(delta),
        onToolCall: (call) => toolCalls.push(call),
        onUsage: (u) => {
          usage = u
        },
      })
    }

    return { text, toolCalls, usage, aborted }
  }

  /** 处理单个流事件 */
  private handleStreamEvent(
    event: StreamEvent,
    handlers: {
      onText: (delta: string) => void
      onThinking: (delta: string) => void
      onToolCall: (call: ToolCall) => void
      onUsage: (usage: TokenUsage) => void
    },
  ): void {
    switch (event.type) {
      case 'text':
        if (event.delta) handlers.onText(event.delta)
        break
      case 'thinking':
        if (event.delta) handlers.onThinking(event.delta)
        break
      case 'tool_call':
        if (event.tool_call) handlers.onToolCall(event.tool_call)
        break
      case 'usage':
        if (event.usage) handlers.onUsage(event.usage)
        break
      case 'error':
        throw new Error(event.error ?? '模型返回错误')
      default:
        break
    }
  }

  /**
   * 批量执行一轮里的全部工具调用。
   *
   * 三个关键约束（每一条都是踩过或可预见的坑）：
   *
   * 1. **只并发只读工具**。模型一轮常返回多个 read_file / search_*，
   *    串行执行是纯等待。但写类工具必须串行——两个 edit_file 并发改同一文件
   *    会互相覆盖。因此按「连续的只读段」切分，段内 Promise.all、段间串行，
   *    这样既拿到并发收益，又保证写的顺序。
   *
   * 2. **结果按原下标回填**。并发完成的先后顺序不可控，但 tool_calls 与
   *    tool 消息必须一一对应且同序，否则模型 API 会判协议非法。
   *    因此用 outputs[i] 存结果，而不是 push。
   *
   * 3. **审批在并发前完成**。审批是串行的用户交互，不能放进并发段——
   *    否则会同时弹出多个确认框。
   */
  private async executeToolBatch(
    calls: ToolCall[],
    signal: AbortSignal,
    approvedAll: Set<string>,
    lastSignature: string | null,
    sameCount: number,
  ): Promise<{
    outputs: Array<ToolExecutionOutcome | null>
    lastSignature: string | null
    sameCount: number
    loopDetected: boolean
    loopToolName: string
  }> {
    const outputs: Array<ToolExecutionOutcome | null> = new Array(calls.length).fill(null)
    let cursor = 0

    // 死循环检测沿用原语义：连续相同签名达到阈值即中止
    let sig = lastSignature
    let count = sameCount
    let loopDetected = false
    let loopToolName = ''

    while (cursor < calls.length) {
      if (signal.aborted) break

      // 取出一段「连续的只读工具」，遇到写类就断开
      const segment: number[] = []
      while (cursor < calls.length) {
        const call = calls[cursor]!
        if (!this.isParallelizable(call.function.name)) break
        segment.push(cursor)
        cursor++
      }

      if (segment.length === 0) {
        // 当前是写类工具：串行执行单个
        const idx = cursor
        const call = calls[idx]!

        const verdict = this.checkLoop(call, sig, count)
        sig = verdict.signature
        count = verdict.count
        if (verdict.loop) {
          loopDetected = true
          loopToolName = call.function.name
          break
        }

        outputs[idx] = await this.executeToolCall(call, signal, approvedAll)
        cursor++
        continue
      }

      // 段内并发；段内每个调用仍要做死循环检测（按顺序判）
      for (const idx of segment) {
        const call = calls[idx]!
        const verdict = this.checkLoop(call, sig, count)
        sig = verdict.signature
        count = verdict.count
        if (verdict.loop) {
          loopDetected = true
          loopToolName = call.function.name
          break
        }
      }
      if (loopDetected) break

      const results = await Promise.all(
        segment.map((idx) => this.executeToolCall(calls[idx]!, signal, approvedAll)),
      )
      segment.forEach((idx, i) => {
        outputs[idx] = results[i]!
      })
    }

    return { outputs, lastSignature: sig, sameCount: count, loopDetected, loopToolName }
  }

  /** 死循环检测：连续相同签名计数 */
  private checkLoop(
    call: ToolCall,
    lastSignature: string | null,
    sameCount: number,
  ): { signature: string; count: number; loop: boolean } {
    const signature = `${call.function.name}:${call.function.arguments}`
    if (signature === lastSignature) {
      const next = sameCount + 1
      return { signature, count: next, loop: next >= LOOP_THRESHOLD }
    }
    return { signature, count: 0, loop: false }
  }

  /** 该工具是否允许与其他工具并发执行 */
  private isParallelizable(name: string): boolean {
    // 动态工具（MCP）可能改外部系统状态，一律串行，不做并发推断
    if (!getToolMeta(name)) return false
    return getToolMeta(name)?.parallelizable === true
  }

  /** 执行单个工具调用，返回给模型的文本与多模态附件 */
  private async executeToolCall(
    call: ToolCall,
    signal: AbortSignal,
    approvedAll: Set<string>,
  ): Promise<ToolExecutionOutcome> {
    const toolName = call.function.name

    let args: Record<string, unknown>
    try {
      args = JSON.parse(call.function.arguments) as Record<string, unknown>
    } catch {
      return { output: `参数解析失败：arguments 不是合法 JSON。请检查转义后重试。` }
    }

    // 审批判定
    const risk = this.resolveRisk(toolName, args)
    if (!approvedAll.has(toolName) && needsApproval(this.approvalMode, risk)) {
      const decision = await this.requestApproval(toolName, args, risk, signal)
      if (decision === 'reject') {
        return { output: '用户拒绝执行该操作。请换一种方式或询问用户意见。' }
      }
      if (decision === 'approve_all') {
        approvedAll.add(toolName)
      }
    }

    /*
     * ask_user：阻塞式向用户提问。
     *
     * 不走 toolExecutor——它不是文件/命令类操作，没有平台实现可言，
     * 唯一的实现就是「弹个卡片等用户填」。因此直接在运行时里处理，
     * 与审批走同一条事件通道。
     */
    if (toolName === 'ask_user') {
      return { output: await this.handleAskUser(args, signal) }
    }

    /*
     * call_agent：委派子任务给独立上下文的子代理。
     *
     * 同样不走 toolExecutor——子代理是「再起一个 AgentRuntime」，
     * 属于运行时能力而非平台能力。运行器由调用方注入（各端决定用什么
     * 模型、哪些工具、多少预算）。
     *
     * 禁止递归：子代理不能再开子代理。否则 token 消耗指数级增长，
     * 且结论层层转述后信息损失严重。
     */
    if (toolName === 'call_agent') {
      /*
       * 子代理自身有 budget 熔断（步数/时长/token），但外层仍要兜一层：
       * 子代理的 time 预算按「累计耗时」算，若它卡在某个 await 上不推进，
       * 累计计时不会触发。这里用 registry 声明的 timeoutMs 做硬超时。
       */
      return {
        output: await this.withTimeout(
          this.handleCallAgent(args, signal),
          getToolMeta(toolName)?.timeoutMs ?? MCP_TOOL_TIMEOUT_MS,
          toolName,
        ),
      }
    }

    // 执行（带超时兜底）
    const start = Date.now()
    this.config.events?.onToolStart?.(toolName, args)

    try {
      const result = await this.withTimeout(
        this.config.toolExecutor.execute(toolName, args, {
          projectRoot: this.config.projectRoot,
          signal,
        }),
        // 动态工具（MCP）调用常涉及远端网络，给更宽的默认超时
        getToolMeta(toolName)?.timeoutMs ??
          (getToolMeta(toolName) ? this.defaultToolTimeoutMs : MCP_TOOL_TIMEOUT_MS),
        toolName,
      )
      this.config.events?.onToolEnd?.(toolName, result, Date.now() - start)

      const output = result.success
        ? result.output
        : `执行失败${result.errorCode ? `[${result.errorCode}]` : ''}: ${result.output}`
      return result.images?.length ? { output, images: result.images } : { output }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      const result = { success: false, output: message, errorCode: 'TOOL_EXECUTION_FAILED' }
      this.config.events?.onToolEnd?.(toolName, result, Date.now() - start)
      return { output: `执行失败: ${message}` }
    }
  }

  /**
   * 给工具执行加超时。
   *
   * 为什么必须做在工具层：主进程的 shell 有自己的超时，但那是命令层的；
   * 一个卡住的工具（比如网络请求无响应、大目录遍历）会让整轮任务挂死，
   * 用户只能强杀窗口。这里用 race 兜底，超时后返回可读错误让模型自己决定
   * 是否重试，而不是让任务永久停住。
   *
   * 注意：超时不会真正中止底层操作（AbortSignal 未传给 executor），
   * 但至少模型能拿到反馈继续推进；底层残留由各自的超时机制收尾。
   */
  private async withTimeout<T>(promise: Promise<T>, timeoutMs: number, toolName: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`工具 ${toolName} 执行超时（${Math.round(timeoutMs / 1000)}s）`))
      }, timeoutMs)
    })
    try {
      return await Promise.race([promise, timeout])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  /**
   * 处理 ask_user：把问题交给 UI，等用户回答后把答案作为工具结果回传。
   *
   * 三种情况都要给模型明确、可行动的反馈，不能让它干等：
   * - 有回调 + 用户作答 → 原样回传答案
   * - 有回调 + 用户取消 → 告知「用户取消」，模型据此停止推进
   * - 无回调（如 CLI 场景）→ 告知「当前环境不支持提问」，让模型自己决策
   */
  private async handleAskUser(args: Record<string, unknown>, signal: AbortSignal): Promise<string> {
    const question = typeof args.question === 'string' ? args.question.trim() : ''
    if (!question) {
      return '提问失败：缺少 question 参数。'
    }
    const options = Array.isArray(args.options)
      ? args.options.filter((o): o is string => typeof o === 'string')
      : []

    const handler = this.config.events?.onAskUser
    if (!handler) {
      return '当前环境不支持向用户提问，请基于已有信息自行判断并继续；若确实无法推进，说明缺什么信息。'
    }

    // 与审批同理：用户点「停止生成」时不能卡在等回答上
    const result = await this.awaitWithAbort(handler({ question, options }), signal)
    if (result === null || result.cancelled) {
      return '用户取消了本次提问，未提供答案。请不要再重复提问，基于已有信息继续或结束任务。'
    }
    return result.answer || '用户未提供有效回答。'
  }

  /**
   * 处理 call_agent：起一个独立上下文的子代理，只把结论摘要带回主对话。
   *
   * 为什么值得单独做：长任务里主上下文的每条工具结果都会一直占着窗口，
   * 十几次 read_file 之后必然触发压缩，压缩就会丢信息。子代理把
   * 「读一堆文件」这个过程关在自己的窗口里，主对话只收一份摘要，
   * 上下文压力从 O(文件数) 降到 O(1)。
   *
   * 三道闸门（缺一不可）：
   * 1. 未注入 runner → 明确告知不可用，不让模型反复重试
   * 2. 自身是子代理 → 拒绝递归
   * 3. 参数非法 → 指出具体缺什么
   */
  private async handleCallAgent(args: Record<string, unknown>, signal: AbortSignal): Promise<string> {
    if (this.config.isSubAgent) {
      return '子代理不能再委派子代理（禁止递归）。请直接完成任务并输出结论。'
    }

    const runner = this.config.subAgentRunner
    if (!runner) {
      return '当前环境不支持子代理委派。请自己用现有工具完成任务。'
    }

    const task = typeof args.task === 'string' ? args.task.trim() : ''
    if (!task) {
      return '委派失败：缺少 task 参数（子任务描述）。'
    }

    const rawMode = typeof args.mode === 'string' ? args.mode : 'general'
    const mode: SubAgentMode =
      rawMode === 'research' || rawMode === 'refactor' || rawMode === 'general' ? rawMode : 'general'
    const context = typeof args.context === 'string' ? args.context : undefined

    this.config.events?.onToolStart?.('call_agent', { task, mode })
    const started = Date.now()

    try {
      const report = await runner.run({
        task,
        mode,
        projectRoot: this.config.projectRoot,
        signal,
        ...(context ? { context } : {}),
      })

      this.config.events?.onToolEnd?.(
        'call_agent',
        { success: true, output: report.conclusion },
        Date.now() - started,
      )
      return this.formatSubAgentReport(report)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      this.config.events?.onToolEnd?.(
        'call_agent',
        { success: false, output: message, errorCode: 'SUBAGENT_FAILED' },
        Date.now() - started,
      )
      return `子代理执行失败：${message}`
    }
  }

  /** 把子代理报告整理成主代理易读的形式 */
  private formatSubAgentReport(report: SubAgentReport): string {
    const parts: string[] = [report.conclusion]

    if (report.stoppedBy) {
      const why =
        report.stoppedBy === 'steps'
          ? '步数上限'
          : report.stoppedBy === 'time'
            ? '时间上限'
            : 'token 上限'
      parts.push(`\n[注意] 子代理因${why}提前终止，结论可能不完整。`)
    }

    if (report.filesTouched.length > 0) {
      const shown = report.filesTouched.slice(0, 15)
      const more = report.filesTouched.length - shown.length
      parts.push(
        `\n[引用文件] ${shown.join('、')}${more > 0 ? ` 等 ${report.filesTouched.length} 个` : ''}`,
      )
    }

    if (report.steps.length > 0) {
      const ok = report.steps.filter((s) => s.success).length
      parts.push(`\n[执行] ${report.steps.length} 步工具调用（${ok} 成功）`)
    }

    return parts.join('')
  }

  /** 解析工具风险等级：run_command 需按命令内容细分 */
  private resolveRisk(toolName: string, args: Record<string, unknown>) {
    if (toolName === 'run_command' && typeof args.command === 'string') {
      return classifyCommand(args.command)
    }
    return this.config.extraToolRisk?.(toolName) ?? getToolRisk(toolName)
  }

  /**
   * 等待用户交互（审批 / 提问），同时监听中止信号。
   *
   * 为什么不能直接 `await handler(...)`：
   * 审批卡片和提问卡片是**阻塞式**的——任务会一直停在那里等用户点按钮。
   * 若用户此时点「停止生成」，signal 已 abort，但 await 仍挂起，
   * 任务永远不结束，`pendingApproval` 也残留在界面上。
   *
   * 这里用 race 让 abort 立即胜出，返回 null 表示「被中止」。
   * 注意：handler 本身的 Promise 无法取消（UI 卡片仍会显示），
   * 但运行时已经不再等它，后续 resolve 会被丢弃，不会影响状态机。
   */
  private async awaitWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | null> {
    if (signal.aborted) return null

    let onAbort: (() => void) | undefined
    const aborted = new Promise<null>((resolve) => {
      onAbort = () => resolve(null)
      signal.addEventListener('abort', onAbort, { once: true })
    })

    try {
      return await Promise.race([promise, aborted])
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort)
    }
  }

  /** 请求用户审批（支持中止） */
  private async requestApproval(
    toolName: string,
    args: Record<string, unknown>,
    risk: ReturnType<typeof getToolRisk>,
    signal: AbortSignal,
  ): Promise<ApprovalDecision> {
    const handler = this.config.events?.onApprovalRequest
    // 没有审批回调时按拒绝处理（安全优先）
    if (!handler) return 'reject'

    const decision = await this.awaitWithAbort(
      handler({
        toolName,
        args,
        risk,
        reason: describeRisk(toolName, risk),
      }),
      signal,
    )

    // 被中止：按拒绝处理，让上层尽快结束这一轮
    return decision ?? 'reject'
  }

  /** 构造任务报告 */
  private buildReport(
    status: TaskReport['status'],
    content: string,
    iterations: number,
    usage: TokenUsage,
    toolCalls: number,
    reason?: string,
  ): TaskReport {
    return { status, content, iterations, usage, toolCalls, ...(reason ? { reason } : {}) }
  }
}
