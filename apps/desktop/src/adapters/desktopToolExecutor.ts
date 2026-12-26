/**
 * 桌面端工具执行器。
 *
 * 把 tool-registry 中声明的工具映射到具体的 fs / shell IPC 调用。
 * 这是 agent-core 的 RuntimeToolExecutor 接口实现。
 *
 * 设计要点：
 * 1. 每个工具独立实现，参数从 Record 中安全提取
 * 2. 结果统一为 ToolResult（success / output / errorCode）
 * 3. 参数错误与执行失败区分，便于模型自纠
 */

import type { RuntimeToolExecutor } from '@zhiyao/agent-core'
import type { ToolResult } from '@zhiyao/tool-registry'

import { computeDiff } from '../lib/diff.js'
import { detectTestCommand, withTestTarget } from '../lib/testCommand.js'
import {
  execClick,
  execConsoleMessages,
  execEvaluate,
  execFillForm,
  execGetAttribute,
  execHandleDialog,
  execHover,
  execNavigate,
  execNavigateBack,
  execNetworkRequests,
  execPressKey,
  execReadPage,
  execScreenshot,
  execScroll,
  execSelectOption,
  execSnapshot,
  execTabs,
  execType,
  execUploadFile,
  execWaitFor,
} from './browserToolImpl.js'
import { execMemory } from './memoryToolImpl.js'
import { execReadSkill } from './skillsToolImpl.js'

import type { DesktopFsAPI, DesktopGitAPI, DesktopIndexAPI, DesktopShellAPI, DesktopSkillsAPI } from '../../shared/ipc.js'

/** 联网搜索结果条目（与后端 /api/client/tools/web_search 对齐） */
export interface WebSearchItem {
  title: string
  url: string
  snippet: string
}

export interface DesktopToolExecutorDeps {
  fs: DesktopFsAPI
  shell: DesktopShellAPI
  /**
   * Git 能力。
   *
   * 主进程的 git IPC 早已实现（status/stage/commit/diff/branches），
   * 但执行器一直没接线，导致 git_* 工具「有 schema、无实现、不下发」。
   * 这里注入进来即可，不需要新增任何 IPC。
   */
  git?: DesktopGitAPI
  /**
   * 代码索引。
   *
   * 主进程有完整的符号索引 + BM25（codeIndex.ts，600+ 行），
   * 但此前只被 UI 的「代码索引」面板使用，模型一次都没碰过——
   * search_codebase 的 schema 写着「基于符号索引 + BM25」，
   * 实际却退化成逐行 substring。注入后语义才与描述一致。
   */
  index?: DesktopIndexAPI
  /**
   * 联网搜索。
   *
   * 搜索出口是服务端资产（Key / IP 池 / 风控），执行器不直连搜索引擎，
   * 由调用方注入一个「带登录态调用后端」的函数。缺省时工具明确报不可用。
   */
  searchWeb?: (query: string, maxResults: number) => Promise<WebSearchItem[]>
  /**
   * MCP 工具调用入口。
   *
   * MCP 工具名在注入时就已加上 `mcp__<server>__` 前缀，因此执行器不需要
   * 知道有哪些服务器——凡是本端不认识的名字，一律交给这个函数解析。
   * 未注入时（未配置任何 MCP 服务器）明确报不可用。
   */
  callMcpTool?: (name: string, args: Record<string, unknown>) => Promise<ToolResult>
  /**
   * 文件即将被修改时的回调（用于 checkpoint 快照）。
   *
   * 传 null 表示文件原本不存在（新建）。
   */
  onBeforeWrite?: (path: string, oldContent: string | null) => void
  /**
   * 记忆工具所需的后端上下文。
   *
   * 不在这里直接 import auth / workspace store：执行器被单元测试直接实例化，
   * 引入 store 会把 apiClient 等浏览器依赖拖进测试环境导致解析失败。
   */
  memoryContext?: () => { apiBase: string; token: string | null; projectRoot: string | null }
  /**
   * 技能读取能力（read_skill 工具）。
   *
   * 技能可能放在 userData 下（项目根之外），不能走 fs.readFile 的
   * resolveInRoot 校验，必须由主进程的 skills 通道处理。
   * 未注入时工具明确报不可用。
   */
  skills?: DesktopSkillsAPI
  /**
   * 在集成终端里启动长驻进程（run_command 内部自动分流时使用）。
   *
   * 为什么不直接调 window.desktopAPI.terminal：终端标签状态在
   * useTerminalStore 里，只建 PTY 而不建标签，用户就看不到这个进程
   * （没有标签可切，状态栏也没有 runningCommand 可显示）。
   * 因此把「建标签 + 写入命令」整体交给调用方注入。
   *
   * 返回终端标签 id；未注入时长驻命令退回阻塞执行（降级）。
   */
  runInTerminal?: (command: string, cwd: string) => string
}

export class DesktopToolExecutor implements RuntimeToolExecutor {
  constructor(private readonly deps: DesktopToolExecutorDeps) {}

