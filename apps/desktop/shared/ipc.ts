/**
 * IPC 通信契约（主进程 ↔ 渲染进程共享）。
 *
 * 只放纯类型与常量，不引入任何运行时依赖，
 * 因此可被 electron 与 src 两侧同时引用。
 */

/** 文件系统 IPC 通道 */
export const FS_CHANNELS = {
  readFile: 'fs:readFile',
  /** 读取图片并转 base64（多模态输入） */
  readImage: 'fs:readImage',
  writeFile: 'fs:writeFile',
  exists: 'fs:exists',
  list: 'fs:list',
  delete: 'fs:delete',
  rename: 'fs:rename',
  /** 复制文件或目录（递归） */
  copy: 'fs:copy',
  search: 'fs:search',
  /** 按文件名查找（不读内容） */
  findFiles: 'fs:findFiles',
  stat: 'fs:stat',
  /** 创建目录 */
  mkdir: 'fs:mkdir',
  /** 监听目录变化 */
  watch: 'fs:watch',
  /** 取消监听 */
  unwatch: 'fs:unwatch',
  /** 主 → 渲染：文件变化通知 */
  changed: 'fs:changed',
} as const

/** Shell / 对话框通道 */
export const SHELL_CHANNELS = {
  runCommand: 'shell:runCommand',
  openFolderDialog: 'shell:openFolderDialog',
  /** 选择附件（图片走多模态，文本类读成字符串） */
  pickAttachments: 'shell:pickAttachments',
  /** 在系统文件管理器中定位并选中该文件 */
  showItemInFolder: 'shell:showItemInFolder',
} as const

/** 网络通道 */
export const NET_CHANNELS = {
  /** 抓取网页正文（主进程，带 SSRF 防护） */
  fetchPage: 'net:fetchPage',
} as const

/** MCP 通道（主进程持有连接与子进程） */
export const MCP_CHANNELS = {
  connect: 'mcp:connect',
  listTools: 'mcp:listTools',
  callTool: 'mcp:callTool',
  close: 'mcp:close',
} as const

/** 终端通道（PTY） */
export const TERMINAL_CHANNELS = {
  create: 'terminal:create',
  write: 'terminal:write',
  resize: 'terminal:resize',
  kill: 'terminal:kill',
  /** 主 → 渲染：终端输出 */
  data: 'terminal:data',
  /** 主 → 渲染：终端退出 */
  exit: 'terminal:exit',
} as const

/** Git 通道 */
export const GIT_CHANNELS = {
  status: 'git:status',
  stage: 'git:stage',
  unstage: 'git:unstage',
  commit: 'git:commit',
  branches: 'git:branches',
  checkout: 'git:checkout',
  createBranch: 'git:createBranch',
  diff: 'git:diff',
  log: 'git:log',
} as const

/** 窗口外壳通道（frameless 标题栏 / 主题色同步 / 缩放） */
export const WINDOW_CHANNELS = {
  setChrome: 'window:setChrome',
  setZoom: 'window:setZoom',
  getZoom: 'window:getZoom',
  openDevTools: 'window:openDevTools',
  /** 渲染 → 主：关闭窗口（frameless 后没有原生标题栏可用） */
  close: 'window:close',
  /**
   * 用系统默认浏览器打开外部链接。
   *
   * 浏览器授权登录必须走它：登录页要在**用户真实的浏览器**里打开，
   * 这样用户可以用已保存的密码、密码管理器，且不把密码输进应用内窗口。
   */
  openExternal: 'window:openExternal',
  /**
   * 浏览器标签相关的原生能力（内置浏览器 AI 工具需要）：
   * - 弹窗处理：原生 alert/confirm/prompt 只能在主进程侧拦截
   * - 文件上传：input[type=file] 要用 CDP 设置文件
   * - 截图：webContents.capturePage
   */
  setDialogHandler: 'window:setDialogHandler',
  uploadFileToWebview: 'window:uploadFileToWebview',
  captureWebview: 'window:captureWebview',
} as const

/**
 * 加密存储通道。
 *
 * 用 Electron `safeStorage`（Windows 走 DPAPI，macOS 走 Keychain）加密
 * 敏感字符串，避免 API Key、登录令牌明文落在 localStorage / 磁盘上。
 * 加密后的密文由渲染层自己持久化（通常是 localStorage），
 * 主进程不保存任何数据，也不做额外的状态管理。
 */
