/**
 * IPC 处理器注册。
 *
 * 统一包装：任何异常都转为 { ok: false, error } 返回，
 * 不让主进程因单个调用崩溃，同时避免把堆栈暴露给渲染进程。
 */

import { ipcMain } from 'electron'

import {
  CHAT_CHANNELS,
  FS_CHANNELS,
  GIT_CHANNELS,
  INDEX_CHANNELS,
  MCP_CHANNELS,
  NET_CHANNELS,
  SHELL_CHANNELS,
  SKILL_CHANNELS,
  TERMINAL_CHANNELS,
  type FetchPageParams,
  type FetchPageResult,
  type FindFilesParams,
  type GitBranch,
  type GitCommit,
  type GitStatusResult,
  type InstalledSkillRecord,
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
  type SkillInstallParams,
  type SkillReadResult,
  type SkillSummary,
  type StoredConversation,
  type TerminalCreateParams,
  type WriteFileParams,
} from '../../shared/ipc.js'
import * as chatStore from './chatStore.js'
import * as codeIndex from './codeIndex.js'
import * as fsService from './fs.js'
import * as gitService from './git.js'
import * as mcpService from './mcp.js'
import * as netService from './net.js'
import * as shellService from './shell.js'
import * as skillsService from './skills.js'
import * as terminalService from './terminal.js'
import { registerSecretHandlers } from './secret.js'
import { registerWindowHandlers } from './window.js'

/** 统一包装处理函数，捕获异常并转为结构化结果 */
function wrap<TArgs, TResult>(
  handler: (args: TArgs) => Promise<TResult>,
): (event: unknown, args: TArgs) => Promise<IpcResult<TResult>> {
  return async (_event, args) => {
    try {
      const data = await handler(args)
      return { ok: true, data }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      return { ok: false, error: message }
    }
  }
}

