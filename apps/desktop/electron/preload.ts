/**
 * Preload 脚本：通过 contextBridge 暴露白名单 API。
 *
 * 红线：只暴露显式声明的方法，不暴露 ipcRenderer 本体，
 * 防止渲染进程调用任意 IPC 通道。
 */

import { contextBridge, ipcRenderer } from 'electron'

import {
  CHAT_CHANNELS,
  FS_CHANNELS,
  GIT_CHANNELS,
  INDEX_CHANNELS,
  MCP_CHANNELS,
  NET_CHANNELS,
  SECRET_CHANNELS,
  SHELL_CHANNELS,
  SKILL_CHANNELS,
  TERMINAL_CHANNELS,
  WINDOW_CHANNELS,
  type DesktopChatStoreAPI,
  type DesktopFsAPI,
  type DesktopGitAPI,
  type DesktopIndexAPI,
  type DesktopMcpAPI,
  type DesktopNetAPI,
  type DesktopSecretAPI,
  type DesktopShellAPI,
  type DesktopSkillsAPI,
  type DesktopTerminalAPI,
  type DesktopWindowAPI,
  type FetchPageParams,
  type FetchPageResult,
  type FsChangeEvent,
  type FsDirEntry,
  type FsFileHit,
  type FsSearchHit,
  type FsStat,
  type FindFilesParams,
  type GitBranch,
  type GitCommit,
  type GitStatusResult,
  type IndexSearchHit,
  type IndexStats,
  type InstalledSkillRecord,
  type StoredConversation,
  type IpcResult,
  type McpCallResult,
  type McpConnectResult,
  type McpServerConfig,
  type PathParams,
  type PickedAttachment,
  type ReadFileParams,
  type ReadFileResult,
  type ReadImageParams,
  type ReadImageResult,
  type RenameParams,
  type RunCommandParams,
  type RunCommandResult,
  type SearchParams,
  type SkillReadResult,
  type SkillSummary,
  type SymbolLocation,
  type TerminalCreateParams,
  type TerminalDataEvent,
  type TerminalExitEvent,
  type WriteFileParams,
} from '../shared/ipc.js'

/** 应用信息 */
export interface AppInfo {
  version: string
  platform: NodeJS.Platform
}

/** 文件系统 API 实现：每个方法只绑定一个固定通道 */
const fsAPI: DesktopFsAPI = {
  readFile: (params: ReadFileParams) =>
    ipcRenderer.invoke(FS_CHANNELS.readFile, params) as Promise<IpcResult<ReadFileResult>>,

  readImage: (params: ReadImageParams) =>
    ipcRenderer.invoke(FS_CHANNELS.readImage, params) as Promise<IpcResult<ReadImageResult>>,

  writeFile: (params: WriteFileParams) =>
    ipcRenderer.invoke(FS_CHANNELS.writeFile, params) as Promise<
      IpcResult<{ path: string; bytes: number }>
    >,

  exists: (params: PathParams) =>
    ipcRenderer.invoke(FS_CHANNELS.exists, params) as Promise<IpcResult<boolean>>,

  list: (params: PathParams) =>
    ipcRenderer.invoke(FS_CHANNELS.list, params) as Promise<IpcResult<FsDirEntry[]>>,

  delete: (params: PathParams) =>
    ipcRenderer.invoke(FS_CHANNELS.delete, params) as Promise<IpcResult<{ path: string }>>,

  rename: (params: RenameParams) =>
    ipcRenderer.invoke(FS_CHANNELS.rename, params) as Promise<IpcResult<{ path: string }>>,

  copy: (params: RenameParams) =>
    ipcRenderer.invoke(FS_CHANNELS.copy, params) as Promise<IpcResult<{ path: string }>>,

  search: (params: SearchParams) =>
    ipcRenderer.invoke(FS_CHANNELS.search, params) as Promise<IpcResult<FsSearchHit[]>>,

  findFiles: (params: FindFilesParams) =>
    ipcRenderer.invoke(FS_CHANNELS.findFiles, params) as Promise<IpcResult<FsFileHit[]>>,

  stat: (params: PathParams) =>
    ipcRenderer.invoke(FS_CHANNELS.stat, params) as Promise<IpcResult<FsStat>>,

  mkdir: (params: PathParams) =>
    ipcRenderer.invoke(FS_CHANNELS.mkdir, params) as Promise<IpcResult<{ path: string }>>,

  watch: async (
    params: { root: string },
    handler: (event: FsChangeEvent) => void,
  ): Promise<() => void> => {
    const result = (await ipcRenderer.invoke(FS_CHANNELS.watch, params)) as IpcResult<null>
    if (!result.ok) {
      throw new Error(result.error)
    }

    const listener = (_: unknown, payload: FsChangeEvent) => handler(payload)
    ipcRenderer.on(FS_CHANNELS.changed, listener)

    return () => {
      ipcRenderer.removeListener(FS_CHANNELS.changed, listener)
      void ipcRenderer.invoke(FS_CHANNELS.unwatch, params)
    }
  },
}