export const SECRET_CHANNELS = {
  /** 是否可用（部分 Linux 无 keyring 时不可用） */
  isAvailable: 'secret:isAvailable',
  encrypt: 'secret:encrypt',
  decrypt: 'secret:decrypt',
} as const

/** 窗口外壳参数：主题切换时同步，否则窗口边缘/按钮区会透出反色 */
export interface WindowChromeParams {
  /** 窗口背景色（#rrggbb），与 --bg-frame 同值 */
  backgroundColor: string
  /** Windows titleBarOverlay：按钮区底色 */
  overlayColor: string
  /** Windows titleBarOverlay：窗口按钮符号色 */
  overlaySymbolColor: string
  /** 标题栏高度，需与 overlay 高度一致 */
  titleBarHeight: number
}

/** 代码索引通道 */
export const INDEX_CHANNELS = {
  /** 构建/重建索引 */
  build: 'index:build',
  /** 索引状态 */
  stats: 'index:stats',
  /** 检索 */
  search: 'index:search',
  /** 查找符号定义 */
  findSymbol: 'index:findSymbol',
  /** 文件变更后增量重建 */
  reindex: 'index:reindex',
  /** 清空索引 */
  clear: 'index:clear',
} as const

/**
 * 本地会话存储通道。
 *
 * 为什么放在本地而不是服务端：
 * 完整消息链包含工具结果（整份文件内容、命令输出），单个会话可达数十 MB。
 * Trae 的做法也是「完整链留本地、服务端只收摘要」——服务端不承担存储压力，
 * 文件内容也不会落到服务端磁盘（与 diff 只传片段是同一条隐私红线）。
 *
 * 存储形态：userData/conversations/<conversationId>.json，
 * 每个会话一个文件，写入用「临时文件 + rename」保证原子性。
 */
export const CHAT_CHANNELS = {
  /** 读取某会话的完整消息链，不存在返回 null */
  load: 'chat:load',
  /** 保存（覆盖）某会话的完整消息链 */
  save: 'chat:save',
  /** 删除某会话的本地记录 */
  delete: 'chat:delete',
  /** 列出本地已存会话的 id 与更新时间（供历史面板合并展示） */
  list: 'chat:list',
} as const

/**
 * 技能通道。
 *
 * 技能是「目录 + SKILL.md」，清单只暴露 name / description，
 * 正文按需读取（两阶段加载）。扫描与读取都在主进程完成，
 * 渲染层只传技能名与技能目录内的相对文档路径——**不接受绝对路径**，
 * 否则这个通道就变成了任意文件读取。
 */
export const SKILL_CHANNELS = {
  /** 列出可用技能（项目级 + 用户级） */
  list: 'skills:list',
  /** 读取技能正文或其参考文档 */
  read: 'skills:read',
  /** 安装/更新平台技能到用户级目录（写 SKILL.md + 版本记录） */
  install: 'skills:install',
  /** 卸载用户级技能（删除整个技能目录） */
  uninstall: 'skills:uninstall',
  /** 读取已安装版本记录（name → version） */
  installed: 'skills:installed',
} as const

/** 技能清单项 */
export interface SkillSummary {
  /** 扫描标识：`project:<目录名>` 或 `user:<目录名>` */
  id: string
  /** frontmatter 的 name（缺失时用目录名） */
  name: string
  /** frontmatter 的 description，用于注入系统提示 */
  description: string
  /** 来源：项目级优先于用户级 */
  source: 'project' | 'user'
  /**
   * 依赖的外部命令（frontmatter 的 metadata.requires.bins）。
   *
   * Trae 生态用它声明「本技能需要哪些命令行工具」，如 ["lark-cli"]。
   * 只做展示与注入，不主动检查是否已安装——模型执行时自然会遇到
   * command not found，那时它已经知道该装什么。
   */
  bins?: string[]
  /**
   * 环境要求（frontmatter 的 compatibility）。
   *
   * Agent Skills 开放标准的字段，自由文本，如「Requires Python 3.14+」。
   * 无法可靠拆成命令列表，因此原样展示。
   */
  compatibility?: string
  /** 许可证声明（frontmatter 的 license），用于提示商业授权 */
  license?: string
}