/** 注册 fs 相关 IPC 处理器。 */
export function registerFsHandlers(): void {
  ipcMain.handle(
    FS_CHANNELS.readFile,
    wrap<ReadFileParams, ReadFileResult>((args) => fsService.readFile(args)),
  )

  ipcMain.handle(
    FS_CHANNELS.readImage,
    wrap<ReadImageParams, ReadImageResult>((args) => fsService.readImage(args)),
  )

  ipcMain.handle(
    FS_CHANNELS.writeFile,
    wrap<WriteFileParams, { path: string; bytes: number }>((args) => fsService.writeFile(args)),
  )

  ipcMain.handle(
    FS_CHANNELS.exists,
    wrap<PathParams, boolean>((args) => fsService.exists(args.root, args.path)),
  )

  ipcMain.handle(
    FS_CHANNELS.list,
    wrap<PathParams, Awaited<ReturnType<typeof fsService.list>>>((args) =>
      fsService.list(args.root, args.path),
    ),
  )

  ipcMain.handle(
    FS_CHANNELS.delete,
    wrap<PathParams, { path: string }>((args) => fsService.remove(args.root, args.path)),
  )

  ipcMain.handle(
    FS_CHANNELS.rename,
    wrap<RenameParams, { path: string }>((args) => fsService.rename(args)),
  )

  ipcMain.handle(
    FS_CHANNELS.copy,
    wrap<RenameParams, { path: string }>((args) => fsService.copy(args)),
  )

  ipcMain.handle(
    FS_CHANNELS.search,
    wrap<SearchParams, Awaited<ReturnType<typeof fsService.search>>>((args) =>
      fsService.search(args),
    ),
  )

  ipcMain.handle(
    FS_CHANNELS.findFiles,
    wrap<FindFilesParams, Awaited<ReturnType<typeof fsService.findFiles>>>((args) =>
      fsService.findFiles(args),
    ),
  )

  ipcMain.handle(
    FS_CHANNELS.stat,
    wrap<PathParams, Awaited<ReturnType<typeof fsService.stat>>>((args) =>
      fsService.stat(args.root, args.path),
    ),
  )

  ipcMain.handle(
    FS_CHANNELS.mkdir,
    wrap<PathParams, { path: string }>((args) => fsService.mkdir(args.root, args.path)),
  )

  // 监听目录变化：事件通过 webContents.send 推送给发起方
  ipcMain.handle(FS_CHANNELS.watch, (event, args: { root: string }) => {
    try {
      const unsubscribe = fsService.watchRoot(args.root, (change) => {
        if (!event.sender.isDestroyed()) {
          event.sender.send(FS_CHANNELS.changed, change)
        }
      })
      // 把取消函数存到 sender 上，供 unwatch 调用
      const key = `__fsUnwatch_${args.root}`
      const holder = event.sender as unknown as Record<string, unknown>
      holder[key] = unsubscribe
      return { ok: true, data: null }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  })

  ipcMain.handle(FS_CHANNELS.unwatch, (event, args: { root: string }) => {
    const key = `__fsUnwatch_${args.root}`
    const holder = event.sender as unknown as Record<string, unknown>
    const fn = holder[key]
    if (typeof fn === 'function') {
      ;(fn as () => void)()
      delete holder[key]
    }
    return { ok: true, data: null }
  })
}

/** 注册 shell 相关 IPC 处理器。 */
export function registerShellHandlers(): void {
  ipcMain.handle(
    SHELL_CHANNELS.runCommand,
    wrap<RunCommandParams, RunCommandResult>((args) => shellService.runCommand(args)),
  )

  ipcMain.handle(
    SHELL_CHANNELS.openFolderDialog,
    wrap<void, string | null>(() => shellService.openFolderDialog()),
  )

  ipcMain.handle(
    SHELL_CHANNELS.pickAttachments,
    wrap<void, PickedAttachment[]>(() => shellService.pickAttachments()),
  )

  ipcMain.handle(
    SHELL_CHANNELS.showItemInFolder,
    wrap<{ root: string; path: string }, null>((args) => shellService.showItemInFolder(args)),
  )
}

/** 注册终端相关 IPC 处理器。 */
export function registerTerminalHandlers(): void {
  ipcMain.handle(
    TERMINAL_CHANNELS.create,
    wrap<TerminalCreateParams, { id: string }>((args) => terminalService.createTerminal(args)),
  )

  ipcMain.handle(
    TERMINAL_CHANNELS.write,
    wrap<{ id: string; data: string }, null>((args) =>
      Promise.resolve(terminalService.writeTerminal(args.id, args.data)),
    ),
  )

  ipcMain.handle(
    TERMINAL_CHANNELS.resize,
    wrap<{ id: string; cols: number; rows: number }, null>((args) =>
      Promise.resolve(terminalService.resizeTerminal(args.id, args.cols, args.rows)),
    ),
  )

  ipcMain.handle(
    TERMINAL_CHANNELS.kill,
    wrap<{ id: string }, null>((args) =>
      Promise.resolve(terminalService.killTerminal(args.id)),
    ),
  )
}

/** 注册 Git 相关 IPC 处理器。 */
export function registerGitHandlers(): void {
  ipcMain.handle(
    GIT_CHANNELS.status,
    wrap<{ root: string }, GitStatusResult>((args) => gitService.getStatus(args.root)),
  )

  ipcMain.handle(
    GIT_CHANNELS.stage,
    wrap<{ root: string; paths: string[] }, null>((args) =>
      gitService.stage(args.root, args.paths),
    ),
  )

  ipcMain.handle(
    GIT_CHANNELS.unstage,
    wrap<{ root: string; paths: string[] }, null>((args) =>
      gitService.unstage(args.root, args.paths),
    ),
  )

  ipcMain.handle(
    GIT_CHANNELS.commit,
    wrap<{ root: string; message: string }, { hash: string }>((args) =>
      gitService.commit(args.root, args.message),
    ),
  )

  ipcMain.handle(
    GIT_CHANNELS.branches,
    wrap<{ root: string }, GitBranch[]>((args) => gitService.listBranches(args.root)),
  )

  ipcMain.handle(
    GIT_CHANNELS.checkout,
    wrap<{ root: string; branch: string }, null>((args) =>
      gitService.checkout(args.root, args.branch),
    ),
  )

  ipcMain.handle(
    GIT_CHANNELS.createBranch,
    wrap<{ root: string; name: string }, null>((args) =>
      gitService.createBranch(args.root, args.name),
    ),
  )

  ipcMain.handle(
    GIT_CHANNELS.diff,
    wrap<{ root: string; path: string; staged?: boolean }, string>((args) =>
      gitService.getDiff(args.root, args.path, args.staged ?? false),
    ),
  )

  ipcMain.handle(
    GIT_CHANNELS.log,
    wrap<{ root: string; limit?: number }, GitCommit[]>((args) =>
      gitService.getLog(args.root, args.limit ?? 20),
    ),
  )
}

/** 注册代码索引相关 IPC 处理器。 */
export function registerIndexHandlers(): void {
  ipcMain.handle(
    INDEX_CHANNELS.build,
    wrap<{ root: string }, Awaited<ReturnType<typeof codeIndex.buildIndex>>>((args) =>
      codeIndex.buildIndex(args.root),
    ),
  )

  ipcMain.handle(
    INDEX_CHANNELS.stats,
    wrap<{ root: string }, ReturnType<typeof codeIndex.getIndexStats>>((args) =>
      Promise.resolve(codeIndex.getIndexStats(args.root)),
    ),
  )

  ipcMain.handle(
    INDEX_CHANNELS.search,
    wrap<{ root: string; query: string; limit?: number }, Awaited<ReturnType<typeof codeIndex.searchIndex>>>(
      (args) => codeIndex.searchIndex(args.root, args.query, args.limit ?? 20),
    ),
  )

  ipcMain.handle(
    INDEX_CHANNELS.findSymbol,
    wrap<{ root: string; name: string }, ReturnType<typeof codeIndex.findSymbol>>((args) =>
      Promise.resolve(codeIndex.findSymbol(args.root, args.name)),
    ),
  )

  ipcMain.handle(
    INDEX_CHANNELS.reindex,
    wrap<{ root: string; path: string }, null>(async (args) => {
      await codeIndex.reindexFile(args.root, args.path)
      return null
    }),
  )

  ipcMain.handle(
    INDEX_CHANNELS.clear,
    wrap<{ root?: string }, null>((args) => {
      codeIndex.clearIndex(args.root)
      return Promise.resolve(null)
    }),
  )
}

/** 注册网络相关 IPC 处理器。 */
export function registerNetHandlers(): void {
  ipcMain.handle(
    NET_CHANNELS.fetchPage,
    wrap<FetchPageParams, FetchPageResult>((args) => netService.fetchPage(args)),
  )
}

/** 注册 MCP 相关 IPC 处理器。 */
export function registerMcpHandlers(): void {
  /*
   * MCP 的返回值自带 ok / error（不使用统一的 IpcResult 包装）：
   * 「连不上服务器」是业务结果而不是 IPC 异常，需要把服务器名、
   * stderr 尾部等信息原样带给用户排查。
   */
  ipcMain.handle(
    MCP_CHANNELS.connect,
    (_event, config: McpServerConfig): Promise<McpConnectResult> => mcpService.connect(config),
  )

  ipcMain.handle(
    MCP_CHANNELS.listTools,
    (_event, config: McpServerConfig): Promise<McpConnectResult> => mcpService.listTools(config),
  )

  ipcMain.handle(
    MCP_CHANNELS.callTool,
    (
      _event,
      config: McpServerConfig,
      toolName: string,
      args: Record<string, unknown>,
    ): Promise<McpCallResult> => mcpService.callTool(config, toolName, args),
  )

  ipcMain.handle(MCP_CHANNELS.close, async (_event, serverId: number): Promise<null> => {
    await mcpService.close(serverId)
    return null
  })
}

/** 注册本地会话存储相关 IPC 处理器。 */
export function registerChatStoreHandlers(): void {
  ipcMain.handle(
    CHAT_CHANNELS.load,
    wrap<{ key: string }, StoredConversation | null>((args) =>
      chatStore.loadConversation(args.key),
    ),
  )

  ipcMain.handle(
    CHAT_CHANNELS.save,
    wrap<StoredConversation, { key: string; bytes: number }>((args) =>
      chatStore.saveConversation(args),
    ),
  )

  ipcMain.handle(
    CHAT_CHANNELS.delete,
    wrap<{ key: string }, null>((args) => chatStore.deleteConversation(args.key)),
  )

  ipcMain.handle(
    CHAT_CHANNELS.list,
    wrap<void, Awaited<ReturnType<typeof chatStore.listConversations>>>(() =>
      chatStore.listConversations(),
    ),
  )
}

/** 注册技能相关 IPC 处理器。 */
export function registerSkillsHandlers(): void {
  ipcMain.handle(
    SKILL_CHANNELS.list,
    wrap<{ root: string }, SkillSummary[]>((args) => skillsService.listSkills(args)),
  )

  ipcMain.handle(
    SKILL_CHANNELS.read,
    wrap<{ root: string; name: string; file?: string }, SkillReadResult>((args) =>
      skillsService.readSkill(args),
    ),
  )

  ipcMain.handle(
    SKILL_CHANNELS.install,
    wrap<SkillInstallParams, InstalledSkillRecord>((args) => skillsService.installSkill(args)),
  )

  ipcMain.handle(
    SKILL_CHANNELS.uninstall,
    wrap<{ root: string; name: string }, null>((args) => skillsService.uninstallSkill(args)),
  )

  ipcMain.handle(
    SKILL_CHANNELS.installed,
    wrap<{ root: string }, InstalledSkillRecord[]>((args) => skillsService.listInstalled(args)),
  )
}

/** 注册全部 IPC 处理器。 */
export function registerAllHandlers(): void {
  registerFsHandlers()
  registerShellHandlers()
  registerTerminalHandlers()
  registerGitHandlers()
  registerIndexHandlers()
  registerNetHandlers()
  registerMcpHandlers()
  registerWindowHandlers()
  registerSecretHandlers()
  registerChatStoreHandlers()
  registerSkillsHandlers()
}