/** Shell API 实现 */
const shellAPI: DesktopShellAPI = {
  runCommand: (params: RunCommandParams) =>
    ipcRenderer.invoke(SHELL_CHANNELS.runCommand, params) as Promise<
      IpcResult<RunCommandResult>
    >,

  openFolderDialog: () =>
    ipcRenderer.invoke(SHELL_CHANNELS.openFolderDialog) as Promise<IpcResult<string | null>>,

  pickAttachments: () =>
    ipcRenderer.invoke(SHELL_CHANNELS.pickAttachments) as Promise<IpcResult<PickedAttachment[]>>,

  showItemInFolder: (params: { root: string; path: string }) =>
    ipcRenderer.invoke(SHELL_CHANNELS.showItemInFolder, params) as Promise<IpcResult<null>>,
}

/** 终端 API 实现 */
const terminalAPI: DesktopTerminalAPI = {
  create: (params: TerminalCreateParams) =>
    ipcRenderer.invoke(TERMINAL_CHANNELS.create, params) as Promise<IpcResult<{ id: string }>>,

  write: (id: string, data: string) =>
    ipcRenderer.invoke(TERMINAL_CHANNELS.write, { id, data }) as Promise<IpcResult<null>>,

  resize: (id: string, cols: number, rows: number) =>
    ipcRenderer.invoke(TERMINAL_CHANNELS.resize, { id, cols, rows }) as Promise<IpcResult<null>>,

  kill: (id: string) =>
    ipcRenderer.invoke(TERMINAL_CHANNELS.kill, { id }) as Promise<IpcResult<null>>,

  onData: (handler: (event: TerminalDataEvent) => void) => {
    const listener = (_: unknown, payload: TerminalDataEvent) => handler(payload)
    ipcRenderer.on(TERMINAL_CHANNELS.data, listener)
    return () => ipcRenderer.removeListener(TERMINAL_CHANNELS.data, listener)
  },

  onExit: (handler: (event: TerminalExitEvent) => void) => {
    const listener = (_: unknown, payload: TerminalExitEvent) => handler(payload)
    ipcRenderer.on(TERMINAL_CHANNELS.exit, listener)
    return () => ipcRenderer.removeListener(TERMINAL_CHANNELS.exit, listener)
  },
}

/** Git API 实现 */
const gitAPI: DesktopGitAPI = {
  status: (params) =>
    ipcRenderer.invoke(GIT_CHANNELS.status, params) as Promise<IpcResult<GitStatusResult>>,

  stage: (params) =>
    ipcRenderer.invoke(GIT_CHANNELS.stage, params) as Promise<IpcResult<null>>,

  unstage: (params) =>
    ipcRenderer.invoke(GIT_CHANNELS.unstage, params) as Promise<IpcResult<null>>,

  commit: (params) =>
    ipcRenderer.invoke(GIT_CHANNELS.commit, params) as Promise<IpcResult<{ hash: string }>>,

  branches: (params) =>
    ipcRenderer.invoke(GIT_CHANNELS.branches, params) as Promise<IpcResult<GitBranch[]>>,

  checkout: (params) =>
    ipcRenderer.invoke(GIT_CHANNELS.checkout, params) as Promise<IpcResult<null>>,

  createBranch: (params) =>
    ipcRenderer.invoke(GIT_CHANNELS.createBranch, params) as Promise<IpcResult<null>>,

  diff: (params) =>
    ipcRenderer.invoke(GIT_CHANNELS.diff, params) as Promise<IpcResult<string>>,

  log: (params) =>
    ipcRenderer.invoke(GIT_CHANNELS.log, params) as Promise<IpcResult<GitCommit[]>>,
}

/** 代码索引 API 实现 */
const indexAPI: DesktopIndexAPI = {
  build: (params) =>
    ipcRenderer.invoke(INDEX_CHANNELS.build, params) as Promise<IpcResult<IndexStats>>,

  stats: (params) =>
    ipcRenderer.invoke(INDEX_CHANNELS.stats, params) as Promise<IpcResult<IndexStats | null>>,

  search: (params) =>
    ipcRenderer.invoke(INDEX_CHANNELS.search, params) as Promise<IpcResult<IndexSearchHit[]>>,

  findSymbol: (params) =>
    ipcRenderer.invoke(INDEX_CHANNELS.findSymbol, params) as Promise<IpcResult<SymbolLocation[]>>,

  reindex: (params) =>
    ipcRenderer.invoke(INDEX_CHANNELS.reindex, params) as Promise<IpcResult<null>>,

  clear: (params) =>
    ipcRenderer.invoke(INDEX_CHANNELS.clear, params) as Promise<IpcResult<null>>,
}

/** 本地会话存储 API 实现 */
const chatStoreAPI: DesktopChatStoreAPI = {
  load: (key) =>
    ipcRenderer.invoke(CHAT_CHANNELS.load, { key }) as Promise<
      IpcResult<StoredConversation | null>
    >,

  save: (conversation) =>
    ipcRenderer.invoke(CHAT_CHANNELS.save, conversation) as Promise<
      IpcResult<{ key: string; bytes: number }>
    >,

  delete: (key) =>
    ipcRenderer.invoke(CHAT_CHANNELS.delete, { key }) as Promise<IpcResult<null>>,

  list: () =>
    ipcRenderer.invoke(CHAT_CHANNELS.list) as Promise<
      IpcResult<Array<{ key: string; title: string; updatedAt: number; messageCount: number }>>
    >,
}

