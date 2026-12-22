/**
 * 对话与消息的领域类型。
 *
 * 这些类型是跨端共享的真相源：agent-core、desktop、cli、server 全部引用此处，
 * 禁止在各端重复定义。
 */

/** 消息角色 */
export type MessageRole = 'system' | 'user' | 'assistant' | 'tool'

/** 工具调用（OpenAI function calling 格式） */
export interface ToolCall {
  id: string
  type: 'function'
  function: {
    name: string
    /** JSON 字符串，需由调用方解析 */
    arguments: string
  }
}

/** 工具定义（OpenAI function calling schema） */
export interface ToolDefinition {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: Record<string, unknown>
  }
}

/**
 * 图片附件（多模态输入）。
 *
 * 为什么不把 content 改成 `string | ContentPart[]`：
 * 那会让压缩、摘要、用量估算、历史回放等所有消费方都要处理联合类型，
 * 而图片在对话里永远是「附带在一条消息上的附件」这一种形态。
 * 用并列字段表达，纯文本链路一行都不用改。
 */
export interface ImageAttachment {
  /** MIME 类型，如 image/png */
  mimeType: string
  /** base64 编码的图片数据（不含 data: 前缀） */
  data: string
  /** 来源路径（仅用于 UI 展示与排错） */
  path?: string
}

/** 对话消息 */
export interface ChatMessage {
  role: MessageRole
  content: string | null
  /** 多模态附件：与 content 并列，由各协议适配器转成对应格式 */
  images?: ImageAttachment[]
  tool_calls?: ToolCall[]
  tool_call_id?: string
  name?: string
  /**
   * 运行时注入的合成消息（非用户真实输入）。
   *
   * 某些协议要求把「工具产出的图片」单独包成一条 user 消息发送
   * （tool 消息只接受文本），运行时会自己 push 一条。这类消息
   * **必须打上此标记**，否则：
   * - 落盘后回放时会被渲染成一条用户气泡（用户会看到自己没说过的话）
   * - 每次续聊都会重复注入，污染上下文
   *
   * 消费方约定：持久化时丢弃、UI 渲染时跳过、回放时不重发。
   */
  synthetic?: boolean
}

/** Token 用量 */
export interface TokenUsage {
  input: number
  output: number
  /** 缓存命中的输入 token（用于计费折算） */
  cached: number
}

/** 流式事件类型 */
export type StreamEventType =
  | 'start'
  | 'text'
  | 'thinking'
  | 'tool_call'
  | 'usage'
  | 'error'
  | 'done'
  | 'keepalive'

/** 流式事件 */
export interface StreamEvent {
  type: StreamEventType
  /** start 事件：会话与消息 id */
  conversation_id?: number
  message_id?: number
  /** text / thinking 事件 */
  delta?: string
  /** tool_call 事件 */
  tool_call?: ToolCall
  /** usage 事件 */
  usage?: TokenUsage
  /** error 事件 */
  error?: string
  error_code?: string
  /** done 事件 */
  finish_reason?: 'stop' | 'length' | 'tool_calls' | 'aborted'
}

/** 流式对话请求 */
export interface ChatRequest {
  conversation_id?: number | null
  model_id: number
  messages: ChatMessage[]
  tools?: ToolDefinition[]
  tool_choice?: 'auto' | 'none' | 'required'
  temperature?: number
  enable_thinking?: boolean
  save?: boolean
}
