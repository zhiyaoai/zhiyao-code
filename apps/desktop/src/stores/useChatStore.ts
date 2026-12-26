/**
 * 对话状态与 Agent 运行时接线。
 *
 * 职责边界（docs/06-前端规范.md §4.2）：
 * - 本 store 只管理 UI 状态（消息、流式标记、审批队列）
 * - Agent 逻辑在 @zhiyao/agent-core，通过事件回调驱动状态更新
 */

import { create } from 'zustand'

import { Toast } from '@/semi'

import {
  AgentRuntime,
  createSubAgentRunner,
  type ApprovalDecision,
  type ApprovalRequest,
  type AskUserAnswer,
  type AskUserRequest,
  type CompressionInfo,
  type ModelClient,
} from '@zhiyao/agent-core'
import type { ChatMessage, ImageAttachment, ToolDefinition } from '@zhiyao/protocol'

import { DesktopToolExecutor } from '@/adapters/desktopToolExecutor'
import { DirectModelClient } from '@/adapters/directModelClient'
import { HttpModelClient } from '@/adapters/httpModelClient'
import { getApiBase, webSearch } from '@/lib/apiClient'
import { cutHistoryBeforeUser, restoreMessages, snapshotHistory, toUiMessages } from '@/lib/conversationHistory'
import { callMcpTool, loadMcpTools } from '@/lib/mcp'
import { buildProjectContext } from '@/lib/projectContext'
import {
  buildSkillManifest,
  filterEnabled,
  loadDisabledSkills,
  loadSkills,
} from '@/lib/skills'
import { buildDeliveryReport, formatDeliveryReport, type DeliveryReport } from '@/lib/taskDelivery'
import { buildTaskHunks, countDiffLines, newTaskId, pushTask } from '@/lib/taskSync'
import { useApprovalStore } from '@/stores/useApprovalStore'
import { useAuthStore } from '@/stores/useAuthStore'
import { useCheckpointStore } from '@/stores/useCheckpointStore'
import { useCompressionStore } from '@/stores/useCompressionStore'
import { useCustomModelStore, type CustomModel } from '@/stores/useCustomModelStore'
import { useLayoutStore } from '@/stores/useLayoutStore'
import { useTerminalStore } from '@/stores/useTerminalStore'
import { useWorkspaceStore } from '@/stores/useWorkspaceStore'

/** 上下文占用（输入区使用率展示用） */
export interface ContextUsage {
  /** 当前上下文 token 数 */
  tokens: number
  /** 模型上下文窗口 */
  window: number
  /** 数据来源：real=上游真实 usage；estimate=本地估算（首轮兜底） */
  source: 'real' | 'estimate'
}

/**
 * 助手消息的内容块。
 *
 * 为什么不用「一段文本 + 一个工具数组」：
 * Agent 的执行是**有序**的——先说一句话、再读文件、再改文件、再说结论。
 * 把工具都堆在文本后面会丢失这个顺序，用户看到的是「一坨操作」而不是
 * 「它先做了什么、然后做了什么」（参考图 1 的时间线正是按顺序展开的）。
 *
 * 因此助手消息改为 blocks 时间线，每个块记录自己在时间轴上的位置。
 */
export type MessageBlock =
  | { kind: 'text'; id: string; text: string }
  | { kind: 'thinking'; id: string; text: string }
  | { kind: 'tool'; id: string; tool: UiToolCall }
  | { kind: 'todos'; id: string; todos: UiTodo[] }

/** 任务进度条目（对应 todo_write 工具） */
export interface UiTodo {
  id: string
  content: string
  status: 'pending' | 'in_progress' | 'completed'
}

/** 待插入输入框的文本 */
export interface PendingInsert {
  text: string
  /** append=追加到草稿后；replace=替换草稿（撤回回填用） */
  mode: PendingInsertMode
}

export type PendingInsertMode = 'append' | 'replace'

/** 对话消息（UI 形态，比协议消息多 UI 字段） */
export interface UiMessage {
  id: string
  role: 'user' | 'assistant' | 'system'
  /** 纯文本内容（用户消息与历史回放用；助手消息以 blocks 为准） */
  content: string
  thinking?: string
  /** 正在流式输出 */
  streaming?: boolean
  /**
   * 助手消息的有序内容块。
   *
   * 与 content / tools 的关系：assistant 消息以 blocks 为唯一事实来源；
   * content 与 tools 保留是为了兼容历史会话回放（只有纯文本）。
   */
  blocks?: MessageBlock[]
  /** 关联的工具调用记录（由 blocks 派生，供统计使用） */
  tools?: UiToolCall[]
  error?: string
  /** 任务级交付报告（仅最后一条助手消息带） */
  delivery?: DeliveryReport
  /** 本轮任务产生的文件变更（用于对话内嵌审查卡片） */
  changes?: MessageChanges
  /**
   * 用户消息附带的多模态图片。
   *
   * 只存元信息 + base64，由气泡渲染成缩略图。
   * 与 ChatMessage.images 同构，发送时直接透传给运行时。
   */
  images?: ImageAttachment[]
}

/** 一轮任务的文件变更摘要（内嵌在对话流里） */
export interface MessageChanges {
  /** 变更文件列表（相对路径 + 操作类型） */
  files: Array<{ path: string; op: 'add' | 'mod' | 'del' }>
  /** 关联的 checkpoint id，用于「全部撤销」 */
  checkpointId: string
  /** 本轮总新增行数（用于卡片右上角 +N） */
  additions: number
  /** 本轮总删除行数（用于卡片右上角 -N） */
  deletions: number
  /** 用户已处理（撤销或保留）后置为 true，卡片折叠为一行 */
  resolved?: 'kept' | 'reverted'
}

/** 工具调用记录 */
export interface UiToolCall {
  id: string
  name: string
  args: string
  status: 'running' | 'success' | 'failed'
  output?: string
  durationMs?: number
  /**
   * 工具产生的图片（browser_take_screenshot / read_image）。
   *
   * 必须和 output 分开存：output 是给模型看的文本，图片是给用户看的
   * 视觉结果。之前只存 output，导致 AI 截图后用户什么都看不到——
   * 截图工具的输出只有一句「已截取当前页面。」，图在 images 里被丢了。
   *
   * 只存在内存里，不进会话持久化（base64 会让本地会话文件暴涨）。
   * 历史会话回放时没有图片，属于可接受的降级。
   */
  images?: Array<{ mimeType: string; data: string; path?: string }>
}

/** 待审批请求（UI 展示用） */
export interface PendingApproval {
  request: ApprovalRequest
  resolve: (decision: ApprovalDecision) => void
}

/** 待回答的用户提问（UI 展示用） */
export interface PendingQuestion {
  request: AskUserRequest
  resolve: (answer: AskUserAnswer) => void
}