/** 技能 API 实现 */
const skillsAPI: DesktopSkillsAPI = {
  list: (params) =>
    ipcRenderer.invoke(SKILL_CHANNELS.list, params) as Promise<IpcResult<SkillSummary[]>>,

  read: (params) =>
    ipcRenderer.invoke(SKILL_CHANNELS.read, params) as Promise<IpcResult<SkillReadResult>>,

  install: (params) =>
    ipcRenderer.invoke(SKILL_CHANNELS.install, params) as Promise<
      IpcResult<InstalledSkillRecord>
    >,

  uninstall: (params) =>
    ipcRenderer.invoke(SKILL_CHANNELS.uninstall, params) as Promise<IpcResult<null>>,

  installed: (params) =>
    ipcRenderer.invoke(SKILL_CHANNELS.installed, params) as Promise<
      IpcResult<InstalledSkillRecord[]>
    >,
}

/** 窗口外壳 API 实现 */
const windowAPI: DesktopWindowAPI = {
  setChrome: (params) =>
    ipcRenderer.invoke(WINDOW_CHANNELS.setChrome, params) as Promise<IpcResult<null>>,

  setZoom: (factor) =>
    ipcRenderer.invoke(WINDOW_CHANNELS.setZoom, factor) as Promise<IpcResult<number>>,

  getZoom: () => ipcRenderer.invoke(WINDOW_CHANNELS.getZoom) as Promise<IpcResult<number>>,

  openDevTools: () => ipcRenderer.invoke(WINDOW_CHANNELS.openDevTools) as Promise<IpcResult<null>>,

  openExternal: (url) =>
    ipcRenderer.invoke(WINDOW_CHANNELS.openExternal, url) as Promise<IpcResult<null>>,

  setDialogHandler: (params) =>
    ipcRenderer.invoke(WINDOW_CHANNELS.setDialogHandler, params) as Promise<IpcResult<null>>,

  uploadFileToWebview: (params) =>
    ipcRenderer.invoke(WINDOW_CHANNELS.uploadFileToWebview, params) as Promise<IpcResult<null>>,

  captureWebview: (params) =>
    ipcRenderer.invoke(WINDOW_CHANNELS.captureWebview, params) as Promise<IpcResult<string>>,

  close: () => ipcRenderer.send(WINDOW_CHANNELS.close),
}

/** 网络 API 实现 */
const netAPI: DesktopNetAPI = {
  fetchPage: (params: FetchPageParams) =>
    ipcRenderer.invoke(NET_CHANNELS.fetchPage, params) as Promise<IpcResult<FetchPageResult>>,
}

/** 加密存储 API 实现 */
const secretAPI: DesktopSecretAPI = {
  isAvailable: () =>
    ipcRenderer.invoke(SECRET_CHANNELS.isAvailable) as Promise<IpcResult<boolean>>,

  encrypt: (plaintext: string) =>
    ipcRenderer.invoke(SECRET_CHANNELS.encrypt, plaintext) as Promise<IpcResult<string>>,

  decrypt: (ciphertext: string) =>
    ipcRenderer.invoke(SECRET_CHANNELS.decrypt, ciphertext) as Promise<IpcResult<string>>,
}

/** MCP API 实现 */
const mcpAPI: DesktopMcpAPI = {
  connect: (config: McpServerConfig) =>
    ipcRenderer.invoke(MCP_CHANNELS.connect, config) as Promise<McpConnectResult>,

  listTools: (config: McpServerConfig) =>
    ipcRenderer.invoke(MCP_CHANNELS.listTools, config) as Promise<McpConnectResult>,

  callTool: (config: McpServerConfig, toolName: string, args: Record<string, unknown>) =>
    ipcRenderer.invoke(MCP_CHANNELS.callTool, config, toolName, args) as Promise<McpCallResult>,

  close: async (serverId: number) => {
    await ipcRenderer.invoke(MCP_CHANNELS.close, serverId)
  },
}

const desktopAPI = {
  /** 获取应用信息 */
  getAppInfo: (): AppInfo => ({
    version: process.versions.electron,
    platform: process.platform,
  }),

  /** 文件系统 */
  fs: fsAPI,

  /** 命令执行与对话框 */
  shell: shellAPI,

  /** 终端（PTY） */
  terminal: terminalAPI,

  /** Git */
  git: gitAPI,

  /** 代码索引 */
  index: indexAPI,

  /** 本地会话存储（完整消息链） */
  chatStore: chatStoreAPI,

  /** 网络抓取 */
  net: netAPI,

  /** 加密存储（safeStorage） */
  secret: secretAPI,

  /** MCP 服务器 */
  mcp: mcpAPI,

  /** 技能（项目级 + 用户级） */
  skills: skillsAPI,

  /** 窗口外壳 */
  window: windowAPI,
}

contextBridge.exposeInMainWorld('desktopAPI', desktopAPI)

export type DesktopAPI = typeof desktopAPI
