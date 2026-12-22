/**
 * 终端标签页状态。
 *
 * 为什么要独立 store：
 * 之前终端 id 硬编码成 `user-main`，全局只能有一个终端，
 * 关闭再打开还会复用同一个 PTY（历史输出混在一起）。
 * 多终端需要「id 列表 + 当前激活项」这份状态跨组件共享
 * （Workbench 渲染、快捷键新建、标题栏菜单都用得到），
 * 放进 useLayoutStore 会混淆「布局偏好」与「运行时资源」的职责，
 * 因此单独一个 store。
 *
 * 注意：这里只存「有哪些终端」，PTY 进程由主进程持有，
 * 关闭标签时调用方负责 kill，避免泄漏。
 */

import { create } from 'zustand'

/** 单个终端标签 */
export interface TerminalTab {
  /** PTY id（与主进程一致） */
  id: string
  /** 展示名，如「终端 1」「终端 2」 */
  title: string
  /**
   * 该终端的工作目录（绝对路径）。
   *
   * 为空表示跟随项目根目录（Workbench 传入的 cwd）。
   * 「在集成终端中打开某个文件夹」会显式带上目录，
   * 这样一个终端会话可以钉在子目录上，与项目根终端并存。
   */
  cwd?: string
  /**
   * 当前正在执行的命令（原始文本）。
   *
   * 语义是「用户敲下回车、且 shell 还在跑这条命令」：
   * - 回车时写入
   * - 检测到命令结束（PTY 子进程消失 / 提示符重新出现）时清空
   *
   * 为什么需要它：聊天面板的「N 个命令运行中」要展示具体在跑什么，
   * 而 xterm 本身不暴露「当前命令」这个概念。
   */
  runningCommand?: string
  /** 该命令开始执行的时间戳（毫秒），用于展示耗时与排序 */
  commandStartedAt?: number
}

interface TerminalState {
  tabs: TerminalTab[]
  /** 当前激活的终端 id */
  activeId: string | null
  /**
   * 待写入的命令（id → 命令）。
   *
   * 为什么需要：新建终端时 PTY 是在 TerminalPanel 的 effect 里异步创建的，
   * 调用方拿到 id 立刻 write 会命中「终端不存在」。
   * 把命令暂存在这里，TerminalPanel 在 create 成功后统一 flush。
   */
  pendingCommands: Record<string, string>

  /** 新建终端，返回新 id */
  create: (cwd?: string) => string
  /** 关闭指定终端，返回被关闭的 id（调用方负责 kill PTY） */
  close: (id: string) => string | null
  /** 切换激活终端 */
  activate: (id: string) => void
  /** 登记一条待写入命令（终端就绪后由 TerminalPanel 执行） */
  queueCommand: (id: string, command: string) => void
  /** 取出并清除某终端的待执行命令 */
  takeCommand: (id: string) => string | null
  /**
   * 标记某终端开始执行一条命令。
   *
   * 由 TerminalPanel 在用户回车时调用；命令为空（单纯按回车）时不动状态。
   */
  markCommandStart: (id: string, command: string) => void
  /** 标记某终端的命令已结束（回到提示符） */
  markCommandEnd: (id: string) => void
  /** 关闭全部（关闭项目时用） */
  reset: () => void
}

let seq = 0

export const useTerminalStore = create<TerminalState>()((set, get) => ({
  tabs: [],
  activeId: null,
  pendingCommands: {},

  create: (cwd) => {
    seq++
    const id = `term-${Date.now()}-${seq}`
    const tab: TerminalTab = {
      id,
      title: cwd ? cwd.split(/[\\/]/).filter(Boolean).pop() || `终端 ${seq}` : `终端 ${seq}`,
      ...(cwd ? { cwd } : {}),
    }
    set((s) => ({ tabs: [...s.tabs, tab], activeId: id }))
    return id
  },

  close: (id) => {
    const { tabs, activeId, pendingCommands } = get()
    const index = tabs.findIndex((t) => t.id === id)
    if (index < 0) return null

    const remaining = tabs.filter((t) => t.id !== id)
    // 关掉当前激活项时，优先激活它右侧的，没有就取左侧最后一个
    let nextActive = activeId
    if (activeId === id) {
      nextActive = remaining[Math.min(index, remaining.length - 1)]?.id ?? null
    }
    const nextCommands = { ...pendingCommands }
    delete nextCommands[id]
    set({ tabs: remaining, activeId: nextActive, pendingCommands: nextCommands })
    return id
  },

  activate: (id) => set({ activeId: id }),

  queueCommand: (id, command) =>
    set((s) => ({ pendingCommands: { ...s.pendingCommands, [id]: command } })),

  takeCommand: (id) => {
    const { pendingCommands } = get()
    const command = pendingCommands[id]
    if (!command) return null
    const next = { ...pendingCommands }
    delete next[id]
    set({ pendingCommands: next })
    return command
  },

  reset: () => set({ tabs: [], activeId: null, pendingCommands: {} }),

  markCommandStart: (id, command) => {
    const trimmed = command.trim()
    if (!trimmed) return
    set((s) => ({
      tabs: s.tabs.map((t) =>
        t.id === id
          ? { ...t, runningCommand: trimmed, commandStartedAt: Date.now() }
          : t,
      ),
    }))
  },

  markCommandEnd: (id) =>
    set((s) => ({
      tabs: s.tabs.map((t) => {
        if (t.id !== id || !t.runningCommand) return t
        // 显式 delete 而不是置 undefined：保持对象结构干净，便于序列化
        const { runningCommand: _c, commandStartedAt: _t, ...rest } = t
        return rest
      }),
    })),
}))