interface ChatState {
  messages: UiMessage[]
  running: boolean
  error: string | null
  pendingApproval: PendingApproval | null
  /** 模型正在等待用户回答的问题（ask_user 工具） */
  pendingQuestion: PendingQuestion | null
  /** 当前使用的模型 id（平台模型；与 customModelId 二选一） */
  modelId: number | null
  /**
   * 当前使用的自定义模型 id（BYOK 直连）。
   *
   * 与 modelId 互斥：选了自定义模型就不走后端，因此不需要平台模型 id。
   * 用独立字段而不是负数 id，是为了让「平台模型」与「自定义模型」
   * 在类型层面就分得清，避免把字符串 id 传进后端接口。
   */
  customModelId: string | null
  /**
   * 当前会话的本地存储 key（`s_<服务端id>` 或 `l_<时间戳>`）。
   *
   * 与 conversationId 的关系：conversationId 是**服务端**会话 id，
   * 只有平台模型才有；BYOK 直连上游，永远拿不到。本地落盘用 key，
   * 这样两类会话都能保存历史。
   */
  conversationKey: string | null
  /** 当前会话 id（服务端；空表示尚未建立或 BYOK 会话） */
  conversationId: number | null
  /** 正在加载历史会话 */
  loadingHistory: boolean
  /**
   * 本轮上下文占用（用于输入区使用率圆环与气泡）。
   *
   * 数据来源优先级：
   * 1. 运行时每轮上报的 onTurnUsage（上游真实 prompt_tokens，精确）
   * 2. 首轮回复前的本地估算（chars → token 粗略换算）
   *
   * 口径是「本轮上下文大小」，不是累计——累计值是账单，跟窗口无关。
   */
  contextUsage: ContextUsage
  /**
   * 当前模型的上下文窗口（token）。
   *
   * 由 ModelSelector 在模型列表加载/切换时写入（平台模型取后台配置，
   * 自定义模型取用户填的值）。运行时创建时用它做压缩分母。
   */
  modelWindow: number
  /** 设置当前模型窗口 */
  setModelWindow: (window: number) => void
  /**
   * 当前模型的工具调用轮数上限。
   *
   * 由 ModelSelector 写入（平台模型取后台配置，自定义模型取用户填的值）。
   * 运行时创建时传给 AgentRuntime；缺省 200（与 agent-core 默认值一致）。
   */
  modelMaxIterations: number
  /** 设置工具调用轮数上限 */
  setModelMaxIterations: (iterations: number) => void
  /**
   * 当前模型选中的思考强度值（null 表示不发送该参数）。
   *
   * 可选值来自模型配置（后台填写的 thinking_values），默认取第一个。
   * 之所以先不做独立选择器：多数模型只有一个推荐档位，
   * 配了就生效比让用户每次再点一次更省事；后续需要多档切换时
   * 只需在本字段上加 UI，链路不用动。
   */
  modelThinkingValue: string | null
  /** 设置思考强度取值 */
  setModelThinkingValue: (value: string | null) => void
  /** 压缩记录（最近一次压缩的统计，供气泡展示） */
  lastCompression: CompressionInfo | null
  /** 更新上下文占用（运行时事件或本地估算） */
  setContextUsage: (usage: ContextUsage) => void
  /**
   * 手动压缩当前上下文。
   *
   * 只在有活跃运行时（即本会话已跑过对话）时可用；
   * 压缩结果会进缓存，下一轮自动生效。
   */
  compactContext: () => void
  /**
   * 待插入输入框的文本（由文件树「添加到对话」等外部动作写入）。
   *
   * 为什么放 store 而不是用事件总线：ChatPanel 的输入框是局部 state，
   * 外部组件（文件树）无法直接改它。用一个「待消费」字段做单向指令，
   * ChatPanel 消费后立即清空，语义清晰且不引入额外依赖。
   *
   * mode：
   * - append：追加到现有草稿后（文件树「添加到对话」，不打断用户已写的内容）
   * - replace：直接替换草稿（撤回后回填原文，语义是「接着改这条」）
   */
  pendingInsert: PendingInsert | null

  setModelId: (id: number) => void
  /** 选择自定义模型（会清空平台模型选择） */
  setCustomModelId: (id: string | null) => void
  /** 请求把一段文本插入对话输入框（ChatPanel 消费后清空） */
  insertToInput: (text: string, mode?: PendingInsertMode) => void
  /** 取出并清空待插入文本 */
  takePendingInsert: () => PendingInsert | null
  send: (input: string, images?: ImageAttachment[]) => Promise<void>
  abort: () => void
  resolveApproval: (decision: ApprovalDecision) => void
  /** 回答模型提出的问题（ask_user） */
  answerQuestion: (answer: string, cancelled?: boolean) => void
  /** 标记某条消息的文件变更已处理（保留 / 撤销） */
  resolveChanges: (messageId: string, resolved: 'kept' | 'reverted') => void
  clear: () => void
  /** 载入某个历史会话（替换当前消息与 Agent 上下文） */
  loadConversation: (key: string) => Promise<void>
  /**
   * 回滚到某条用户消息，并**同步截断 Agent 上下文**。
   *
   * 语义对齐 ChatGPT / Claude 的「撤回并重新编辑」：
   * - 删除这条消息**及其之后**的全部对话
   * - 原文回填到输入框，用户改完重发
   * - AI 已修改的文件**不回滚**（代码留在工作区，避免误删用户手改内容）
   * - 在对话流里插一条系统提示，说明撤回了多少条
   *
   * 与「消息导航」的区别：导航只滚动视图，不动数据。
   *
   * 必须同时重置 runtime.history：否则下一轮模型仍能"看到"被删掉的
   * 后续对话，表现为前后矛盾。
   */
  rewindTo: (messageId: string) => void
}

/**
 * 把消息链截断到「第 ordinal 条真实用户消息之前」。
 *
 * 撤回（rewindTo）用它同步截断 runtime.history，保证模型看到的上下文
 * 与界面一致。
 *
 * 按序号而不是按内容匹配：用户可能重复发同一句话，按内容从后往前找
 * 会命中错误的轮次。synthetic 的 user 消息是运行时合成的（图片载体 /
 * 步数提醒），UI 里不存在，必须跳过，否则序号会错位。
 *
 * 找不到（历史与界面不一致）返回 null，由调用方走兜底重建。
 */

