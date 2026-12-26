/**
 * Agent Core 的类型定义。
 *
 * 核心约束：本包零平台依赖（不 import React / Electron / node:fs）。
 * 所有外部能力通过接口注入，由各端提供实现。
 */

import type { ChatMessage, StreamEvent, TokenUsage, ToolDefinition } from '@zhiyao/protocol'
import type { RiskLevel, ToolResult } from '@zhiyao/tool-registry'

import type { CompressionPrefs } from './compression.js'

/** 模型客户端：发起流式对话 */
export interface ModelClient {
  /**
   * 发起流式请求。
   * @param messages 完整消息列表（含 system）
   * @param tools 工具 schema
   * @param signal 中止信号
   */
  streamChat(params: {
    messages: ChatMessage[]
    tools: ToolDefinition[]
    signal: AbortSignal
  }): AsyncIterable<StreamEvent>
}

/** 工具执行器（由各端实现，可复用 tool-registry 的接口定义） */
export interface RuntimeToolExecutor {
  execute(
    name: string,
    args: Record<string, unknown>,
    ctx: { projectRoot: string; signal: AbortSignal },
  ): Promise<ToolResult>
}

/** 审批请求 */
export interface ApprovalRequest {
  toolName: string
  args: Record<string, unknown>
  risk: RiskLevel
  /** 人类可读的风险说明 */
  reason: string
}

/** 审批决策 */
export type ApprovalDecision = 'approve' | 'reject' | 'approve_all'

/** 向用户提问的请求 */
export interface AskUserRequest {
  question: string
  /** 可选项，空数组表示让用户自由输入 */
  options: string[]
}

/** 用户对提问的回答 */
export interface AskUserAnswer {
  /** 用户选择或输入的文本 */
  answer: string
  /** 用户是否取消（取消时 answer 为空） */
  cancelled?: boolean
}

/** 任务报告（任务级交付的载体） */
export interface TaskReport {
  status: 'completed' | 'failed' | 'aborted' | 'max_iterations'
  /** 最终文本输出 */
  content: string
  /** 总迭代次数 */
  iterations: number
  /** Token 用量 */
  usage: TokenUsage
  /** 工具调用次数 */
  toolCalls: number
  /** 失败原因（status 非 completed 时） */
  reason?: string
}

/** 事件回调（UI 消费） */
export interface AgentEvents {
  onMessageUpdate?(message: ChatMessage): void
  onTextDelta?(delta: string): void
  onThinkingDelta?(delta: string): void
  onToolStart?(name: string, args: Record<string, unknown>): void
  onToolEnd?(name: string, result: ToolResult, durationMs: number): void
  onApprovalRequest?(req: ApprovalRequest): Promise<ApprovalDecision>
  /**
   * 向用户提问（对应 ask_user 工具）。
   *
   * 与审批的区别：审批是「要不要执行这个操作」（安全闸门），
   * 提问是「需求不明确，需要用户给信息」（信息补充）。
   * 两者都是阻塞式交互，但没有回调时行为不同：
   * 审批缺回调按拒绝处理（安全优先），提问缺回调按「无法提问」返回，
   * 让模型自己决定是继续还是放弃。
   */
  onAskUser?(req: AskUserRequest): Promise<AskUserAnswer>
  /**
   * 任务累计用量（每轮累加后的总量）。
   *
   * 只用于计费统计与「本任务共花了多少」的展示。
   * **不要用它计算上下文使用率**——每轮都重发完整上下文，
   * 累计值 ≈ 轮数 × 上下文大小，跟窗口占用无关。
   */
  onUsage?(usage: TokenUsage): void
  /**
   * 本轮用量（**不累加**），即当前上下文的真实大小。
   *
   * `usage.input` 是上游返回的 prompt_tokens，精确反映「这一轮发给
   * 模型的上下文有多大」。上下文使用率 = usage.input / contextWindow。
   */
  onTurnUsage?(usage: TokenUsage, contextWindow: number): void
  /** 压缩发生（自动或手动） */
  onCompressed?(info: CompressionInfo): void
  onError?(error: Error): void
}

/** 一次压缩的统计信息 */
export interface CompressionInfo {
  /** 被丢弃的消息条数 */
  droppedCount: number
  /** 压缩前上下文 token 估算 */
  beforeTokens: number
  /** 压缩后上下文 token 估算 */
  afterTokens: number
  /** 触发方式：自动（超窗）/ 手动（用户点按钮） */
  reason: 'auto' | 'manual'
}

/** 审批模式 */
export type ApprovalMode = 'manual' | 'auto' | 'full'

