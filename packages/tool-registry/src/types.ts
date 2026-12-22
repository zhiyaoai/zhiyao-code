/**
 * 工具系统的核心类型。
 *
 * 设计原则：schema 与执行分离。
 * - schema 定义在本包（跨端共享）
 * - 执行实现由各端注入（desktop 走 IPC，cli 走 node:fs）
 */

/** 工具执行结果 */
export interface ToolResult {
  success: boolean
  /** 返回给模型的文本输出 */
  output: string
  /** 结构化错误码，供模型识别与自纠 */
  errorCode?: string
  /**
   * 多模态附件（如 read_image 读到的图片）。
   *
   * 不能塞进 output：tool 消息在 OpenAI / Anthropic 协议里都只接受文本，
   * 图片必须由运行时另起一条 user 消息发送。这里只负责把数据带出去。
   */
  images?: Array<{ mimeType: string; data: string; path?: string }>
  /** 元数据（不发给模型，仅供 UI 展示） */
  meta?: Record<string, unknown>
}

/** 工具执行上下文 */
export interface ToolContext {
  /** 项目根目录（绝对路径） */
  projectRoot: string
  /** 会话 id（用于 checkpoint 归属） */
  conversationId?: number
  /** 中止信号 */
  signal?: AbortSignal
}

/** 工具风险等级（决定审批策略） */
export type RiskLevel = 'safe' | 'modify' | 'dangerous'

/** 工具元信息（补充到 schema 之外） */
export interface ToolMeta {
  /** 风险等级 */
  risk: RiskLevel
  /** 超时（毫秒），默认 120000 */
  timeoutMs?: number
  /** 是否允许与其他工具并行执行 */
  parallelizable?: boolean
}

/** 注册项：schema + 元信息 */
export interface ToolEntry {
  definition: import('@zywork/protocol').ToolDefinition
  meta: ToolMeta
}

/** 工具执行器接口（由各端实现） */
export interface ToolExecutor {
  execute(name: string, args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult>
}

/** 文件系统适配器接口 */
export interface FileSystemAdapter {
  readFile(path: string): Promise<string>
  writeFile(path: string, content: string): Promise<void>
  exists(path: string): Promise<boolean>
  list(dir: string): Promise<DirEntry[]>
  delete(path: string): Promise<void>
}

/** 目录项 */
export interface DirEntry {
  name: string
  type: 'file' | 'dir'
  size: number
}

/** 命令执行适配器接口 */
export interface ShellAdapter {
  run(command: string, cwd: string, timeoutMs?: number): Promise<ShellResult>
}

/** 命令执行结果 */
export interface ShellResult {
  success: boolean
  stdout: string
  stderr: string
  exitCode: number
}