/** 生成消息 id */
function newId(): string {
  return `msg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
}

/** 桌面端已实现的工具（其余工具不下发给模型，避免调用失败） */
const DESKTOP_TOOLS: readonly string[] = [
  'read_file',
  /*
   * read_image：读界面截图 / 设计稿 / 报错截图。
   * 图片不能走 read_file（遇 NUL 直接拒），单独一个工具，
   * 由运行时在 tool 消息之后补一条 user 消息承载。
   */
  'read_image',
  'create_file',
  'edit_file',
  'delete_file',
  'list_directory',
  'diff_files',
  /*
   * 重命名与建目录：主进程 IPC 早已实现，此前执行器没接线，
   * 模型改名只能 delete + create，会丢 git 历史。
   */
  'rename_file',
  'create_directory',
  'search_files',
  'search_codebase',
  'find_symbol',
  'run_command',
  'run_tests',
  /*
   * 联网检索：搜索出口在服务端（Key / IP 池 / 风控），
   * 抓取正文在主进程（渲染层有 CSP 限制）。
   */
  'web_search',
  'web_fetch',
  // 任务进度：模型用它维护待办清单，UI 渲染成「N/M 个任务已完成」卡片
  'todo_write',
  /*
   * ask_user：需求不明确时向用户提问。
   * 由 agent-core 直接处理（不走执行器），UI 渲染成提问卡片。
   */
  'ask_user',
  /*
   * call_agent：委派子任务给独立上下文的子代理。
   * 用于「读很多文件才够回答」或「批量改多文件」——把过程关在子代理窗口里，
   * 主对话只收摘要，避免长任务触发压缩丢信息。
   */
  'call_agent',
  /*
   * memory：用户长期记忆与规则。
   * 用户说「以后都用 TypeScript」这类偏好时，AI 应主动记下来。
   */
  'memory',
  /*
   * read_skill：按需读取技能全文。
   *
   * 系统提示只常驻技能的 name + description（便宜），
   * 模型判断相关时才读正文，避免几十份手册常驻上下文。
   */
  'read_skill',
  /*
   * 诊断：模型改完代码后自查类型错误 / lint。
   * 这是「改完能自己验证」的闭环，缺了它模型只能靠猜。
   */
  'get_errors',
  /*
   * Git 读写：主进程 IPC 早已实现，此前只是执行器没接线。
   * 下发后模型可以自己查看改动、暂存、提交，不必让用户手动操作。
   */
  'git_status',
  'git_diff',
  'git_stage',
  'git_commit',
  'git_branch',
  /*
   * 内置浏览器（20 个）。
   *
   * 这是「改完前端能自己看效果」的闭环：AI 改完代码 →
   * browser_navigate 打开本地页面 → snapshot 看结构 →
   * read_page 看控制台报错 → 修 → 再看。
   * 没有这组工具，前端改动只能靠用户手动验证。
   */
  'browser_navigate',
  'browser_navigate_back',
  'browser_snapshot',
  'browser_read_page',
  'browser_console_messages',
  'browser_network_requests',
  'browser_click',
  'browser_type',
  'browser_fill_form',
  'browser_select_option',
  'browser_hover',
  'browser_scroll',
  'browser_press_key',
  'browser_wait_for',
  'browser_evaluate',
  'browser_get_attribute',
  'browser_handle_dialog',
  'browser_upload_file',
  'browser_take_screenshot',
  'browser_tabs',
]

/** 当前运行的运行时实例（用于中止） */
let currentRuntime: AgentRuntime | null = null

/**
 * 当前轮次令牌。
 *
 * 为什么需要：中止后 `runtime.send()` 并不会立刻返回（它可能还在等
 * 网络响应或工具执行）。如果用户马上再发一条，旧 send 的 finally 会
 * 晚于新一轮开始执行，把 `activeAssistantId` 置空、把 `running` 置 false，
 * 导致新一轮的流式输出全部丢失。
 *
 * 每次 send 开始时生成新令牌，finally 里只有令牌仍是自己时才清理状态，
 * 这样旧轮次的收尾不会污染新轮次。
 */
let activeTurnToken: symbol | null = null

/**
 * 待注入的历史（冷启动时加载会话产生）。
 *
 * 场景：应用刚启动、还没发过消息，此时 cachedRuntime 为 null，
 * loadConversation 无处 restore。历史暂存在这里，等运行时被创建时注入，
 * 保证「界面显示的历史」与「模型看到的上下文」一致。
 */
let pendingRestore: ChatMessage[] | null = null

// ==================== 本地会话持久化 ====================

/**
 * 本地会话存储（Electron 主进程）。
 *
 * 为什么不放服务端：完整消息链包含工具结果（整份文件、命令输出），
 * 单个会话可达数十 MB。Trae 同样把完整链留在本地、服务端只收摘要。
 * 详见 shared/ipc.ts 的 CHAT_CHANNELS 注释。
 */
function chatStoreApi() {
  return window.desktopAPI?.chatStore ?? null
}

/** 生成 BYOK 会话的本地 key（不依赖服务端 id） */
function newLocalConversationKey(): string {
  return `l_${Date.now()}`
}

/** 把服务端会话 id 转成本地 key */
export function serverConversationKey(conversationId: number): string {
  return `s_${conversationId}`
}

/**
 * 从消息链里推断会话标题（取首条用户消息）。
 *
 * BYOK 会话没有服务端标题，历史列表里若全显示「未命名会话」就无法区分。
 */
function deriveTitle(messages: readonly ChatMessage[]): string {
  const firstUser = messages.find((m) => m.role === 'user' && (m.content ?? '').trim())
  const text = (firstUser?.content ?? '').replace(/\s+/g, ' ').trim()
  return text ? text.slice(0, 50) : '新会话'
}

/**
 * 写入本地会话（失败静默：持久化失败不应影响对话本身）。
 *
 * 收 history 数组而不是 runtime：撤回时运行时可能还没建（冷启动加载
 * 历史后直接撤回），此时只有内存里的截断结果可写。
 */
async function persistConversation(
  key: string | null,
  history: readonly ChatMessage[] | null,
): Promise<void> {
  const api = chatStoreApi()
  if (!api || !key || !history) return
  const messages = snapshotHistory(history)
  if (messages.length === 0) return
  await api
    .save({
      key,
      title: deriveTitle(history),
      messages,
      updatedAt: Date.now(),
    })
    .catch(() => undefined)
}

/**
 * 本轮任务的文件快照收集器。
 *
 * 同一次任务内对同一文件多次修改，只保留最早的原始内容
 * （回滚目标是「任务开始前」的状态）。
 */
let activeSnapshots: Map<string, string | null> = new Map()

/**
 * 持久化的 Agent 运行时。
 *
 * 必须跨轮复用，否则多轮对话会丢失上下文（每轮重建等于每轮从零开始）。
 * 项目根目录、模型或登录态变化时重建。
 */
let cachedRuntime: { runtime: AgentRuntime; key: string } | null = null

/** 生成运行时缓存键：任一要素变化都必须重建 */
function runtimeKey(
  /** 模型标识：平台模型是数字 id 的字符串，自定义模型是 `custom:<id>` */
  modelKey: string,
  projectRoot: string,
  token: string,
  approvalMode: string,
  contextText: string,
  extraToolNames: string,
  skillManifest: string,
): string {
  /*
   * 项目上下文参与缓存键，而不是只在创建时读一次。
   *
   * 原因：用户可能中途新建了 AGENTS.md 或改了目录结构，如果键里不含
   * 上下文，运行时不会重建，新规则永远进不去。用上下文的**长度 + 前缀哈希**
   * 而不是全文，避免键过长。
   */
  const ctxHash = contextText ? `${contextText.length}:${hashString(contextText)}` : '0'
  /*
   * MCP 工具集也参与键：用户在设置里增删了服务器或工具，
   * 复用的旧运行时仍持有旧 schema，模型就看不到新工具。
   */
  const toolsHash = extraToolNames ? hashString(extraToolNames) : '0'
  /*
   * 技能清单也参与键：用户在设置里启停技能、或新建了技能目录，
   * 复用的旧运行时仍持有旧提示词，模型看不到变化。
   */
  const skillsHash = skillManifest ? `${skillManifest.length}:${hashString(skillManifest)}` : '0'
  return `${modelKey}|${projectRoot}|${token}|${approvalMode}|${ctxHash}|${toolsHash}|${skillsHash}`
}

/** 简易字符串哈希（只用于缓存键，不需要抗碰撞） */
function hashString(text: string): number {
  let h = 0
  for (let i = 0; i < text.length; i++) {
    h = ((h << 5) - h + text.charCodeAt(i)) | 0
  }
  return h
}

export const useChatStore = create<ChatState>()((set, get) => ({
  messages: [],
  running: false,
  error: null,
  pendingApproval: null,
  pendingQuestion: null,
  modelId: null,
  customModelId: null,
  conversationKey: null,
  conversationId: null,
  loadingHistory: false,
  pendingInsert: null,
  // 未开聊时无上下文占用；窗口用默认值，开聊后由模型配置覆盖
  contextUsage: { tokens: 0, window: 128_000, source: 'estimate' },
  lastCompression: null,
  modelWindow: 128_000,
  modelMaxIterations: 200,
  modelThinkingValue: null,

  setModelId: (id) => set({ modelId: id, customModelId: null }),
  setCustomModelId: (id) => set({ customModelId: id, ...(id ? { modelId: null } : {}) }),

  setModelMaxIterations: (iterations) => set({ modelMaxIterations: iterations }),
  setModelThinkingValue: (value) => set({ modelThinkingValue: value }),

  setModelWindow: (window) =>
    set((s) => ({
      modelWindow: window,
      // 同步更新使用率的分母，避免切换模型后百分比失真
      contextUsage: { ...s.contextUsage, window },
    })),

  setContextUsage: (usage) => set({ contextUsage: usage }),

  compactContext: () => {
    /*
     * 用 cachedRuntime 而不是 currentRuntime：
     * currentRuntime 只在 send() 期间有值，send 结束就清空；
     * 而用户点「立即压缩」通常是在两轮对话之间，此时只剩缓存实例。
     */
    const runtime = cachedRuntime?.runtime
    if (!runtime) {
      Toast.error('当前会话还没有可压缩的上下文')
      return
    }
    const info = runtime.compactNow()
    if (info.droppedCount === 0) {
      Toast.info('上下文已经很短，无需压缩')
      return
    }
    set({
      lastCompression: {
        droppedCount: info.droppedCount,
        beforeTokens: info.beforeTokens,
        afterTokens: info.afterTokens,
        reason: 'manual',
      },
      // 手动压缩后立即刷新占用显示（不必等下一轮 usage）
      contextUsage: {
        ...get().contextUsage,
        tokens: info.afterTokens,
        source: 'estimate',
      },
    })
    Toast.success(
      `已压缩：丢弃 ${info.droppedCount} 条消息，${info.beforeTokens} → ${info.afterTokens} token`,
    )
  },

  insertToInput: (text, mode = 'append') => set({ pendingInsert: { text, mode } }),

  takePendingInsert: () => {
    const pending = get().pendingInsert
    if (pending !== null) set({ pendingInsert: null })
    return pending
  },

  send: async (input, images) => {
    const { modelId, customModelId, running } = get()
    if (running) return

    if (!modelId && !customModelId) {
      set({ error: '请先选择模型' })
      return
    }

    // 自定义模型需要解密 Key：解不开说明换了机器或系统加密不可用
    let customModel: CustomModel | null = null
    let customApiKey: string | null = null
    if (customModelId) {
      customModel = useCustomModelStore.getState().getModel(customModelId) ?? null
      if (!customModel) {
        set({ error: '自定义模型配置不存在，请重新添加' })
        return
      }
      customApiKey = await useCustomModelStore.getState().resolveApiKey(customModelId)
      if (!customApiKey) {
        set({ error: '无法读取自定义模型的 API Key（可能更换过设备或系统加密不可用）' })
        return
      }
    }

    const auth = useAuthStore.getState()
    const workspace = useWorkspaceStore.getState()

    /*
     * 平台模型需要登录态（走后端计费）；自定义模型直连上游，
     * 不经过后端，因此不强制登录——但项目目录是必需的。
     */
    if (!customModel && !auth.token) {
      set({ error: '请先登录' })
      return
    }
    if (!workspace.projectRoot) {
      set({ error: '请先打开一个项目文件夹' })
      return
    }
    const fsApi = window.desktopAPI?.fs
    const shellApi = window.desktopAPI?.shell
    if (!fsApi || !shellApi) {
      set({ error: '桌面 API 不可用（请在 Electron 中运行）' })
      return
    }

    /*
     * 确保有本地会话 key。
     *
     * 平台模型会在首轮 start 事件里拿到服务端 id，届时 key 会升级为
     * `s_<id>`；但 BYOK 永远没有服务端 id，必须在开聊前就分配本地 key，
     * 否则这一轮结束后无处落盘（历史面板读不到）。
     */
    if (!get().conversationKey) {
      set({ conversationKey: newLocalConversationKey() })
    }

    // 添加用户消息与空的助手消息
    const userMsg: UiMessage = {
      id: newId(),
      role: 'user',
      content: input,
      ...(images && images.length > 0 ? { images } : {}),
    }
    const assistantMsg: UiMessage = {
      id: newId(),
      role: 'assistant',
      content: '',
      streaming: true,
      blocks: [],
      tools: [],
    }
    const assistantId = assistantMsg.id

    // 生成本轮令牌：finally 里据此判断「我是不是当前轮次」
    const turnToken = Symbol('chat-turn')
    activeTurnToken = turnToken

    set({
      messages: [...get().messages, userMsg, assistantMsg],
      running: true,
      error: null,
    })

    /** 当前轮次的助手消息 id（运行时跨轮复用，事件回调需读最新值） */
    activeAssistantId = assistantId
    // 每轮重置快照收集器
    activeSnapshots = new Map()

    // 复用或重建运行时（跨轮保留上下文）
    /*
     * 项目上下文（结构 + 规则）只在「运行时首次创建」时读取一次。
     *
     * 为什么不在每轮都读：读盘 + 拼字符串是纯开销，而项目结构在一次
     * 对话里几乎不变。用缓存键（含 projectRoot）保证换项目时会重建。
     * 这里先构建，缓存命中时这次构建是白做的——但它是异步且很轻
     * （两个 list + 最多一个 readFile），比让 getOrCreateRuntime 变成
     * 异步要简单得多。
     */
    const projectContext = await buildProjectContext({
      projectRoot: workspace.projectRoot,
      fs: fsApi,
    }).catch(() => null)

    /*
     * MCP 工具在每轮前加载：配置可能刚被用户改过。
     * loadMcpTools 内部有配置指纹缓存，配置没变时不会重连。
     */
    const mcpTools = await loadMcpTools().catch(() => ({ tools: [], errors: [] }))
    if (mcpTools.errors.length > 0) {
      const detail = mcpTools.errors.map((e) => `${e.name}: ${e.error}`).join('；')
      set({ error: `MCP 服务器连接失败（${detail}）` })
    }

    /*
     * 技能清单同样每轮前刷新：用户可能在设置里新建/删除技能目录。
     * 只取 name + description 注入系统提示，正文由 read_skill 按需读取。
     */
    const skills = filterEnabled(
      await loadSkills(workspace.projectRoot).catch(() => []),
      loadDisabledSkills(),
    )
    const skillManifest = buildSkillManifest(skills)

    const key = runtimeKey(
      customModel ? `custom:${customModel.id}` : String(modelId),
      workspace.projectRoot,
      customModel ? 'byok' : (auth.token ?? ''),
      useApprovalStore.getState().mode,
      projectContext?.text ?? '',
      mcpTools.tools.map((t) => t.function.name).join(','),
      skillManifest,
    )

    const runtime = getOrCreateRuntime({
      key,
      modelId: customModel ? null : modelId,
      customModel,
      customApiKey,
      projectRoot: workspace.projectRoot,
      fsApi,
      shellApi,
      projectContext: projectContext?.text ?? '',
      skillManifest,
      extraTools: mcpTools.tools,
      // 上下文窗口：压缩触发与使用率展示的分母
      contextWindow: get().modelWindow,
      // 工具调用轮数：后台或用户配置的上限，缺省 200
      maxIterations: get().modelMaxIterations,
    })

    currentRuntime = runtime
    const startedAt = Date.now()

    try {
      const report = await runtime.send(input, images)

      const failedReason =
        report.status === 'completed'
          ? null
          : (report.reason ?? `任务未完成（${report.status}）`)
      patchActiveAssistant(set, {
        streaming: false,
        ...(failedReason ? { error: failedReason } : {}),
      })

      // 有文件被修改时创建 checkpoint，供用户 diff 审阅与回滚
      if (activeSnapshots.size > 0) {
        const files = Array.from(activeSnapshots.entries()).map(([path, content]) => ({
          path,
          content,
        }))
        const ckptId = useCheckpointStore
          .getState()
          .create(`AI 修改 ${files.length} 个文件`, files)

        /*
         * 把变更挂到这条助手消息上，渲染成对话流内嵌的「文件审查」卡片
         * （参考图 2）。files 里 content === null 表示新建。
         *
         * 注意：不再自动跳进 diff 审阅态——那会打断阅读对话流。
         * 用户点卡片上的「审阅」才进入，语义更清晰。
         */
        // 统计总增删行数（卡片右上角 +N -N）。读盘失败时退化为 0，
        // 不影响卡片本身展示——数字是增强信息，不是必需信息。
        const diffRoot = workspace.projectRoot
        const diffLines = await countDiffLines(activeSnapshots, async (path) => {
          const read = await fsApi.readFile({ root: diffRoot, path })
          return read.ok ? read.data.content : null
        }).catch(() => ({ additions: 0, deletions: 0 }))

        patchActiveAssistant(set, {
          changes: {
            files: files.map((f) => ({
              path: f.path,
              op: f.content === null ? ('add' as const) : ('mod' as const),
            })),
            checkpointId: ckptId,
            additions: diffLines.additions,
            deletions: diffLines.deletions,
          },
        })
      }

      // 任务级交付：只在「成功完成 + 有实际代码变更」时生成。
      // - 纯对话（没改动任何文件）没有交付物，弹"0 个文件"卡片是噪音
      // - 失败 / 中止 / 超预算 的请求更不该弹一张"完成"样式的卡片
      const changedFiles = activeSnapshots.size
      if (report.status === 'completed' && changedFiles > 0) {
        const delivery = await buildDeliveryReport({
          fs: fsApi,
          shell: shellApi,
          projectRoot: workspace.projectRoot,
          agentSuccess: true,
          agentSummary: report.content,
          changedFiles,
          durationMs: Date.now() - startedAt,
        })
        patchActiveAssistant(set, { delivery })

        // 同步任务（失败静默，不影响本地）
        const projectRoot = workspace.projectRoot
        const hunks = await buildTaskHunks(activeSnapshots, async (path) => {
          const read = await fsApi.readFile({ root: projectRoot, path })
          return read.ok ? read.data.content : null
        })

        void pushTask({
          task_id: newTaskId(),
          title: input.slice(0, 100) || 'AI 编程任务',
          status: delivery.success ? 'pending_approval' : 'failed',
          duration_ms: delivery.durationMs,
          model_config_id: modelId,
          diff: hunks,
          test_result: delivery.test.ran
            ? {
                passed: delivery.test.passed,
                failed: delivery.test.failed,
                summary: delivery.test.summary,
              }
            : null,
          risk_assessment: formatDeliveryReport(delivery),
        })
      }

      // 任务完成后刷新文件树（AI 可能创建了文件）
      void useWorkspaceStore.getState().refreshTree()
    } catch (err) {
      patchActiveAssistant(set, { streaming: false, error: (err as Error).message })
    } finally {
      /*
       * 收尾：把残留的 running 工具块标记为已结束。
       *
       * 为什么必须做：用户点「停止生成」或工具被超时中断时，
       * onToolEnd 不会被调用（运行时不保证每个 onToolStart 都有对应的
       * onToolEnd）。这些块会永远停在 status === 'running'，
       * 于是输入框上方的命令列表永远显示一条早已死掉的命令。
       *
       * 标记为 failed 而不是 success：它们确实没有正常完成。
       *
       * **不影响长驻命令**：run_command 识别到长驻命令时立即返回，
       * 工具块会被正常标记为 success，不在这里的处理范围内。后台进程的
       * 「持续显示」由终端标签的 runningCommand 承担，与工具块状态是两套独立机制。
       *
       * 用本轮自己的 assistantId 定位，而不是模块级的 activeAssistantId：
       * 用户中止后马上发新消息时，activeAssistantId 已被新一轮覆盖，
       * 若用它就会改错消息（把新轮次的工具标成失败）。
       */
      set((s) => ({
        messages: s.messages.map((m) => {
          if (m.id !== assistantId) return m
          const tools = m.tools
          const blocks = m.blocks
          if (!tools && !blocks) return m
          const hasRunningTool = (tools ?? []).some((t) => t.status === 'running')
          const hasRunningBlock = (blocks ?? []).some(
            (b) => b.kind === 'tool' && b.tool.status === 'running',
          )
          if (!hasRunningTool && !hasRunningBlock) return m

          return {
            ...m,
            ...(tools
              ? {
                  tools: tools.map((t) =>
                    t.status === 'running' ? { ...t, status: 'failed' as const } : t,
                  ),
                }
              : {}),
            ...(blocks
              ? {
                  blocks: blocks.map((b) =>
                    b.kind === 'tool' && b.tool.status === 'running'
                      ? { ...b, tool: { ...b.tool, status: 'failed' as const } }
                      : b,
                  ),
                }
              : {}),
          }
        }),
      }))

      /*
       * 落库完整消息链（含工具调用与结果）。
       *
       * 时机放在 finally 而不是 try 内：即使用户中止、模型报错，
       * 这一轮已经发生的对话也应该被保存——否则用户重开应用会看到
       * 一个「说到一半消失」的会话。
       *
       * 不 await：写盘失败不应阻塞 UI 解锁，也不该让用户等待。
       */
      void persistConversation(get().conversationKey, runtime.history)

      /*
       * 只有「我仍是当前轮次」才清理共享状态。
       *
       * 中止后旧 send 可能晚于新一轮才开始收尾；若无条件清空
       * activeAssistantId / running，会把新轮次的流式回写打断。
       */
      if (activeTurnToken === turnToken) {
        currentRuntime = null
        activeAssistantId = null
        activeTurnToken = null
        set({ running: false, pendingApproval: null, pendingQuestion: null })
      }
    }
  },

  abort: () => {
    /*
     * 只发中止信号，不直接把 running 置 false。
     *
     * 原因：界面「已停止」必须与运行时真实状态一致。若这里先置 false，
     * 用户马上再发一条时，旧 send 仍在跑（可能在等审批/网络），
     * 两轮会叠加在同一个 runtime 上，上下文互相污染。
     *
     * running 由 send 的 finally 统一收尾；同时立即清掉挂起的
     * 审批/提问卡片，避免界面上留着一个点了也没用的弹窗。
     *
     * 兜底：若没有活跃运行时（理论上不该发生），直接解锁，
     * 否则用户会卡在「执行中」状态无法再发消息。
     */
    if (!currentRuntime) {
      set({ running: false, pendingApproval: null, pendingQuestion: null })
      return
    }
    currentRuntime.abort()
    set({ pendingApproval: null, pendingQuestion: null })
  },

  resolveApproval: (decision) => {
    const pending = get().pendingApproval
    if (pending) {
      pending.resolve(decision)
    }
  },

  answerQuestion: (answer, cancelled) => {
    const pending = get().pendingQuestion
    if (pending) {
      set({ pendingQuestion: null })
      pending.resolve(cancelled ? { answer: '', cancelled: true } : { answer })
    }
  },

  resolveChanges: (messageId, resolved) =>
    set({
      messages: get().messages.map((m) =>
        m.id === messageId && m.changes ? { ...m, changes: { ...m.changes, resolved } } : m,
      ),
    }),

  clear: () => {
    // 清空对话时同步清空 Agent 上下文，避免残留历史影响后续轮次
    cachedRuntime?.runtime.reset()
    pendingRestore = null
    set({
      messages: [],
      error: null,
      pendingApproval: null,
      conversationId: null,
      conversationKey: null,
    })
  },

  loadConversation: async (key) => {
    if (get().running) return

    set({ loadingHistory: true, error: null })
    try {
      /*
       * 只读本地完整消息链。
       *
       * 服务端不再保存消息内容（工具在本地执行，服务端只能拿到残缺链），
       * 因此没有「服务端回落」这条路径。本地没有记录时就是空会话——
       * 这与 Trae 一致：换设备后历史只在云端有摘要，本地才有完整内容。
       */
      const api = chatStoreApi()
      const loaded = api ? await api.load(key) : null
      const localMessages = loaded?.ok ? (loaded.data?.messages ?? []) : []

      const history = restoreMessages(localMessages)

      /*
       * 冷启动场景：应用刚打开、还没发过消息，cachedRuntime 为 null。
       * 此时 restore 无处可写——必须把历史暂存起来，等 getOrCreateRuntime
       * 建出运行时后再注入。否则界面显示完整历史，模型却是空的。
       */
      if (cachedRuntime) {
        cachedRuntime.runtime.reset()
        cachedRuntime.runtime.restore(history)
        pendingRestore = null
      } else {
        pendingRestore = history
      }

      // 服务端会话 key 形如 `s_123`，回填 conversationId 让续聊仍走同一会话
      const serverId = key.startsWith('s_') ? Number(key.slice(2)) : null

      set({
        messages: toUiMessages(localMessages),
        conversationKey: key,
        conversationId: Number.isInteger(serverId) ? serverId : null,
        loadingHistory: false,
      })
    } catch (err) {
      set({ loadingHistory: false, error: (err as Error).message })
    }
  },

  rewindTo: (messageId) => {
    const { messages, running } = get()
    if (running) return

    const index = messages.findIndex((m) => m.id === messageId)
    if (index < 0) return

    const target = messages[index]!
    // 删除该消息及其之后的全部内容
    const kept = messages.slice(0, index)
    // 只统计真实对话（撤回提示本身不算）
    const removedCount = messages.slice(index).filter((m) => m.role !== 'system').length
    const userOrdinal = kept.filter((m) => m.role === 'user').length

    /*
     * 上下文必须同步截断：runtime.history 里还留着被删掉的后续轮次，
     * 不清掉的话模型下一轮会"记得"这些已经不在界面上的对话，
     * 表现为自相矛盾（例如仍在讨论被撤回的提问）。
     *
     * 按「第几条真实用户消息」定位而不是按内容匹配：用户可能重复发
     * 同一句话，按内容从后往前找会命中错误的轮次。
     *
     * 冷启动时 runtime 还没建（历史暂存在 pendingRestore），两条路径
     * 都要截断，否则重建运行时会把整段已撤回的对话重新注入。
     */
    const runtime = cachedRuntime?.runtime
    const source = runtime ? runtime.history : pendingRestore
    const cut = source ? cutHistoryBeforeUser(source, userOrdinal) : null
    const nextHistory: ChatMessage[] =
      cut ??
      kept
        .filter((m) => m.role === 'user' || m.role === 'assistant')
        .map((m) => ({ role: m.role as 'user' | 'assistant', content: m.content }))
        .filter((m) => m.content.trim().length > 0)

    if (runtime) {
      runtime.restore(nextHistory)
    } else if (pendingRestore) {
      pendingRestore = nextHistory
    }

    /*
     * 对话流里留一条系统提示：撤回会静默删掉整段对话，没有任何痕迹时
     * 用户会怀疑「是不是点了没反应」或「对话丢了」。提示只存在于 UI，
     * 不进 runtime.history，因此不会被持久化、也不会发给模型。
     */
    const hasImages = (target.images?.length ?? 0) > 0
    const notice: UiMessage = {
      id: newId(),
      role: 'system',
      content:
        `已撤回该提问及之后的 ${removedCount} 条消息，原问题已回填到输入框` +
        (hasImages ? `（原消息含 ${target.images!.length} 张图片，需重新添加）` : '') +
        '；AI 已修改的文件保留在工作区。',
    }

    set({
      messages: [...kept, notice],
      error: null,
      pendingApproval: null,
      pendingQuestion: null,
    })

    // 回填原文，用户改完可直接重发
    get().insertToInput(target.content, 'replace')

    /*
     * 撤回后立即同步本地存储，避免重开应用又看到被删掉的对话。
     * 撤回到第一条时历史已空，persistConversation 会直接跳过——
     * 此时必须删掉旧记录，否则重开会话又"复活"整段对话。
     */
    const key = get().conversationKey
    if (kept.length === 0) {
      const api = chatStoreApi()
      if (api && key) void api.delete(key).catch(() => undefined)
      set({ conversationKey: null, conversationId: null })
    } else {
      void persistConversation(key, nextHistory)
    }
  },
}))

/** 当前轮次的助手消息 id（供运行时事件回调定位目标消息） */
let activeAssistantId: string | null = null

/** 更新当前轮次的助手消息 */
function patchActiveAssistant(
  set: (partial: Partial<ChatState>) => void,
  patch: Partial<UiMessage> | ((prev: UiMessage) => Partial<UiMessage>),
): void {
  const targetId = activeAssistantId
  if (!targetId) return
  const messages = useChatStore.getState().messages.map((m) => {
    if (m.id !== targetId) return m
    const next = typeof patch === 'function' ? patch(m) : patch
    return { ...m, ...next }
  })
  set({ messages })
}

/** 获取或创建运行时（同 key 复用，跨轮保留上下文） */
function getOrCreateRuntime(params: {
  key: string
  /** 平台模型 id（自定义模型时为 null） */
  modelId: number | null
  /** 自定义模型配置（BYOK 直连，与 modelId 二选一） */
  customModel: CustomModel | null
  /** 自定义模型的明文 Key（customModel 非空时必填） */
  customApiKey: string | null
  projectRoot: string
  fsApi: NonNullable<Window['desktopAPI']>['fs']
  shellApi: NonNullable<Window['desktopAPI']>['shell']
  /** 项目上下文（结构 + 规则），拼进系统提示词 */
  projectContext?: string
  /** 技能清单（name + description），拼进系统提示词 */
  skillManifest?: string
  /** 动态工具（MCP），随配置变化 */
  extraTools?: ToolDefinition[]
  /** 模型上下文窗口（压缩触发与使用率的分母） */
  contextWindow?: number
  /** 工具调用轮数上限（缺省 200，由 agent-core 兜底） */
  maxIterations?: number
}): AgentRuntime {
  if (cachedRuntime?.key === params.key) {
    return cachedRuntime.runtime
  }

  /*
   * 重建前先取走旧历史。
   *
   * 缓存键包含项目上下文、MCP 工具集与技能清单，用户在对话中途
   * 新建技能、增删 MCP 服务器都会触发重建。若不搬运历史，
   * 新运行时上下文为空——表现就是「刚装了个技能，AI 就忘了前面聊的」。
   */
  const previousHistory = cachedRuntime?.runtime.history ?? null

  const set = useChatStore.setState

  /**
   * 主模型客户端：自定义模型直连上游（不扣积分），否则走后端。
   * 两个分支只在「怎么发请求」上不同，工具执行器与事件回调完全共用。
   */
  const makeModelClient = (): ModelClient => {
    if (params.customModel && params.customApiKey) {
      const cm = params.customModel
      return new DirectModelClient({
        baseUrl: cm.baseUrl,
        model: cm.model,
        apiKey: params.customApiKey,
        maxTokens: cm.maxTokens,
        ...(cm.temperature !== undefined ? { temperature: cm.temperature } : {}),
        // 思考强度：路径来自模型配置，值取用户在模型下拉里选的档位
        ...(cm.thinkingParam && useChatStore.getState().modelThinkingValue
          ? {
              thinking: {
                param: cm.thinkingParam,
                value: useChatStore.getState().modelThinkingValue!,
              },
            }
          : {}),
      })
    }
    return new HttpModelClient({
      baseUrl: getApiBase(),
      modelId: params.modelId ?? 0,
      getToken: () => useAuthStore.getState().token,
      getConversationId: () => useChatStore.getState().conversationId,
      thinkingValue: useChatStore.getState().modelThinkingValue,
      onConversationId: (conversationId) => {
        /*
         * 首轮对话由后端新建会话，记住它，后续轮次才在同一会话里续聊。
         *
         * 同时把本地 key 升级为 `s_<id>`：若这一轮之前已经用 `l_xxx`
         * 分配过本地 key（BYOK 或首轮前分配），需要把已有记录迁移过去，
         * 否则历史面板会看到两个条目。
         */
        const state = useChatStore.getState()
        if (state.conversationId === conversationId) return

        const nextKey = serverConversationKey(conversationId)
        const prevKey = state.conversationKey

        useChatStore.setState({ conversationId, conversationKey: nextKey })

        // 迁移：把旧 key 的记录改名到新 key（失败静默，不影响对话）
        if (prevKey && prevKey !== nextKey) {
          const api = chatStoreApi()
          if (api) {
            void api
              .load(prevKey)
              .then((res) => {
                if (!res.ok || !res.data) return
                return api.save({ ...res.data, key: nextKey }).then(() => api.delete(prevKey))
              })
              .catch(() => undefined)
          }
        }
      },
    })
  }

  /*
   * 工具执行器：主代理与子代理共用同一份实现。
   *
   * 提取成变量而不是各写一份，是因为子代理如果用另一套执行器，
   * 快照（onBeforeWrite）、Git、索引注入等都要重复接线，很容易漏。
   */
  const toolExecutorForSubAgent = new DesktopToolExecutor({
    fs: params.fsApi,
    shell: params.shellApi,
    // Git 能力用于 git_* 工具；preload 已暴露，缺失时工具会明确报不可用
    ...(window.desktopAPI?.git ? { git: window.desktopAPI.git } : {}),
    /*
     * 代码索引：主进程有完整的符号索引 + BM25，此前只被 UI 面板使用。
     * 注入后 search_codebase 才能兑现 schema 里「基于符号索引」的承诺，
     * find_symbol 也才有数据源。
     */
    ...(window.desktopAPI?.index ? { index: window.desktopAPI.index } : {}),
    /*
     * 记忆工具的后端上下文：token 与项目根目录在调用时现取，
     * 避免登录态刷新或切换项目后仍用旧值。
     */
    memoryContext: () => ({
      apiBase: useAuthStore.getState().apiBase,
      token: useAuthStore.getState().token,
      projectRoot: useWorkspaceStore.getState().projectRoot,
    }),
    /*
     * 技能读取：技能可能位于 userData（项目根之外），
     * 必须走主进程的 skills 通道，不能复用 fs.readFile。
     */
    ...(window.desktopAPI?.skills ? { skills: window.desktopAPI.skills } : {}),
    /*
     * 联网搜索：带当前登录态调用后端。
     *
     * 不在这里 new 一个 HTTP 客户端，而是复用 apiClient 的 webSearch，
     * 保证鉴权头、错误码解析、baseUrl 与其他 REST 调用完全一致。
     * token 在调用时现取，避免登录态刷新后仍用旧 token。
     */
    searchWeb: async (query, maxResults) => {
      const token = useAuthStore.getState().token
      if (!token) return []
      const result = await webSearch(token, query, maxResults)
      return result.results
    },
    /*
     * 快照回调只作用于主代理。
     *
     * 子代理的修改也要进 checkpoint 吗？——不。
     * 子代理的产出是「结论 + 变更摘要」，具体文件改动由主代理决定是否
     * 落到工作区。如果子代理的写操作也进快照，用户回滚时会看到一堆
     * 自己没直接触发过的变更，难以判断。
     */
    onBeforeWrite: (path, oldContent) => {
      if (!activeSnapshots.has(path)) {
        activeSnapshots.set(path, oldContent)
      }
    },
    // MCP 工具：名字带 mcp__ 前缀时转给对应服务器
    callMcpTool: async (name, args) => {
      const result = await callMcpTool(name, args)
      return result.success
        ? { success: true, output: result.output }
        : {
            success: false,
            output: result.output,
            ...(result.errorCode ? { errorCode: result.errorCode } : {}),
          }
    },
    /*
     * 长驻命令进终端：把进程放进一个**新的终端标签**。
     *
     * 由 run_command 在执行层识别到长驻命令时调用（不是独立工具）。
     *
     * 为什么必须建标签而不是只建 PTY：终端标签是用户与进程交互的唯一入口。
     * 没有标签，用户就看不到输出、也中断不了，状态栏的「运行中命令」
     * 更是没有数据源（它读的是标签上的 runningCommand）。
     *
     * 命令通过 queueCommand 暂存：PTY 是异步创建的，此刻直接 write 会命中
     * 「终端不存在」。TerminalPanel 在 create 成功后统一 flush。
     */
    runInTerminal: (command, cwd) => {
      const terminal = useTerminalStore.getState()
      const id = terminal.create(cwd)
      useTerminalStore.getState().queueCommand(id, command)
      // 确保终端面板可见，否则用户不知道进程跑起来了
      const layout = useLayoutStore.getState()
      if (!layout.terminalVisible) layout.setTerminalVisible(true)
      return id
    },
  })

  const runtime = new AgentRuntime({
    modelClient: makeModelClient(),
    toolExecutor: toolExecutorForSubAgent,
    systemPrompt: buildSystemPrompt(
      params.projectRoot,
      params.projectContext,
      params.skillManifest,
    ),
    projectRoot: params.projectRoot,
    // 审批模式来自用户设置（三档：manual / auto / full）
    approvalMode: useApprovalStore.getState().mode,
    /*
     * 上下文窗口：压缩触发与使用率展示的分母。
     *
     * 平台模型取后台配置的 context_window；自定义模型取用户填的值。
     * 缺失时回退 128K（runtime 内也有同样兜底）。
     */
    contextWindow: params.contextWindow ?? 128_000,
    /*
     * 工具调用轮数上限。
     *
     * 平台模型取后台配置的 max_iterations；自定义模型取用户填的值；
     * 都没配时交给 runtime 的默认值（200）。
     */
    ...(params.maxIterations !== undefined ? { maxIterations: params.maxIterations } : {}),
    /*
     * 压缩偏好：用户在「上下文气泡 → ⚙」里调的三个旋钮。
     *
     * 自动压缩与手动压缩共用同一套设置，避免「自动压得很狠、
     * 手动压得很轻」的口径分裂。
     */
    compression: {
      keepTail: useCompressionStore.getState().keepTail,
      toolResults: useCompressionStore.getState().toolResults,
      keepImages: useCompressionStore.getState().keepImages,
    },
    // 只下发桌面端已实现的工具，避免模型调用不存在的工具
    allowedTools: DESKTOP_TOOLS,
    /*
     * 动态工具（MCP）。
     *
     * 不走 allowedTools 白名单：白名单是「本端内置工具的开关」，
     * MCP 工具是否可用由用户配置决定，重复过滤会让配了却用不上。
     *
     * 风险等级统一按 modify：MCP 工具能改外部系统状态（建 issue、
     * 发消息），但不是本机文件操作。不声明的话会被按 dangerous 处理，
     * 每次调用都弹审批。
     */
    ...(params.extraTools?.length
      ? {
          extraTools: params.extraTools,
          extraToolRisk: () => 'modify' as const,
        }
      : {}),
    /*
     * 子代理运行器。
     *
     * 关键点：每次起子代理都新建一个「不落库、不挂会话」的 ModelClient。
     * 复用主 client 的话，子代理的十几次工具调用会被写进主会话历史——
     * 用户点开历史会看到自己没参与的对话，续聊时还会把这些内容再发一遍。
     *
     * 工具执行器与主代理共用同一个实例：文件读写、Git、搜索的实现只有一份，
     * 子代理不需要另一套。
     */
    subAgentRunner: createSubAgentRunner({
      createModelClient: () =>
        params.customModel && params.customApiKey
          ? new DirectModelClient({
              baseUrl: params.customModel.baseUrl,
              model: params.customModel.model,
              apiKey: params.customApiKey,
              maxTokens: params.customModel.maxTokens,
              ...(params.customModel.temperature !== undefined
                ? { temperature: params.customModel.temperature }
                : {}),
              ...(params.customModel.thinkingParam &&
              useChatStore.getState().modelThinkingValue
                ? {
                    thinking: {
                      param: params.customModel.thinkingParam,
                      value: useChatStore.getState().modelThinkingValue!,
                    },
                  }
                : {}),
            })
          : new HttpModelClient({
              baseUrl: getApiBase(),
              modelId: params.modelId ?? 0,
              getToken: () => useAuthStore.getState().token,
              // 子代理是独立上下文：不保存、不挂靠主会话
              saveConversation: false,
              attachConversation: false,
            }),
      toolExecutor: toolExecutorForSubAgent,
      // general 模式继承主代理的完整工具集
      generalTools: DESKTOP_TOOLS,
    }),
    events: {
      /*
       * 本轮上下文占用：使用上游返回的真实 prompt_tokens。
       *
       * 为什么不用 onUsage：那个是任务累计值（每轮重发完整上下文后累加），
       * 拿它除以窗口会出现「第 10 轮显示 300%」的错误。
       */
      onTurnUsage: (usage, contextWindow) => {
        set({
          contextUsage: {
            tokens: usage.input,
            window: contextWindow,
            source: 'real',
          },
        })
      },
      onCompressed: (info) => {
        set({ lastCompression: info })
      },
      onTextDelta: (delta) => {
        patchActiveAssistant(set, (m) => ({
          content: m.content + delta,
          blocks: appendText(m.blocks, delta),
        }))
      },
      onThinkingDelta: (delta) => {
        patchActiveAssistant(set, (m) => ({
          thinking: (m.thinking ?? '') + delta,
          blocks: appendThinking(m.blocks, delta),
        }))
      },
      onToolStart: (name, args) => {
        const call: UiToolCall = {
          id: newId(),
          name,
          args: JSON.stringify(args),
          status: 'running',
        }
        patchActiveAssistant(set, (m) => {
          const base = [...(m.blocks ?? []), { kind: 'tool' as const, id: call.id, tool: call }]

          /*
           * todo_write 特殊处理：不渲染成普通工具行，而是渲染成任务进度卡片。
           *
           * 做法是在时间线里**替换**上一个 todos 块（而不是追加）——
           * 模型每轮都会重发完整清单，追加会让对话里堆满重复的进度卡。
           * 只保留最新一份，位置固定在它第一次出现的地方。
           */
          if (name === 'todo_write') {
            const todos = parseTodos(args)
            const existing = base.findIndex((b) => b.kind === 'todos')
            const block: MessageBlock = { kind: 'todos', id: 'todos', todos }
            const next =
              existing >= 0
                ? base.map((b, i) => (i === existing ? block : b))
                : [...base, block]
            return {
              blocks: next,
              tools: [...(m.tools ?? []), call],
            }
          }

          // 工具块插在时间线当前位置——这正是「按顺序而非堆在末尾」的关键
          return {
            blocks: base,
            tools: [...(m.tools ?? []), call],
          }
        })
      },
      onToolEnd: (name, result, durationMs) => {
        patchActiveAssistant(set, (m) => {
          if (!m.tools) return {}
          // 更新最后一个同名且 running 的调用
          const tools = [...m.tools]
          let targetId: string | null = null
          for (let i = tools.length - 1; i >= 0; i--) {
            const t = tools[i]!
            if (t.name === name && t.status === 'running') {
              tools[i] = {
                ...t,
                status: result.success ? 'success' : 'failed',
                output: result.output,
                durationMs,
                // 截图 / 读图的结果图，UI 要展示给用户（AI 能看图，用户也要能看）
                ...(result.images && result.images.length > 0 ? { images: result.images } : {}),
              }
              targetId = t.id
              break
            }
          }
          // 同步 blocks 里的同一个工具块
          const blocks = (m.blocks ?? []).map((b) =>
            b.kind === 'tool' && b.tool.id === targetId
              ? {
                  ...b,
                  tool: {
                    ...b.tool,
                    status: (result.success ? 'success' : 'failed') as UiToolCall['status'],
                    output: result.output,
                    durationMs,
                    ...(result.images && result.images.length > 0
                      ? { images: result.images }
                      : {}),
                  },
                }
              : b,
          )
          return { tools, blocks }
        })
      },
      onApprovalRequest: (req) =>
        new Promise<ApprovalDecision>((resolve) => {
          set({
            pendingApproval: {
              request: req,
              resolve: (decision: ApprovalDecision) => {
                set({ pendingApproval: null })
                resolve(decision)
              },
            },
          })
        }),
      /*
       * ask_user：把问题挂到 store，由 ChatPanel 渲染成提问卡片。
       * 与审批同一模式——阻塞当前轮次，等用户操作后 resolve。
       */
      onAskUser: (req) =>
        new Promise<AskUserAnswer>((resolve) => {
          set({
            pendingQuestion: {
              request: req,
              resolve: (answer: AskUserAnswer) => resolve(answer),
            },
          })
        }),
      onError: (err) => {
        patchActiveAssistant(set, { error: err.message })
      },
    },
  })

  cachedRuntime = { runtime, key: params.key }

  /*
   * 注入历史：优先用 pendingRestore（冷启动加载会话），
   * 否则沿用旧运行时的历史（配置变化导致的重建）。
   *
   * 必须在 runtime 建好、返回之前完成，否则第一轮 send 会用空上下文
   * 调用模型——表现为「明明有历史，AI 却说不知道之前聊过什么」。
   */
  const restoreSource = pendingRestore ?? previousHistory
  if (restoreSource && restoreSource.length > 0) {
    runtime.restore([...restoreSource])
    pendingRestore = null
  }

  return runtime
}

// ==================== blocks 时间线辅助 ====================

/**
 * 追加文本到时间线。
 *
 * 若最后一个块已经是 text，则合并进它（流式输出会产生大量小 delta，
 * 每个都新建块会让 blocks 数组膨胀到几千个）；
 * 否则新建一个 text 块——这样「文本 → 工具 → 文本」就会自然分成三段，
 * 顺序与真实执行顺序一致。
 */
function appendText(blocks: MessageBlock[] | undefined, delta: string): MessageBlock[] {
  const list = blocks ?? []
  const last = list[list.length - 1]
  if (last?.kind === 'text') {
    return [...list.slice(0, -1), { ...last, text: last.text + delta }]
  }
  return [...list, { kind: 'text', id: newId(), text: delta }]
}

/** 追加思考内容（合并规则同 appendText） */
function appendThinking(blocks: MessageBlock[] | undefined, delta: string): MessageBlock[] {
  const list = blocks ?? []
  const last = list[list.length - 1]
  if (last?.kind === 'thinking') {
    return [...list.slice(0, -1), { ...last, text: last.text + delta }]
  }
  return [...list, { kind: 'thinking', id: newId(), text: delta }]
}

/** 从 todo_write 的工具参数解析出待办列表 */
function parseTodos(args: Record<string, unknown>): UiTodo[] {
  const raw = args.todos
  if (!Array.isArray(raw)) return []
  return raw
    .map((item) => item as { id?: unknown; content?: unknown; status?: unknown })
    .filter((item) => typeof item?.content === 'string')
    .map((item, index) => ({
      id: typeof item.id === 'string' && item.id ? item.id : `todo-${index}`,
      content: String(item.content),
      status:
        item.status === 'completed' || item.status === 'in_progress'
          ? (item.status as UiTodo['status'])
          : 'pending',
    }))
}

/**
 * 构造系统提示词。
 *
 * 撰写原则（从 Trae 的提示词约定移植）：
 * 1. **只写我们真的有的工具**。写不存在的工具，模型会去调用然后失败，
 *    比不写更糟。
 * 2. **边界写清「不要用什么」**。模型选错工具比选不到工具更浪费时间。
 * 3. **并行调用要明确说**。runtime 已支持只读工具并发，但模型不会自己
 *    想到把独立调用放进同一轮——必须显式告诉它。
 * 4. **验证纪律单独成段**。模型天然倾向于「报告完成」，要明确要求它
 *    用工具验证，而不是相信自己的判断。
 */
function buildSystemPrompt(
  projectRoot: string,
  projectContext?: string,
  skillManifest?: string,
): string {
  return [
    '你是一个专业的编程助手，运行在用户的本地开发环境中（Electron 桌面端）。',
    `当前项目根目录：${projectRoot}`,
    '所有路径一律使用项目相对路径，不要带项目名前缀，也不要用绝对路径。',
    ...(projectContext ? ['', projectContext] : []),
    ...(skillManifest ? ['', skillManifest] : []),
    '',
    '## 并行调用（重要）',
    '同一轮里如果有多个互不依赖的操作，必须放在同一次回复里一起发出，',
    '它们会被并发执行。例如：同时读 3 个文件、同时搜 2 个关键词。',
    '反过来，有先后依赖的操作（先搜到位置才能改）必须分轮，不要猜路径并行。',
    '写类操作（edit_file / create_file / delete_file / rename_file）会串行执行，',
    '可以和其他工具同轮，但不要指望它们并发。',
    '',
    '## 工作原则',
    '1. 改代码前先用 search_codebase / read_file 了解现状，不要凭猜测修改。',
    '2. 大文件用大 limit 一次性分段读取（建议 ≥400 行），不要小步连读浪费轮次。',
    '3. 优先用 edit_file 做精确替换，不要用 create_file 整文件覆盖。',
    '4. 修改前说明你要做什么，改完说明改了什么。',
    '5. 破坏性操作（删除、覆盖）前必须先说明影响。',
    '',
    '## 检索分工（选错工具会白跑）',
    '- 找文件（知道文件名/扩展名）：search_files。按文件名匹配，不读内容。',
    '- 找代码（知道关键词/函数名）：search_codebase。只看哪些文件涉及用 output_mode=files_only。',
    '- 找定义（要精确定位声明处）：find_symbol。只返回定义点，不含调用点。',
    '- 不要用 read_file 逐个试路径；不要用 search_files 搜代码内容。',
    '',
    '## 验证纪律（关键）',
    '你的自我报告不可信——「已完成」只是你的意图，不是事实。因此：',
    '- 改完代码必须调 get_errors 验证，不要假设改动一定正确。',
    '- 有错误就继续修，直到 get_errors 通过；不要带着已知错误说「已完成」。',
    '- 改了行为就要跑 run_tests（可传 target 只跑相关文件）。',
    '- 核对写入结果用 diff_files，不要读两份全文再逐字比对。',
    '- 结束任务前，用 todo_write 把未完成的项标出来，不要虚报完成度。',
    '',
    '## 任务进度',
    '- 需要 3 步以上的任务，先用 todo_write 列出待办清单。',
    '- 每完成一步就更新（对应项标 completed，下一项标 in_progress）。',
    '- 每次调用 todo_write 必须传完整列表，不是增量。',
    '',
    '## 需要澄清时',
    '需求有歧义、或要做一个影响面大的决定（如删除文件、改公共接口）时，',
    '用 ask_user 向用户提问并给出可选项。不要自己猜一个方向闷头做完。',
    '能自己查证的事实（代码怎么写的、依赖什么版本）不要问，直接用工具查。',
    '',
    '## Git',
    '- 看改动范围用 git_status，看具体差异用 git_diff。',
    '- 提交前先用 git_status 确认文件，不要盲目 git_stage ["."]。',
    '- 提交信息一句话说清做了什么，不要写「update」这类空话。',
    '',
    '## 联网',
    '- 只在本地代码无法回答时用 web_search（报错原因、库版本变更、公开文档）。',
    '- 需要读网页全文时对具体 url 调 web_fetch（search 只给摘要）。',
    '- 项目内已有的代码和配置一律用 search_codebase / read_file 查，不要联网。',
    '',
    '## 记忆（长期偏好）',
    '用户明确表达**跨会话**的偏好或约束时，用 memory 工具记下来，下次自动生效：',
    '- 「以后都用 TypeScript」「不要用 class 组件」→ memory(action=write, scope=user, category=preference)',
    '- 「这个项目禁止引入新依赖」→ memory(action=write, scope=project, category=rule)',
    '- 用户问「我之前说过什么要求」→ memory(action=read)',
    '',
    '不要记：当前任务进度（用 todo_write）、能从代码里查到的事实（依赖版本、目录结构）、',
    '一次性的临时要求（「这次先不改测试」）。记忆是长期资产，记脏了比不记更糟。',
    '',
    '## 内置浏览器（前端改动必须用它验证）',
    '改了前端代码（React 组件、CSS、页面路由）后，不要凭想象说「应该没问题」，',
    '用内置浏览器打开页面亲眼确认。标准闭环：',
    '1. browser_navigate 打开 http://localhost:5173（或其他 dev server 地址）',
    '2. 导航结果里已带首屏可交互元素清单，直接用 [编号] 操作，不必再 snapshot',
    '3. browser_read_page 读正文与控制台错误——**有红色报错就是没改对**',
    '4. 需要交互时 browser_click / browser_type / browser_fill_form，操作后 snapshot 确认变化',
    '5. 修完再 browser_read_page 复查，直到控制台没有报错',
    '',
    '关键约定：',
    '- **编号来自最近一次 snapshot 或 navigate**。编号按全页 DOM 顺序分配，滚动后不变。',
    '- 点击前先看 snapshot 里元素的 checked / disabled / value 字段——它们直接告诉你状态，',
    '  不需要再单独查（没有 is_checked / get_input_value 这类工具）。',
    '- 元素标了「视口外」要先 browser_scroll 再操作。',
    '- snapshot 提示「有弹窗遮挡」时，先点掉弹窗的关闭按钮，再继续原任务。',
    '- 找不到元素时不要空参重试——重新 snapshot 拿最新编号，或传 all=true 看全页。',
    '- browser_evaluate 只用于**读取**数据（如提取页面里的 JSON 配置），',
    '  不要用它点击、提交或改 DOM——那些用对应的动作工具。',
    '- 页面 404 / 500 时用 browser_network_requests 看请求，用 browser_read_page 看报错。',
  ].join('\n')
}