/** 技能读取结果 */
export interface SkillReadResult {
  name: string
  description: string
  source: 'project' | 'user'
  /** 实际读取的文件（相对技能目录） */
  file: string
  /** 正文（已按字符上限截断） */
  content: string
  /** 技能目录下可读的 .md 文档清单 */
  docs: string[]
  /** 是否因过长被截断 */
  truncated: boolean
  /** 依赖的外部命令（同 SkillSummary.bins） */
  bins?: string[]
  /** 环境要求（同 SkillSummary.compatibility） */
  compatibility?: string
}

/** 技能的附加文件（references/ 下的参考文档） */
export interface SkillFilePayload {
  /** 技能目录内的相对路径，如 references/api.md */
  path: string
  content: string
}

/** 安装平台技能的参数 */
export interface SkillInstallParams {
  /** 项目根目录：技能装到 `<root>/.zhiyao/skills/<name>/` */
  root: string
  /** 技能标识，同时作为目录名 */
  name: string
  /** 展示名（写进 frontmatter 之外的注释，便于用户识别来源） */
  title: string
  /** 注入系统提示的描述 */
  description: string
  /** SKILL.md 正文（不含 frontmatter，由主进程拼装） */
  content: string
  /** 版本号，用于更新检查 */
  version: string
  /** 附加文件（可选）：references/ 下的参考文档 */
  files?: SkillFilePayload[]
}

/** 已安装技能的本地记录 */
export interface InstalledSkillRecord {
  name: string
  title: string
  version: string
  /** 安装时间（毫秒） */
  installedAt: number
}

/** 暴露给渲染进程的技能 API */
export interface DesktopSkillsAPI {
  list(params: { root: string }): Promise<IpcResult<SkillSummary[]>>
  read(params: { root: string; name: string; file?: string }): Promise<IpcResult<SkillReadResult>>
  /** 安装/更新到项目技能目录（已存在则覆盖） */
  install(params: SkillInstallParams): Promise<IpcResult<InstalledSkillRecord>>
  /** 卸载项目技能（同名用户级历史安装一并清理） */
  uninstall(params: { root: string; name: string }): Promise<IpcResult<null>>
  /** 读取已安装记录（用于版本比对） */
  installed(params: { root: string }): Promise<IpcResult<InstalledSkillRecord[]>>
}

/**
 * 本地会话文件格式。
 *
 * key 而不是数字 id：平台模型会话能用服务端 id（`s_<id>`），
 * 但 BYOK（自定义模型直连上游）根本不经过服务端，永远拿不到服务端 id。
 * 统一用字符串 key 才能让两类会话都存在本地。
 */
export interface StoredConversation {
  /** 会话 key：`s_<服务端id>` 或 `l_<本地时间戳>` */
  key: string
  /** 会话标题（BYOK 会话没有服务端标题，用首条用户消息生成） */
  title: string
  /** 完整消息链（含 assistant.tool_calls 与配对 tool 消息） */
  messages: StoredChatMessage[]
  /** 最后写入时间（毫秒） */
  updatedAt: number
}

/** 本地存储的单条消息（只保留回放需要的字段，不存图片 base64） */
export interface StoredChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | null
  /** assistant 的工具调用（OpenAI 格式） */
  tool_calls?: unknown
  /** tool 消息对应的调用 id */
  tool_call_id?: string | null
}

/** 本地会话列表项 */
export interface StoredConversationSummary {
  key: string
  title: string
  updatedAt: number
  messageCount: number
}

/** 暴露给渲染进程的本地会话存储 API */
export interface DesktopChatStoreAPI {
  load(key: string): Promise<IpcResult<StoredConversation | null>>
  save(conversation: StoredConversation): Promise<IpcResult<{ key: string; bytes: number }>>
  delete(key: string): Promise<IpcResult<null>>
  list(): Promise<IpcResult<StoredConversationSummary[]>>
}

/** 目录项 */
export interface FsDirEntry {
  name: string
  /** 相对项目根的路径，统一用 / 分隔 */
  path: string
  type: 'file' | 'dir'
  size: number
}

/** 文件元信息 */
export interface FsStat {
  path: string
  size: number
  isDirectory: boolean
  modifiedAt: number
}

/** 搜索结果项 */
export interface FsSearchHit {
  path: string
  line: number
  /** 命中行内容（已截断） */
  text: string
  /** 命中行前后的上下文行（仅在请求 contextLines 时返回） */
  context?: Array<{ line: number; text: string }>
}

