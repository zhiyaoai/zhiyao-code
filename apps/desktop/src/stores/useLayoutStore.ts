/**
 * 布局状态：分栏尺寸与折叠状态。
 *
 * 只存 UI 偏好，不存业务数据（docs/06-前端规范.md §4.1）。
 * 持久化到 localStorage。
 */

import { create } from 'zustand'
import { persist } from 'zustand/middleware'

import { useTabsStore } from './useTabsStore.js'

interface LayoutState {
  sidebarWidth: number
  chatWidth: number
  sidebarCollapsed: boolean
  chatCollapsed: boolean
  /** 底部终端面板高度 */
  terminalHeight: number
  /** 终端是否展开 */
  terminalVisible: boolean
  /**
   * 终端面板是否最大化（占满编辑器区域）。
   *
   * 不持久化：这是临时视图态，重启后回到常规高度更符合预期
   * （与 terminalVisible 不同，那个表达的是「用户是否常驻使用终端」）。
   */
  terminalMaximized: boolean
  /** 侧边栏视图：文件树 / 搜索 / 代码索引 / Git */
  sidebarView: 'explorer' | 'search' | 'symbols' | 'git'
  /**
   * 全局搜索的限定目录（项目相对路径，空串表示全项目）。
   *
   * 「在文件夹中查找」需要把搜索限定在某个子目录里，
   * 否则点了和普通全局搜索没区别，等于一个假按钮。
   * 不持久化：这是一次性的检索意图，重启后回到全项目搜索。
   */
  searchScope: string
  setSearchScope: (scope: string) => void
  /**
   * 设置页是否打开。
   *
   * 不持久化：设置页是临时视图，重启后回到工作台才符合预期。
   */
  settingsOpen: boolean
  setSidebarWidth: (width: number) => void
  setChatWidth: (width: number) => void
  setTerminalHeight: (height: number) => void
  setSidebarView: (view: 'explorer' | 'search' | 'symbols' | 'git') => void
  setTerminalVisible: (visible: boolean) => void
  toggleTerminalMaximized: () => void
  toggleSidebar: () => void
  toggleChat: () => void
  toggleTerminal: () => void
  openSettings: () => void
  closeSettings: () => void
}

export const useLayoutStore = create<LayoutState>()(
  persist(
    (set) => ({
      // 侧栏 260 / 聊天 340：侧栏含 36px 活动栏 + 3px 间隙，内容卡片约 220，
      // 足够放下文件树；聊天栏按 40 字符正文宽度估算，340 是能容纳代码块不折行的下限
      sidebarWidth: 260,
      chatWidth: 340,
      sidebarCollapsed: false,
      chatCollapsed: false,
      terminalHeight: 200,
      terminalVisible: false,
      terminalMaximized: false,
      sidebarView: 'explorer',
      searchScope: '',
      settingsOpen: false,
      setSidebarWidth: (width) => set({ sidebarWidth: width }),
      setChatWidth: (width) => set({ chatWidth: width }),
      setTerminalHeight: (height) => set({ terminalHeight: height }),
      setSidebarView: (view) => set({ sidebarView: view }),
      setSearchScope: (scope) => set({ searchScope: scope }),
      setTerminalVisible: (visible) =>
        /*
         * 收起终端时同步退出最大化。
         * 否则「最大化 → 收起 → 再展开」会直接全屏，用户找不到编辑器。
         */
        set(() => ({ terminalVisible: visible, ...(visible ? {} : { terminalMaximized: false }) })),
      toggleTerminalMaximized: () => set((s) => ({ terminalMaximized: !s.terminalMaximized })),
      toggleSidebar: () => set((s) => ({ sidebarCollapsed: !s.sidebarCollapsed })),
      toggleChat: () => set((s) => ({ chatCollapsed: !s.chatCollapsed })),
      toggleTerminal: () => set((s) => ({
        terminalVisible: !s.terminalVisible,
        ...(s.terminalVisible ? { terminalMaximized: false } : {}),
      })),
      /*
       * 设置现在是编辑器区域的一个标签（见 useTabsStore），
       * settingsOpen 保留为派生标记：仍用于 Esc 关闭与命令面板的可用性判断，
       * 真实呈现由标签决定。
       */
      openSettings: () => {
        useTabsStore.getState().openSettingsTab()
        set({ settingsOpen: true })
      },
      closeSettings: () => {
        useTabsStore.getState().close('settings')
        set({ settingsOpen: false })
      },
    }),
    {
      name: 'zywork:layout',
      // 只持久化数据字段，不持久化方法
      partialize: (state) => ({
        sidebarWidth: state.sidebarWidth,
        chatWidth: state.chatWidth,
        sidebarCollapsed: state.sidebarCollapsed,
        chatCollapsed: state.chatCollapsed,
        terminalHeight: state.terminalHeight,
        terminalVisible: state.terminalVisible,
        sidebarView: state.sidebarView,
      }),
    },
  ),
)