  async execute(
    name: string,
    args: Record<string, unknown>,
    ctx: { projectRoot: string; signal: AbortSignal },
  ): Promise<ToolResult> {
    try {
      switch (name) {
        case 'read_file':
          return await this.readFile(args, ctx.projectRoot)
        case 'read_image':
          return await this.readImage(args, ctx.projectRoot)
        case 'create_file':
          return await this.createFile(args, ctx.projectRoot)
        case 'edit_file':
          return await this.editFile(args, ctx.projectRoot)
        case 'delete_file':
          return await this.deleteFile(args, ctx.projectRoot)
        case 'list_directory':
          return await this.listDirectory(args, ctx.projectRoot)
        case 'rename_file':
          return await this.renameFile(args, ctx.projectRoot)
        case 'create_directory':
          return await this.createDirectory(args, ctx.projectRoot)
        case 'diff_files':
          return await this.diffFiles(args, ctx.projectRoot)
        case 'search_files':
          return await this.searchFiles(args, ctx.projectRoot)
        case 'search_codebase':
          return await this.searchCodebase(args, ctx.projectRoot)
        case 'find_symbol':
          return await this.findSymbol(args, ctx.projectRoot)
        case 'run_command':
          return await this.runCommand(args, ctx.projectRoot)
        case 'run_tests':
          return await this.runTests(args, ctx.projectRoot)
        case 'web_search':
          return await this.webSearch(args)
        case 'web_fetch':
          return await this.webFetch(args)
        /*
         * get_errors：让模型能「看到」自己改出来的错误。
         *
         * 这是 AI 自我验证闭环的关键——没有它，模型改完代码只能靠猜，
         * 无法确认是否引入类型错误或 lint 问题。
         */
        case 'get_errors':
          return await this.getErrors(args, ctx.projectRoot)
        case 'git_status':
          return await this.gitStatus(ctx.projectRoot)
        case 'git_diff':
          return await this.gitDiff(args, ctx.projectRoot)
        case 'git_stage':
          return await this.gitStage(args, ctx.projectRoot)
        case 'git_commit':
          return await this.gitCommit(args, ctx.projectRoot)
        case 'git_branch':
          return await this.gitBranch(ctx.projectRoot)
        /*
         * 内置浏览器工具（20 个）。
         *
         * 统一在 browserToolImpl.ts 实现，这里只做分发。
         * 全部按 safe 处理：操作的是应用内嵌浏览器，不触碰用户文件系统，
         * 且浏览器标签本身可随时关闭，风险低于 run_command / delete_file。
         */
        case 'browser_navigate':
          return await execNavigate(args)
        case 'browser_navigate_back':
          return await execNavigateBack(args)
        case 'browser_snapshot':
          return await execSnapshot(args)
        case 'browser_read_page':
          return await execReadPage(args)
        case 'browser_console_messages':
          return await execConsoleMessages(args)
        case 'browser_network_requests':
          return await execNetworkRequests(args)
        case 'browser_click':
          return await execClick(args)
        case 'browser_type':
          return await execType(args)
        case 'browser_fill_form':
          return await execFillForm(args)
        case 'browser_select_option':
          return await execSelectOption(args)
        case 'browser_hover':
          return await execHover(args)
        case 'browser_scroll':
          return await execScroll(args)
        case 'browser_press_key':
          return await execPressKey(args)
        case 'browser_wait_for':
          return await execWaitFor(args)
        case 'browser_evaluate':
          return await execEvaluate(args)
        case 'browser_get_attribute':
          return await execGetAttribute(args)
        case 'browser_handle_dialog':
          return await execHandleDialog(args)
        case 'browser_upload_file':
          return await execUploadFile(args)
        case 'browser_take_screenshot':
          return await execScreenshot(args)
        case 'browser_tabs':
          return await execTabs(args)
        /*
         * memory：用户长期记忆与规则（跨会话持久，存在后端）。
         * 用户表达偏好/约束时写入，需要确认历史偏好时读取。
         */
        case 'memory':
          return await execMemory(args, {
            apiBase: 'http://localhost:8000',
            token: null,
            projectRoot: null,
            ...(this.deps.memoryContext?.() ?? {}),
          })
        /*
         * todo_write：维护任务清单。
         *
         * 它是纯 UI 状态，不落盘、不产生副作用——真正展示在对话里的是
         * store 侧从工具参数解析出的 todos 块。
         * 这里必须返回 success 并把清单回显给模型，否则模型会以为没记住，
         * 反复重发同一份列表（实测会触发死循环检测）。
         */
        case 'todo_write':
          return this.writeTodos(args)
        /*
         * read_skill：按需读取技能全文。
         *
         * 系统提示只注入 name + description，模型判断相关时调它读正文，
         * 避免把几十个技能的全文常驻在上下文里。
         */
        case 'read_skill':
          return await this.readSkill(args, ctx.projectRoot)
        default:
          /*
           * MCP 工具：名字带 mcp__ 前缀。
           *
           * 放在 default 而不是列一个 case，是因为 MCP 工具是运行时才知道的，
           * 无法穷举。只认前缀，避免把拼错的工具名也转给 MCP 服务器。
           */
          if (name.startsWith('mcp__') && this.deps.callMcpTool) {
            return await this.deps.callMcpTool(name, args)
          }
          return {
            success: false,
            output: `当前端未实现该工具: ${name}`,
            errorCode: 'TOOL_NOT_FOUND',
          }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      return { success: false, output: message, errorCode: 'TOOL_EXECUTION_FAILED' }
    }
  }

  // ---------- 文件操作 ----------

  private async readFile(args: Record<string, unknown>, root: string): Promise<ToolResult> {
    const path = requireString(args, 'path')
    const offset = optionalNumber(args, 'offset')
    const limit = optionalNumber(args, 'limit')

    const result = await this.deps.fs.readFile({ root, path, ...(offset !== undefined ? { offset } : {}), ...(limit !== undefined ? { limit } : {}) })
    if (!result.ok) {
      return { success: false, output: result.error, errorCode: 'FILE_READ_FAILED' }
    }

    const { content, totalLines, offset: start } = result.data
    const returned = content.split('\n').length
    const end = start + returned

    const header = `文件 ${path}（第 ${start + 1}-${Math.min(end, totalLines)} 行，共 ${totalLines} 行）`

    return {
      success: true,
      output: `${header}\n${content}`,
      meta: { path, totalLines, returned },
    }
  }

  /**
   * 读取图片。
   *
   * 二进制不能走 read_file（那里遇 NUL 直接拒），单独一个工具：
   * 返回文本说明 + images 附件，由运行时另起 user 消息发给模型。
   */
  private async readImage(args: Record<string, unknown>, root: string): Promise<ToolResult> {
    const path = requireString(args, 'path')
    const result = await this.deps.fs.readImage({ root, path })
    if (!result.ok) {
      return { success: false, output: result.error, errorCode: 'IMAGE_READ_FAILED' }
    }

    const { mimeType, data, bytes, path: relPath } = result.data
    const sizeKb = (bytes / 1024).toFixed(1)

    return {
      success: true,
      output: `已读取图片 ${relPath}（${mimeType}，${sizeKb}KB）。图片内容见紧随其后的消息。`,
      images: [{ mimeType, data, path: relPath }],
      meta: { path: relPath, mimeType, bytes },
    }
  }

  private async createFile(args: Record<string, unknown>, root: string): Promise<ToolResult> {
    const path = requireString(args, 'path')
    const content = requireString(args, 'content')

    // 已存在且内容不同时拒绝（避免覆盖用户修改）
    const exists = await this.deps.fs.exists({ root, path })
    if (exists.ok && exists.data) {
      const current = await this.deps.fs.readFile({ root, path })
      if (current.ok && current.data.content !== content) {
        return {
          success: false,
          output: `文件已存在且内容不同，请使用 edit_file 修改: ${path}`,
          errorCode: 'FILE_EXISTS',
        }
      }
      return { success: true, output: `文件已存在且内容相同，无需修改: ${path}` }
    }

    const result = await this.deps.fs.writeFile({ root, path, content })
    if (!result.ok) {
      return { success: false, output: result.error, errorCode: 'FILE_WRITE_FAILED' }
    }

    // 快照：新建文件记 null，便于回滚时删除
    this.deps.onBeforeWrite?.(path, null)

    return {
      success: true,
      output: `已创建文件 ${path}（${content.split('\n').length} 行）`,
      meta: { path },
    }
  }

  private async editFile(args: Record<string, unknown>, root: string): Promise<ToolResult> {
    const path = requireString(args, 'path')
    const oldText = requireString(args, 'old_text')
    const newText = requireString(args, 'new_text', { allowEmpty: true })

    const read = await this.deps.fs.readFile({ root, path })
    if (!read.ok) {
      return { success: false, output: read.error, errorCode: 'FILE_READ_FAILED' }
    }

    const content = read.data.content
    const index = content.indexOf(oldText)
    if (index === -1) {
      return {
        success: false,
        output: `old_text 未在文件中找到: ${path}\n请检查缩进、换行符是否完全匹配。`,
        errorCode: 'TEXT_NOT_FOUND',
      }
    }

    /*
     * replace_all：显式要求时才批量替换。
     *
     * 默认仍然拒绝多处匹配——这是刻意的安全默认值：
     * 模型写 old_text 时常常只截取一小段（如 `return null`），
     * 自动替换全部会把无关位置一起改坏。要求它显式声明意图，
     * 比默认放开更安全。
     */
    const replaceAll = args.replace_all === true
    const secondIndex = content.indexOf(oldText, index + 1)

    if (secondIndex !== -1 && !replaceAll) {
      return {
        success: false,
        output: `old_text 在文件中出现多次，请提供更长的上下文以唯一定位；若确实要改全部，传 replace_all=true。`,
        errorCode: 'TEXT_AMBIGUOUS',
      }
    }

    let updated: string
    let replacedCount: number
    if (replaceAll) {
      // 用 split/join 而不是正则，避免 old_text 里的特殊字符被当成模式
      const parts = content.split(oldText)
      replacedCount = parts.length - 1
      updated = parts.join(newText)
    } else {
      replacedCount = 1
      updated = content.slice(0, index) + newText + content.slice(index + oldText.length)
    }

    const write = await this.deps.fs.writeFile({ root, path, content: updated })
    if (!write.ok) {
      return { success: false, output: write.error, errorCode: 'FILE_WRITE_FAILED' }
    }

    // 快照：记录修改前的完整内容
    this.deps.onBeforeWrite?.(path, content)

    return {
      success: true,
      output: replacedCount > 1 ? `已编辑文件 ${path}（替换 ${replacedCount} 处）` : `已编辑文件 ${path}`,
      meta: { path, replaced: replacedCount },
    }
  }

  private async deleteFile(args: Record<string, unknown>, root: string): Promise<ToolResult> {
    const path = requireString(args, 'path')

    // 快照：删除前保存内容，回滚时可恢复
    const before = await this.deps.fs.readFile({ root, path })
    if (before.ok) {
      this.deps.onBeforeWrite?.(path, before.data.content)
    }

    const result = await this.deps.fs.delete({ root, path })
    if (!result.ok) {
      return { success: false, output: result.error, errorCode: 'FILE_DELETE_FAILED' }
    }
    return { success: true, output: `已删除 ${path}`, meta: { path } }
  }

  private async listDirectory(args: Record<string, unknown>, root: string): Promise<ToolResult> {
    const path = optionalString(args, 'path') ?? ''
    const result = await this.deps.fs.list({ root, path })
    if (!result.ok) {
      return { success: false, output: result.error, errorCode: 'LIST_FAILED' }
    }

    const lines = result.data.map((e) =>
      e.type === 'dir' ? `[DIR]  ${e.name}` : `       ${e.name}  (${formatSize(e.size)})`,
    )

    return {
      success: true,
      output: lines.length > 0 ? lines.join('\n') : '（空目录）',
      meta: { path, count: result.data.length },
    }
  }

  /**
   * 重命名 / 移动文件或目录。
   *
   * 主进程 `fs.rename` 早已实现（含路径逃逸校验与父目录自动创建），
   * 此前只是执行器没有对应 case，导致「模型想改名只能 delete + create」——
   * 那会丢掉 git 历史，也会让 checkpoint 误判成「删除 + 新增」。
   */
  private async renameFile(args: Record<string, unknown>, root: string): Promise<ToolResult> {
    const from = requireString(args, 'from')
    const to = requireString(args, 'to')

    // 快照：重命名前的路径记为「新建」，便于回滚时反向改名
    const before = await this.deps.fs.readFile({ root, path: from })
    if (before.ok) {
      this.deps.onBeforeWrite?.(from, before.data.content)
    }

    const result = await this.deps.fs.rename({ root, from, to })
    if (!result.ok) {
      return { success: false, output: result.error, errorCode: 'FILE_RENAME_FAILED' }
    }
    return { success: true, output: `已重命名 ${from} → ${to}`, meta: { from, to } }
  }

  /** 创建目录（递归）。主进程 `fs.mkdir` 已实现，这里只补接线。 */
  private async createDirectory(args: Record<string, unknown>, root: string): Promise<ToolResult> {
    const path = requireString(args, 'path')

    const result = await this.deps.fs.mkdir({ root, path })
    if (!result.ok) {
      return { success: false, output: result.error, errorCode: 'DIR_CREATE_FAILED' }
    }
    return { success: true, output: `已创建目录 ${result.data.path}`, meta: { path: result.data.path } }
  }

  /**
   * 对比两个文件的差异（本地 LCS diff）。
   *
   * 为什么值得单独一个工具：模型做「核对写入结果」这类任务时，
   * 惯常做法是 read_file 读两侧全文再逐字比对——两份全文都进上下文，
   * 既贵又容易因为长文被压缩而比对出错。这里在工具层算完，
   * 只把「结论 + 差异块」回传，正文一次都不进上下文。
   */
  private async diffFiles(args: Record<string, unknown>, root: string): Promise<ToolResult> {
    const pathA = requireString(args, 'path_a')
    const pathB = requireString(args, 'path_b')
    const maxBlocks = Math.max(1, optionalNumber(args, 'max_blocks') ?? 20)

    const [a, b] = await Promise.all([
      this.deps.fs.readFile({ root, path: pathA }),
      this.deps.fs.readFile({ root, path: pathB }),
    ])
    if (!a.ok) {
      return { success: false, output: `读取 ${pathA} 失败：${a.error}`, errorCode: 'FILE_READ_FAILED' }
    }
    if (!b.ok) {
      return { success: false, output: `读取 ${pathB} 失败：${b.error}`, errorCode: 'FILE_READ_FAILED' }
    }

    const result = computeDiff(a.data.content, b.data.content)
    const linesA = a.data.content.split('\n').length
    const linesB = b.data.content.split('\n').length

    if (result.identical) {
      return {
        success: true,
        output: `两个文件内容完全一致（${linesA} 行）`,
        meta: { identical: true, additions: 0, deletions: 0 },
      }
    }

    const shown = result.hunks.slice(0, maxBlocks)
    const blocks = shown.map((h) => {
      const head = `@@ -${h.oldStart + 1},${h.oldLines} +${h.newStart + 1},${h.newLines} @@`
      const removed = h.oldContent.map((l) => `- ${l}`)
      const added = h.newContent.map((l) => `+ ${l}`)
      return [head, ...removed, ...added].join('\n')
    })

    const omitted = result.hunks.length - shown.length
    const summary = `内容不一致：+${result.additions} 行 / -${result.deletions} 行（A ${linesA} 行 ↔ B ${linesB} 行）`
    const tail = omitted > 0 ? `\n…（另有 ${omitted} 个差异块未展示）` : ''

    return {
      success: true,
      output: `${summary}\n${blocks.join('\n')}${tail}`,
      meta: {
        identical: false,
        additions: result.additions,
        deletions: result.deletions,
        blocks: result.hunks.length,
      },
    }
  }

  /**
   * 联网搜索。
   *
   * 执行器本身不发网络请求：搜索出口在服务端（Key / IP 池 / 风控），
   * 具体调用由注入的 `searchWeb` 完成（带登录态请求后端）。
   */
  private async webSearch(args: Record<string, unknown>): Promise<ToolResult> {
    if (!this.deps.searchWeb) {
      return {
        success: false,
        output: '联网搜索不可用（未登录或后端未就绪）',
        errorCode: 'TOOL_NOT_AVAILABLE',
      }
    }

    const query = requireString(args, 'query')
    const maxResults = Math.min(20, Math.max(1, optionalNumber(args, 'max_results') ?? 8))

    const items = await this.deps.searchWeb(query, maxResults)
    if (items.length === 0) {
      return { success: true, output: `未搜到「${query}」的相关结果` }
    }

    const lines = items.map(
      (item, i) => `${i + 1}. ${item.title}\n   ${item.url}\n   ${item.snippet}`,
    )
    return {
      success: true,
      output: `「${query}」的搜索结果（${items.length} 条）：\n${lines.join('\n')}`,
      meta: { count: items.length },
    }
  }

  /**
   * 按文件名查找文件。
   *
   * 这里曾经是最大的一个缺陷：schema 写「按文件名或内容模式搜索」，
   * 但实现把 pattern 当**内容**传给 fs.search，导致「找 Button.tsx」
   * 变成「在所有文件里搜字符串 Button.tsx」，必然找不到。
   * 现在改走 fs.findFiles（只遍历目录 + 匹配名称，不读盘）。
   */
  /**
   * 抓取网页正文。
   *
   * web_search 只给摘要，模型常常需要读全文才能定位具体 API 用法或
   * issue 里的解决方案。抓取放在主进程（渲染层有 CSP 限制），
   * 主进程侧已做 SSRF 防护与大小/超时限制。
   */
  private async webFetch(args: Record<string, unknown>): Promise<ToolResult> {
    const net = window.desktopAPI?.net
    if (!net) {
      return {
        success: false,
        output: '网页抓取不可用（请在 Electron 中运行）',
        errorCode: 'TOOL_NOT_AVAILABLE',
      }
    }

    const url = requireString(args, 'url')
    const result = await net.fetchPage({ url })
    if (!result.ok) {
      return { success: false, output: result.error, errorCode: 'FETCH_FAILED' }
    }

    const { status, contentType, text, bytes, url: finalUrl, truncated } = result.data
    if (status >= 400) {
      return {
        success: false,
        output: `抓取失败：HTTP ${status}（${finalUrl}）`,
        errorCode: 'FETCH_HTTP_ERROR',
      }
    }
    if (!text) {
      return { success: true, output: `页面无正文内容（${contentType || '未知类型'}，${bytes} 字节）` }
    }

    const header = `来源：${finalUrl}\n类型：${contentType || '未知'}${truncated ? '（内容已截断）' : ''}`
    return {
      success: true,
      output: `${header}\n\n${text}`,
      meta: { url: finalUrl, bytes, truncated },
    }
  }

  private async searchFiles(args: Record<string, unknown>, root: string): Promise<ToolResult> {
    const pattern = optionalString(args, 'pattern') ?? optionalString(args, 'query')
    if (!pattern) {
      return {
        success: false,
        output: '参数 pattern 必须是非空字符串',
        errorCode: 'TOOL_ARGUMENT_INVALID',
      }
    }

    const result = await this.deps.fs.findFiles({
      root,
      pattern,
      ...(optionalString(args, 'path') ? { path: optionalString(args, 'path')! } : {}),
      ...(optionalNumber(args, 'limit') ? { limit: optionalNumber(args, 'limit')! } : {}),
      ...(args.include_dirs === true ? { includeDirs: true } : {}),
    })
    if (!result.ok) {
      return { success: false, output: result.error, errorCode: 'SEARCH_FAILED' }
    }

    if (result.data.length === 0) {
      return { success: true, output: `未找到匹配「${pattern}」的文件` }
    }

    const lines = result.data.map((f) =>
      f.type === 'dir' ? `[DIR]  ${f.path}` : `${f.path}  (${formatSize(f.size)})`,
    )
    return {
      success: true,
      output: `找到 ${result.data.length} 个匹配「${pattern}」的文件（按修改时间倒序）：\n${lines.join('\n')}`,
      meta: { count: result.data.length },
    }
  }

  /**
   * 内容检索：优先用符号索引（BM25），索引不可用时降级为逐行匹配。
   *
   * 为什么不直接用 fs.search：schema 承诺「基于符号索引 + BM25」，
   * 而 fs.search 是纯字符串匹配，对「用户认证流程」这类自然语言查询
   * 完全无效。索引未构建时降级，保证工具不会因为「没建索引」直接失败。
   */
  private async searchCodebase(args: Record<string, unknown>, root: string): Promise<ToolResult> {
    const query = requireString(args, 'query')
    const limit = optionalNumber(args, 'limit') ?? 50

    // 1. 索引可用 → BM25 语义检索（能处理自然语言查询）
    if (this.deps.index) {
      const stats = await this.deps.index.stats({ root })
      const built = stats.ok && stats.data !== null && stats.data.files > 0

      if (built) {
        const result = await this.deps.index.search({ root, query, limit })
        if (result.ok && result.data.length > 0) {
          const lines = result.data.map((h) => {
            const symbol = h.symbol ? ` [${h.symbol.kind} ${h.symbol.name}]` : ''
            return `${h.path}:${h.line}${symbol}\n  ${h.snippet}`
          })
          return {
            success: true,
            output: `索引检索「${query}」命中 ${result.data.length} 个文件：\n${lines.join('\n')}`,
            meta: { count: result.data.length, engine: 'index' },
          }
        }
        // 索引命中为空时仍降级到逐行匹配——索引只覆盖部分扩展名，
        // 用户可能搜的是 .json / .md 这类未建索引的文件
      }
    }

    // 2. 降级：逐行文本匹配
    const result = await this.deps.fs.search({
      root,
      query,
      ...(optionalString(args, 'path') ? { path: optionalString(args, 'path')! } : {}),
      ...(optionalString(args, 'glob') ? { glob: optionalString(args, 'glob')! } : {}),
      limit,
      ...(args.regex === true ? { regex: true } : {}),
      ...(args.case_sensitive === true ? { caseSensitive: true } : {}),
      ...(args.whole_word === true ? { wholeWord: true } : {}),
      ...(optionalNumber(args, 'context_lines')
        ? { contextLines: optionalNumber(args, 'context_lines')! }
        : {}),
    })
    if (!result.ok) {
      return { success: false, output: result.error, errorCode: 'SEARCH_FAILED' }
    }
    if (result.data.length === 0) {
      return { success: true, output: `未找到匹配「${query}」的内容` }
    }

    /*
     * 输出形态：模型只要「哪些文件涉及」时，返回 50 行命中内容是纯浪费。
     * files_only / count 两种形态能把它压到一个数量级的上下文。
     */
    const outputMode = optionalString(args, 'output_mode') ?? 'content'

    if (outputMode === 'count') {
      const files = new Set(result.data.map((h) => h.path))
      return {
        success: true,
        output: `「${query}」命中 ${result.data.length} 处，分布在 ${files.size} 个文件`,
        meta: { count: result.data.length, files: files.size, engine: 'text' },
      }
    }

    if (outputMode === 'files_only') {
      const files = [...new Set(result.data.map((h) => h.path))]
      return {
        success: true,
        output: `「${query}」命中 ${files.length} 个文件：\n${files.join('\n')}`,
        meta: { files: files.length, engine: 'text' },
      }
    }

    const lines = result.data.map((h) => {
      const head = `${h.path}:${h.line}: ${h.text.trim()}`
      if (!h.context || h.context.length === 0) return head
      const ctx = h.context.map((c) => `    ${c.line}| ${c.text}`).join('\n')
      return `${head}\n${ctx}`
    })
    return {
      success: true,
      output: `找到 ${result.data.length} 处匹配：\n${lines.join('\n')}`,
      meta: { count: result.data.length, engine: 'text' },
    }
  }

  /** 按符号名查找定义（只返回定义点，不含调用点） */
  private async findSymbol(args: Record<string, unknown>, root: string): Promise<ToolResult> {
    if (!this.deps.index) {
      return {
        success: false,
        output: '代码索引不可用（请在 Electron 中运行）',
        errorCode: 'TOOL_NOT_AVAILABLE',
      }
    }
    const name = requireString(args, 'name')

    const stats = await this.deps.index.stats({ root })
    if (!stats.ok || !stats.data || stats.data.files === 0) {
      return {
        success: true,
        output: '代码索引尚未构建。可以改用 search_codebase 按内容检索，或让用户在「代码索引」面板点「构建索引」。',
      }
    }

    const result = await this.deps.index.findSymbol({ root, name })
    if (!result.ok) {
      return { success: false, output: result.error, errorCode: 'INDEX_FAILED' }
    }
    if (result.data.length === 0) {
      return { success: true, output: `未找到符号「${name}」的定义` }
    }

    const lines = result.data.map((l) => `${l.path}:${l.symbol.line}  ${l.symbol.kind} ${l.symbol.name}`)
    return {
      success: true,
      output: `「${name}」的定义（${result.data.length} 处）：\n${lines.join('\n')}`,
      meta: { count: result.data.length },
    }
  }

  // ---------- 技能 ----------

  /**
   * 读取技能正文。
   *
   * 扫描与路径校验都在主进程：技能可能位于 userData（项目根之外），
   * 复用 fs.readFile 会被 resolveInRoot 拒绝，也会把「按名字读技能」
   * 退化成「按任意路径读文件」的安全漏洞。
   */
  private async readSkill(args: Record<string, unknown>, root: string): Promise<ToolResult> {
    if (!this.deps.skills) {
      return {
        success: false,
        output: '技能读取不可用（请在 Electron 中运行）',
        errorCode: 'TOOL_NOT_AVAILABLE',
      }
    }
    return execReadSkill(args, { skills: this.deps.skills, projectRoot: root })
  }

  // ---------- 任务进度 ----------
  /**
   * 记录待办清单。
   *
   * 不做持久化：任务进度是「本轮对话的 UI 状态」，由 useChatStore 从
   * 工具参数解析后渲染；执行器只需回显清单让模型确认已记录。
   */
  private writeTodos(args: Record<string, unknown>): ToolResult {
    const raw = args.todos
    if (!Array.isArray(raw)) {
      return { success: false, output: '参数 todos 必须是数组', errorCode: 'TOOL_ARGUMENT_INVALID' }
    }

    const items = raw
      .map((item) => item as { id?: unknown; content?: unknown; status?: unknown })
      .filter((item) => typeof item?.content === 'string')

    const done = items.filter((i) => i.status === 'completed').length
    const lines = items.map((i) => {
      const mark = i.status === 'completed' ? '[x]' : i.status === 'in_progress' ? '[>]' : '[ ]'
      return `${mark} ${String(i.content)}`
    })

    return {
      success: true,
      output: `待办清单已更新（${done}/${items.length} 已完成）：\n${lines.join('\n')}`,
      meta: { total: items.length, completed: done },
    }
  }

  // ---------- 命令执行 ----------

  /**
   * 运行测试。
   *
   * 命令来源是项目的生态标志文件（package.json / pytest.ini / go.mod /
   * Cargo.toml），与「任务级交付」共用同一份识别逻辑——否则模型跑
   * npm test 失败、交付报告却跑 pytest 通过，结论会自相矛盾。
   *
   * 不传 target 时跑全量；传了按生态拼目标（npm 需要 `--` 分隔，
   * pytest 直接接路径）。
   */
  private async runTests(args: Record<string, unknown>, root: string): Promise<ToolResult> {
    const target = optionalString(args, 'target')
    // target 只允许普通路径字符，避免被拼成额外的 shell 参数
    if (target && !/^[\w./\\@-]+$/.test(target)) {
      return {
        success: false,
        output: `target 含非法字符: ${target}`,
        errorCode: 'TOOL_ARGUMENT_INVALID',
      }
    }

    const base = await detectTestCommand(this.deps.fs, root)
    if (!base) {
      return {
        success: false,
        output:
          '项目未识别到测试配置（package.json 的 test 脚本 / pytest.ini / pyproject.toml / go.mod / Cargo.toml）。可改用 run_command 手动执行测试命令。',
        errorCode: 'NO_TEST_COMMAND',
      }
    }

    const command = target ? withTestTarget(base, target) : base
    return this.runCommand({ command }, root)
  }

  private async runCommand(
    args: Record<string, unknown>,
    root: string,
    defaultCommand?: string,
  ): Promise<ToolResult> {
    const command = optionalString(args, 'command') ?? defaultCommand
    if (!command) {
      return { success: false, output: '缺少 command 参数', errorCode: 'TOOL_ARGUMENT_INVALID' }
    }

    // cwd 相对项目根解析；拒绝逃逸
    const relCwd = optionalString(args, 'cwd') ?? ''
    if (relCwd.includes('..')) {
      return { success: false, output: '工作目录不能包含 ..', errorCode: 'PATH_ESCAPE' }
    }
    const cwd = relCwd ? `${root.replace(/[\\/]+$/, '')}/${relCwd}` : root

    /*
     * background=true：长驻命令进终端，立即返回。
     *
     * 为什么必须在**启动之前**分流：进程一旦 spawn 就无法再改挂到
     * 终端标签上。所以要在一开始就决定「进 PTY」还是「走内存管道」。
     *
     * 为什么由模型声明而不是代码猜命令名：
     * 命令文本无法可靠表达「会不会退出」——自定义脚本（./start.sh）、
     * 环境变量包裹（NODE_ENV=dev pnpm start）都猜不出来，关键词枚举
     * 永远不全。模型知道自己在起什么，让它声明是确定性最高的做法。
     *
     * 未声明时走阻塞执行（保持原行为），超时由 120 秒兜底强杀。
     */
    if (args.background === true) {
      if (!this.deps.runInTerminal) {
        return {
          success: false,
          output: '当前环境不支持在终端中后台运行命令（仅桌面端可用）',
          errorCode: 'BACKGROUND_UNAVAILABLE',
        }
      }
      return this.startInTerminal(command, cwd)
    }

    const result = await this.deps.shell.runCommand({ cwd, command })
    if (!result.ok) {
      return { success: false, output: result.error, errorCode: 'COMMAND_FAILED' }
    }

    const { stdout, stderr, exitCode, timedOut } = result.data
    const success = exitCode === 0 && !timedOut

    const parts: string[] = []
    if (timedOut) parts.push('⚠️ 命令执行超时，已被终止')
    if (stdout.trim()) parts.push(stdout.trim())
    if (stderr.trim()) parts.push(`[stderr]\n${stderr.trim()}`)
    if (parts.length === 0) parts.push(success ? '命令执行成功（无输出）' : `命令失败（退出码 ${exitCode}）`)

    return {
      success,
      output: parts.join('\n\n'),
      ...(success ? {} : { errorCode: timedOut ? 'TOOL_TIMEOUT' : 'COMMAND_EXIT_NONZERO' }),
      meta: { exitCode, timedOut },
    }
  }

  /**
   * 在集成终端里启动长驻进程（background=true 时调用）。
   *
   * 不对模型暴露独立工具，只作为 run_command 的一种执行分支：
   * 模型只需要知道「这条命令会不会自己退出」，不需要理解终端/PTY 概念。
   */
  private startInTerminal(command: string, cwd: string): ToolResult {
    const tabId = this.deps.runInTerminal!(command, cwd)
    return {
      success: true,
      output: `已在终端中后台启动：${command}\n\n它在终端标签中持续运行，用户可查看实时输出并随时中断。不要重复启动它，也不要等待它退出。`,
      meta: { tabId, background: true },
    }
  }

  // ---------- 诊断 ----------
  /**
   * 读取项目诊断（类型错误 / lint）。
   *
   * 这是模型「自我验证」的唯一手段：改完代码后调用它，才能确认
   * 没有引入类型错误，而不是靠猜。
   *
   * 用 `--no-install` 避免触发依赖安装（那会污染项目且极慢）；
   * 未装 typescript 时命令会失败，此时降级为「无诊断可用」而非报错，
   * 因为不是每个项目都有 tsconfig。
   */
  private async getErrors(args: Record<string, unknown>, root: string): Promise<ToolResult> {
    const source = optionalString(args, 'source') ?? 'typecheck'

    if (source === 'lint') {
      const result = await this.deps.shell.runCommand({
        cwd: root,
        command: 'npx --no-install eslint . --format compact --max-warnings=0',
      })
      return this.formatDiagnostics(result, 'lint')
    }

    // 默认 typecheck
    const result = await this.deps.shell.runCommand({
      cwd: root,
      command: 'npx --no-install tsc --noEmit --pretty false',
    })
    return this.formatDiagnostics(result, '类型检查')
  }

  /** 把 tsc / eslint 的输出整理成模型易读的形式 */
  private formatDiagnostics(
    result: Awaited<ReturnType<DesktopShellAPI['runCommand']>>,
    label: string,
  ): ToolResult {
    if (!result.ok) {
      return { success: false, output: result.error, errorCode: 'DIAGNOSTICS_FAILED' }
    }

    const { stdout, stderr, exitCode, timedOut } = result.data
    const text = `${stdout}\n${stderr}`.trim()

    if (timedOut) {
      return { success: false, output: `${label}超时`, errorCode: 'TOOL_TIMEOUT' }
    }

    // 退出码 0 = 无错误
    if (exitCode === 0) {
      return { success: true, output: `${label}通过，未发现错误`, meta: { errors: 0 } }
    }

    // 没有输出但退出码非 0：多半是工具未安装
    if (!text) {
      return {
        success: true,
        output: `${label}不可用（未安装对应工具或项目无配置），跳过`,
        meta: { errors: 0, skipped: true },
      }
    }

    // 截断超长输出，避免灌爆上下文（模型只需要前若干条定位问题）
    const MAX_LEN = 6000
    const truncated = text.length > MAX_LEN ? `${text.slice(0, MAX_LEN)}\n…（输出已截断）` : text

    return {
      success: true,
      output: `${label}发现错误：\n${truncated}`,
      meta: { errors: text.split('\n').filter((l) => l.trim()).length },
    }
  }

  // ---------- Git ----------

  private async gitStatus(root: string): Promise<ToolResult> {
    if (!this.deps.git) {
      return { success: false, output: 'Git 不可用', errorCode: 'TOOL_NOT_FOUND' }
    }
    const result = await this.deps.git.status({ root })
    if (!result.ok) {
      return { success: false, output: result.error, errorCode: 'GIT_FAILED' }
    }

    const { isRepo, branch, clean, files } = result.data
    if (!isRepo) {
      return { success: true, output: '当前项目不是 Git 仓库' }
    }
    if (clean) {
      return { success: true, output: `分支 ${branch}，工作区干净，无未提交更改` }
    }

    /*
     * GitFileStatus 有两个独立状态位：index（暂存区）与 worktree（工作区）。
     * 拼成两字符的 `XY` 形式（与 git status --short 一致），
     * 模型看到 `M ` 就知道是「已暂存」、` M` 是「未暂存」。
     */
    const lines = files.map((f) => {
      const staged = f.index.trim() || ' '
      const unstaged = f.worktree.trim() || ' '
      return `${staged}${unstaged}  ${f.path}`
    })
    return {
      success: true,
      output: `分支 ${branch}，${files.length} 个文件有更改（左=暂存区 右=工作区）：\n${lines.join('\n')}`,
      meta: { count: files.length, branch },
    }
  }

  private async gitDiff(args: Record<string, unknown>, root: string): Promise<ToolResult> {
    if (!this.deps.git) {
      return { success: false, output: 'Git 不可用', errorCode: 'TOOL_NOT_FOUND' }
    }
    /*
     * schema 里 path 是可选的（「留空查看全部」），因此这里不能强制要求。
     * 不传时用空字符串表示「整个仓库」，由 git 自身展开为全部变更。
     */
    const path = optionalString(args, 'path') ?? ''
    const staged = args.staged === true

    const result = await this.deps.git.diff({ root, path, staged })
    if (!result.ok) {
      return { success: false, output: result.error, errorCode: 'GIT_FAILED' }
    }
    if (!result.data.trim()) {
      return { success: true, output: path ? `「${path}」没有差异` : '没有未提交的差异' }
    }

    const MAX_LEN = 8000
    const diff =
      result.data.length > MAX_LEN
        ? `${result.data.slice(0, MAX_LEN)}\n…（diff 已截断）`
        : result.data
    return { success: true, output: diff }
  }

  private async gitStage(args: Record<string, unknown>, root: string): Promise<ToolResult> {
    if (!this.deps.git) {
      return { success: false, output: 'Git 不可用', errorCode: 'TOOL_NOT_FOUND' }
    }
    const raw = args.paths
    if (!Array.isArray(raw) || raw.length === 0) {
      return { success: false, output: '参数 paths 必须是非空数组', errorCode: 'TOOL_ARGUMENT_INVALID' }
    }
    const paths = raw.filter((p): p is string => typeof p === 'string')
    if (paths.length === 0) {
      return { success: false, output: '参数 paths 必须是非空字符串数组', errorCode: 'TOOL_ARGUMENT_INVALID' }
    }

    const result = await this.deps.git.stage({ root, paths })
    if (!result.ok) {
      return { success: false, output: result.error, errorCode: 'GIT_FAILED' }
    }
    return { success: true, output: `已暂存 ${paths.length} 个文件：${paths.join(', ')}` }
  }

  private async gitCommit(args: Record<string, unknown>, root: string): Promise<ToolResult> {
    if (!this.deps.git) {
      return { success: false, output: 'Git 不可用', errorCode: 'TOOL_NOT_FOUND' }
    }
    const message = requireString(args, 'message')

    const result = await this.deps.git.commit({ root, message })
    if (!result.ok) {
      return { success: false, output: result.error, errorCode: 'GIT_FAILED' }
    }
    return {
      success: true,
      output: `已提交：${result.data.hash.slice(0, 8)} ${message}`,
      meta: { hash: result.data.hash },
    }
  }

  private async gitBranch(root: string): Promise<ToolResult> {
    if (!this.deps.git) {
      return { success: false, output: 'Git 不可用', errorCode: 'TOOL_NOT_FOUND' }
    }
    const result = await this.deps.git.branches({ root })
    if (!result.ok) {
      return { success: false, output: result.error, errorCode: 'GIT_FAILED' }
    }

    const lines = result.data.map((b) => `${b.current ? '* ' : '  '}${b.name}`)
    return {
      success: true,
      output: lines.length > 0 ? `分支列表：\n${lines.join('\n')}` : '没有分支',
      meta: { count: result.data.length },
    }
  }
}

// ==================== 参数提取工具 ====================

function requireString(
  args: Record<string, unknown>,
  key: string,
  opts: { allowEmpty?: boolean } = {},
): string {
  const value = args[key]
  if (typeof value !== 'string') {
    throw new Error(`参数 ${key} 必须是字符串`)
  }
  if (!opts.allowEmpty && value.length === 0) {
    throw new Error(`参数 ${key} 不能为空`)
  }
  return value
}

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key]
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function optionalNumber(args: Record<string, unknown>, key: string): number | undefined {
  const value = args[key]
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

/** 格式化文件大小。 */
function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`
}