/** 统一 IPC 返回结构：成功带 data，失败带 error */
export type IpcResult<T> = { ok: true; data: T } | { ok: false; error: string }

/** 读取文件参数 */
export interface ReadFileParams {
  /** 项目根目录（绝对路径） */
  root: string
  /** 项目相对路径 */
  path: string
  /** 起始行（0 基），可选 */
  offset?: number
  /** 读取行数，可选 */
  limit?: number
}

/** 写入文件参数 */
export interface WriteFileParams {
  root: string
  path: string
  content: string
}

/** 路径参数（exists / list / delete / stat） */
export interface PathParams {
  root: string
  path: string
}

/** 重命名参数 */
export interface RenameParams {
  root: string
  from: string
  to: string
}

/** 搜索参数 */
export interface SearchParams {
  root: string
  query: string
  /** 搜索路径（相对），默认全项目 */
  path?: string
  /** 文件通配符，如 *.ts */
  glob?: string
  /** 最大结果数，默认 50 */
  limit?: number
  /** 是否按正则解析（false 时按字面量匹配） */
  regex?: boolean
  /** 是否区分大小写 */
  caseSensitive?: boolean
  /** 全词匹配 */
  wholeWord?: boolean
  /** 命中行前后各取多少行上下文，默认 0（不返回） */
  contextLines?: number
  /**
   * 只按文件名匹配，不搜文件内容。
   *
   * 与「搜内容」是两种完全不同的检索：
   * - 内容检索：在文件里找字符串（Grep）
   * - 文件名检索：按 glob/子串找路径（Glob）
   * 模型这两种需求都会提，合成一个参数会导致「想找 Button.tsx 却在搜内容」。
   */
  matchPath?: boolean
}

/** 文件名匹配结果项 */
export interface FsFileHit {
  /** 项目相对路径 */
  path: string
  /** 文件名 */
  name: string
  type: 'file' | 'dir'
  size: number
  /** 修改时间戳（毫秒），用于按「最近修改」排序 */
  mtime: number
}

/** 按文件名查找参数 */
export interface FindFilesParams {
  root: string
  /** 匹配模式：支持 * 与 ?（如 *.test.ts、Button*.tsx）；无通配符时按子串匹配 */
  pattern: string
  /** 搜索起点（项目相对路径），默认项目根 */
  path?: string
  /** 最大结果数，默认 100 */
  limit?: number
  /** 是否包含目录，默认 false */
  includeDirs?: boolean
}

/** 读取文件结果 */
export interface ReadFileResult {
  content: string
  /** 文件总行数（便于调用方判断是否读完） */
  totalLines: number
  /** 实际返回的起始行 */
  offset: number
}

/** 读取图片参数 */
export interface ReadImageParams {
  root: string
  path: string
}

/** 读取图片结果 */
export interface ReadImageResult {
  /** MIME 类型，如 image/png */
  mimeType: string
  /** base64 编码（不含 data: 前缀） */
  data: string
  /** 原始字节数 */
  bytes: number
  /** 项目相对路径 */
  path: string
}

/** 暴露给渲染进程的 fs API */
export interface DesktopFsAPI {
  readFile(params: ReadFileParams): Promise<IpcResult<ReadFileResult>>
  /** 读取图片并编码为 base64（多模态输入） */
  readImage(params: ReadImageParams): Promise<IpcResult<ReadImageResult>>
  writeFile(params: WriteFileParams): Promise<IpcResult<{ path: string; bytes: number }>>
  exists(params: PathParams): Promise<IpcResult<boolean>>
  list(params: PathParams): Promise<IpcResult<FsDirEntry[]>>
  delete(params: PathParams): Promise<IpcResult<{ path: string }>>
  rename(params: RenameParams): Promise<IpcResult<{ path: string }>>
  /**
   * 复制文件或目录（目录递归）。
   *
   * 剪切/粘贴在渲染层实现：剪切 = 复制 + 删除，两步都是已有能力，
   * 不需要再开一个「移动」通道（少一条能删数据的 IPC 就少一分风险）。
   */
  copy(params: RenameParams): Promise<IpcResult<{ path: string }>>
  search(params: SearchParams): Promise<IpcResult<FsSearchHit[]>>
  /**
   * 按文件名/路径查找文件（不读文件内容）。
   *
   * 与 search 分开的理由：search 要读盘、逐行匹配，找文件时是纯浪费；
   * 这里只走目录遍历 + 名称匹配，快一个数量级。
   */
  findFiles(params: FindFilesParams): Promise<IpcResult<FsFileHit[]>>
  stat(params: PathParams): Promise<IpcResult<FsStat>>
  /** 创建目录（递归） */
  mkdir(params: PathParams): Promise<IpcResult<{ path: string }>>
  /** 监听项目根目录变化（递归），返回取消订阅函数 */
  watch(params: { root: string }, handler: (event: FsChangeEvent) => void): Promise<() => void>
}