// ==================== 子代理 ====================

/** 子代理类型（决定可用工具集） */
export type SubAgentMode = 'research' | 'refactor' | 'general'

/** 子代理执行请求 */
export interface SubAgentRequest {
  /** 子任务描述（必须自包含：子代理看不到主对话） */
  task: string
  /** 子代理类型 */
  mode: SubAgentMode
  /** 项目根目录 */
  projectRoot: string
  /** 中止信号（主任务停止时联动） */
  signal: AbortSignal
  /** 附加上下文（可选，主代理整理的前序决策摘要） */
  context?: string
}

/** 子代理的一步工具调用记录 */
export interface SubAgentStep {
  tool: string
  /** 目标（文件路径/关键词等，便于阅读） */
  target: string
  success: boolean
  /** 结果摘要（截断） */
  summary: string
}

/** 子代理执行报告（回传给主代理） */
export interface SubAgentReport {
  /** 结论文本（结构化摘要，非工具结果原文） */
  conclusion: string
  /** 工具调用轨迹 */
  steps: SubAgentStep[]
  /** 引用过的文件路径 */
  filesTouched: string[]
  /** 熔断原因（正常完成为 null） */
  stoppedBy: 'steps' | 'time' | null
  /** 消耗 token（估算） */
  tokensUsed: number
}

/**
 * 子代理运行器（由各端注入）。
 *
 * 为什么不放在 agent-core 内部直接实现：
 * 子代理需要 ModelClient 与 ToolExecutor，而这两者由平台注入；
 * agent-core 只定义契约，具体怎么起一个子代理（用什么模型、
 * 哪些工具、多少预算）由调用方决定。
 */
export interface SubAgentRunner {
  run(request: SubAgentRequest): Promise<SubAgentReport>
}

/** 运行时配置 */
export interface AgentRuntimeConfig {
  modelClient: ModelClient
  toolExecutor: RuntimeToolExecutor
  events?: AgentEvents
  /** 系统提示词（稳定前缀） */
  systemPrompt: string
  /** 项目根目录 */
  projectRoot: string
  /** 审批模式 */
  approvalMode?: ApprovalMode
  /** 最大迭代次数，默认 200 */
  maxIterations?: number
  /**
   * 模型上下文窗口（token），默认 128_000。
   *
   * 这是压缩触发与「上下文使用率」的分母。来自模型配置（后台可改），
   * 不是写死的常量——不同模型窗口差别很大（8K ~ 1M）。
   */
  contextWindow?: number
  /**
   * 压缩偏好（用户在 UI 里可调）。
   *
   * 自动压缩与手动压缩共用这套设置；不传则用默认值
   * （保留最近 12 条、工具结果保留最近的、保留图片）。
   */
  compression?: CompressionPrefs
  /**
   * 工具默认超时（毫秒），默认 120_000。
   *
   * 单个工具可在 tool-registry 的 meta.timeoutMs 里覆盖。
   * 这里保留全局默认，一是给未声明的工具兜底，二是让测试能压低到
   * 毫秒级验证超时行为（否则要真等 2 分钟）。
   */
  toolTimeoutMs?: number
  /** 工具白名单，为空表示全部 */
  allowedTools?: readonly string[]
  /**
   * 子代理运行器。
   *
   * 不注入时 call_agent 工具会返回「当前环境不支持委派」，
   * 而不是让模型调用一个永远失败的工具。
   */
  subAgentRunner?: SubAgentRunner
  /**
   * 当前运行时是否本身是子代理。
   *
   * 用于禁止递归委派——子代理再开子代理会让 token 消耗呈指数级，
   * 而且结论层层转述后信息损失严重。Trae 也明确禁止子代理再开子代理。
   */
  isSubAgent?: boolean
  /**
   * 额外的工具 schema（MCP 等动态工具）。
   *
   * 这些工具不在 tool-registry 里静态声明——MCP 服务器的工具是运行时
   * 连上才知道的。它们与本端工具走同一个 toolExecutor，区别只在
   * schema 来源和风险等级判定。
   */
  extraTools?: ToolDefinition[]
  /**
   * 动态工具的风险等级查询。
   *
   * 静态工具的风险写在 registry 里；动态工具没有 registry 条目，
   * 若不提供，getToolRisk 会把它们按 dangerous 处理（每次都弹审批）。
   * MCP 工具统一按 modify 处理：它们能改外部系统状态，但不是本机
   * 文件操作，没必要按最严格档位拦截。
   */
  extraToolRisk?: (name: string) => RiskLevel | undefined
}