/** 文件变化事件 */
export interface FsChangeEvent {
  /** 变化类型 */
  type: 'add' | 'change' | 'unlink'
  /** 项目相对路径 */
  path: string
}

/** 命令执行参数 */
export interface RunCommandParams {
  /** 工作目录（绝对路径，由调用方保证已校验） */
  cwd: string
  command: string
  /** 超时毫秒，默认 120000 */
  timeoutMs?: number
}

/** 命令执行结果 */
export interface RunCommandResult {
  stdout: string
  stderr: string
  exitCode: number
  /** 是否超时被杀 */
  timedOut: boolean
}

/** 暴露给渲染进程的 shell API */
export interface DesktopShellAPI {
  runCommand(params: RunCommandParams): Promise<IpcResult<RunCommandResult>>
  /** 打开系统文件夹选择对话框，取消返回 null */
  openFolderDialog(): Promise<IpcResult<string | null>>
  /**
   * 打开系统文件选择对话框选附件，并直接读出内容。
   *
   * 与 fs.readImage 的区别：那个要求路径在项目根目录内（AI 工具用），
   * 这个是用户手动选文件（可能在桌面、下载目录），因此单独走一个通道，
   * 并且把「选文件」与「读内容」合成一次调用——分两步会让用户
   * 选完还要再传一次绝对路径，多一次 IPC 往返也更容易出错。
   *
   * 返回三种形态（见 PickedAttachment）：
   * - image：读成 base64，走多模态附件
   * - text：读成字符串，由渲染层拼进 prompt
   * - rejected：二进制 / 过大 / 读不出，带原因供 UI 提示
   *
   * 取消返回空数组。
   */
  pickAttachments(): Promise<IpcResult<PickedAttachment[]>>
  /**
   * 在系统文件管理器中显示并选中目标（VS Code 的「在文件资源管理器中显示」）。
   *
   * 传绝对路径：调用方用项目根 + 相对路径拼好再传，
   * 主进程侧再校验一次「必须在项目根内」，避免渲染层被注入后
   * 用它去探测任意磁盘位置。
   */
  showItemInFolder(params: { root: string; path: string }): Promise<IpcResult<null>>
}

/** 图片附件（已读成 base64，走多模态输入） */
export interface PickedImage {
  kind: 'image'
  /** 原始绝对路径，仅用于 UI 展示文件名与去重 */
  path: string
  /** 文件名（含扩展名） */
  name: string
  /** MIME 类型，如 image/png */
  mimeType: string
  /** base64 编码（不含 data: 前缀） */
  data: string
  /** 原始字节数 */
  bytes: number
}

/**
 * 文本附件（已读成字符串，由渲染层拼进 prompt）。
 *
 * 为什么不走 base64 当「附件」传给模型：多模态协议只认图片，
 * 文本塞进 base64 字段模型看到的是乱码。正确做法是读成文本
 * 拼进消息内容，模型才能真的「读懂」代码。
 */
export interface PickedText {
  kind: 'text'
  path: string
  name: string
  /** 文件文本内容（已做大小与行数截断，见 MAX_TEXT_BYTES） */
  content: string
  /** 原始字节数 */
  bytes: number
  /** 是否因过大被截断（UI 需要提示用户） */
  truncated: boolean
}

/** 无法作为附件发送的文件（二进制 / 超大），带原因供 UI 提示 */
export interface PickedRejected {
  kind: 'rejected'
  path: string
  name: string
  reason: string
}

export type PickedAttachment = PickedImage | PickedText | PickedRejected

// ==================== 网络 ====================

/** 抓取网页参数 */
export interface FetchPageParams {
  url: string
  /** 超时毫秒，默认 20000 */
  timeoutMs?: number
}

/** 抓取网页结果 */
export interface FetchPageResult {
  /** 最终 URL（跟随重定向后） */
  url: string
  status: number
  contentType: string
  /** 正文（HTML 已转纯文本） */
  text: string
  truncated: boolean
  bytes: number
}

/** 暴露给渲染进程的网络 API */
export interface DesktopNetAPI {
  fetchPage(params: FetchPageParams): Promise<IpcResult<FetchPageResult>>
}

// ==================== MCP ====================

/** MCP 传输方式 */
export type McpTransport = 'sse' | 'streamable' | 'stdio'

/** MCP 服务器配置（与后端 McpServer 表字段对齐，env 已解密） */
export interface McpServerConfig {
  /** 服务器 id（后端主键），用作连接池 key */
  id: number
  name: string
  transport: McpTransport
  /** HTTP 传输的地址 */
  url: string | null
  /** stdio 传输的命令 */
  command: string | null
  /** stdio 参数（JSON 数组字符串） */
  args: string | null
  /** 环境变量（stdio 传给子进程；HTTP 传输里含凭据时转 Bearer 头） */
  env: Record<string, string> | null
}

/** MCP 工具定义（来自服务器 tools/list） */
export interface McpToolDef {
  name: string
  description?: string
  inputSchema?: Record<string, unknown>
}

/** 连接 / 列出工具的结果 */
export interface McpConnectResult {
  ok: boolean
  tools?: McpToolDef[]
  error?: string
}

/** 调用工具的结果 */
export interface McpCallResult {
  ok: boolean
  result?: unknown
  error?: string
}

/** 暴露给渲染进程的 MCP API */
export interface DesktopMcpAPI {
  connect(config: McpServerConfig): Promise<McpConnectResult>
  listTools(config: McpServerConfig): Promise<McpConnectResult>
  callTool(
    config: McpServerConfig,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<McpCallResult>
  close(serverId: number): Promise<void>
}

// ==================== 终端 ====================

/** 创建终端参数 */
export interface TerminalCreateParams {
  /** 终端唯一 id，由渲染层生成 */
  id: string
  /** 工作目录（绝对路径） */
  cwd: string
  cols?: number
  rows?: number
}

/** 终端数据事件 */
export interface TerminalDataEvent {
  id: string
  data: string
}

/** 终端退出事件 */
export interface TerminalExitEvent {
  id: string
  exitCode: number
}

/** 暴露给渲染进程的终端 API */
export interface DesktopTerminalAPI {
  create(params: TerminalCreateParams): Promise<IpcResult<{ id: string }>>
  write(id: string, data: string): Promise<IpcResult<null>>
  resize(id: string, cols: number, rows: number): Promise<IpcResult<null>>
  kill(id: string): Promise<IpcResult<null>>
  /** 订阅终端输出，返回取消订阅函数 */
  onData(handler: (event: TerminalDataEvent) => void): () => void
  /** 订阅终端退出，返回取消订阅函数 */
  onExit(handler: (event: TerminalExitEvent) => void): () => void
}

// ==================== Git ====================

/** Git 文件状态 */
export interface GitFileStatus {
  /** 相对路径 */
  path: string
  /** 暂存区状态（M/A/D/R/??/空） */
  index: string
  /** 工作区状态 */
  worktree: string
}

/** Git 状态摘要 */
export interface GitStatusResult {
  /** 是否 Git 仓库 */
  isRepo: boolean
  /** 当前分支 */
  branch: string | null
  /** 上游分支（如 origin/main） */
  upstream: string | null
  /** 领先/落后提交数 */
  ahead: number
  behind: number
  /** 文件状态列表 */
  files: GitFileStatus[]
  /** 是否有未提交改动 */
  clean: boolean
}

/** Git 分支信息 */
export interface GitBranch {
  name: string
  current: boolean
  remote: boolean
}

/** Git 提交记录 */
export interface GitCommit {
  hash: string
  shortHash: string
  author: string
  date: string
  message: string
}

/** 暴露给渲染进程的 Git API */
export interface DesktopGitAPI {
  status(params: { root: string }): Promise<IpcResult<GitStatusResult>>
  stage(params: { root: string; paths: string[] }): Promise<IpcResult<null>>
  unstage(params: { root: string; paths: string[] }): Promise<IpcResult<null>>
  commit(params: { root: string; message: string }): Promise<IpcResult<{ hash: string }>>
  branches(params: { root: string }): Promise<IpcResult<GitBranch[]>>
  checkout(params: { root: string; branch: string }): Promise<IpcResult<null>>
  createBranch(params: { root: string; name: string }): Promise<IpcResult<null>>
  diff(params: { root: string; path: string; staged?: boolean }): Promise<IpcResult<string>>
  log(params: { root: string; limit?: number }): Promise<IpcResult<GitCommit[]>>
}

// ==================== 代码索引 ====================

/** 符号种类 */
export type CodeSymbolKind =
  | 'function'
  | 'class'
  | 'interface'
  | 'type'
  | 'enum'
  | 'method'
  | 'variable'
  | 'struct'
  | 'trait'
  | 'module'
  | 'heading'

/** 代码符号 */
export interface CodeSymbol {
  name: string
  kind: CodeSymbolKind
  /** 定义行（1 起） */
  line: number
}

/** 索引统计 */
export interface IndexStats {
  files: number
  symbols: number
  updatedAt: number
}

/** 索引检索命中 */
export interface IndexSearchHit {
  path: string
  symbol: CodeSymbol | null
  score: number
  line: number
  snippet: string
}

/** 符号定义位置 */
export interface SymbolLocation {
  path: string
  symbol: CodeSymbol
}

/** 暴露给渲染进程的代码索引 API */
export interface DesktopIndexAPI {
  /** 构建索引（首次或强制重建） */
  build(params: { root: string }): Promise<IpcResult<IndexStats>>
  /** 当前索引状态（未构建返回 null） */
  stats(params: { root: string }): Promise<IpcResult<IndexStats | null>>
  /** BM25 检索 */
  search(params: { root: string; query: string; limit?: number }): Promise<IpcResult<IndexSearchHit[]>>
  /** 查找符号定义 */
  findSymbol(params: { root: string; name: string }): Promise<IpcResult<SymbolLocation[]>>
  /** 单文件增量重建 */
  reindex(params: { root: string; path: string }): Promise<IpcResult<null>>
  /** 清空索引 */
  clear(params: { root?: string }): Promise<IpcResult<null>>
}

/** 暴露给渲染进程的窗口外壳 API */
export interface DesktopWindowAPI {
  /** 同步窗口底色与 titleBarOverlay（主题切换时调用） */
  setChrome(params: WindowChromeParams): Promise<IpcResult<null>>
  /** 缩放（0.5–2），返回生效后的值 */
  setZoom(factor: number): Promise<IpcResult<number>>
  getZoom(): Promise<IpcResult<number>>
  openDevTools(): Promise<IpcResult<null>>
  close(): void
  /**
   * 用系统默认浏览器打开链接。
   *
   * 主进程只放行 http/https，其他协议（file://、javascript: 等）一律拒绝，
   * 避免渲染层被注入内容后借这个通道执行本机程序。
   */
  openExternal(url: string): Promise<IpcResult<null>>
  /** 设置下一次原生弹窗的处理方式（AI 在触发弹窗的点击前调用） */
  setDialogHandler(params: { accept: boolean; promptText?: string }): Promise<IpcResult<null>>
  /** 为内置浏览器的文件输入框选择本地文件 */
  uploadFileToWebview(params: {
    tabId: string
    index: number
    filePath: string
  }): Promise<IpcResult<null>>
  /** 截取内置浏览器当前页面，返回 PNG 的 base64 */
  captureWebview(params: { tabId: string }): Promise<IpcResult<string>>
}

/**
 * 暴露给渲染进程的加密存储 API。
 *
 * 明文只在渲染进程与主进程之间传递一次，密文（base64）由渲染层负责持久化。
 * `isAvailable()` 为 false 时（Linux 无 keyring），调用方必须拒绝保存敏感数据
 * 而不是降级成明文——那等于假装加密。
 */
export interface DesktopSecretAPI {
  isAvailable(): Promise<IpcResult<boolean>>
  /** 明文 → base64 密文 */
  encrypt(plaintext: string): Promise<IpcResult<string>>
  /** base64 密文 → 明文；解密失败返回 ok:false */
  decrypt(ciphertext: string): Promise<IpcResult<string>>
}
