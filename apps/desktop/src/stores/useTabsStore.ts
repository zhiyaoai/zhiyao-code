/**
 * 标签页状态：编辑器区域的统一标签列表。
 *
 * 为什么单独一个 store 而不是塞进 useWorkspaceStore：
 * useWorkspaceStore 管的是「文件内容 + 文件树」，属于文件域；
 * 标签页是「编辑器区域展示了什么」，还包含设置页、内置浏览器这类
 * 非文件内容。两者生命周期不同（文件关闭要清内容，设置页关闭不涉及文件），
 * 混在一个 store 里会让 partialize、关闭逻辑全部耦合。
 *
 * 文件标签的内容仍由 useWorkspaceStore.openFiles 持有，
 * 这里只存「标签的顺序与身份」，避免同一份内容存两处。
 */

import { create } from 'zustand'

/** 标签类型 */
export type TabKind = 'file' | 'settings' | 'browser'

/** 统一的标签描述 */
export interface Tab {
  /** 唯一标识：file 用 `file:<path>`，设置用 `settings`，浏览器用 `browser:<id>` */
  id: string
  kind: TabKind
  /** 显示名（文件名 / 「设置」/ 页面标题） */
  title: string
  /** file 标签对应的文件路径（kind=file 时有值） */
  filePath?: string
  /** browser 标签的当前地址（kind=browser 时有值） */
  url?: string
}

interface TabsState {
  tabs: Tab[]
  activeId: string | null

  /** 打开文件标签（已存在则激活） */
  openFileTab: (path: string, title: string) => void
  /** 打开设置标签（单例，已存在则激活） */
  openSettingsTab: () => void
  /** 打开浏览器标签，返回新建的标签 id */
  openBrowserTab: (url: string, title?: string) => string
  /** 激活标签 */
  activate: (id: string) => void
  /** 关闭标签，返回关闭后应激活的标签 id（null 表示无标签） */
  close: (id: string) => string | null
  /** 更新标签标题（浏览器导航后同步页面标题） */
  setTitle: (id: string, title: string) => void
  /** 更新浏览器标签的地址 */
  setUrl: (id: string, url: string) => void
  /** 文件重命名后同步标签路径与 id */
  renameFileTab: (oldPath: string, newPath: string, title: string) => void
  /** 文件删除后移除对应标签 */
  removeFileTab: (path: string) => void
  /** 全部清空（切换项目时） */
  reset: () => void
}

/** 当前活动标签的相邻项：优先右侧，其次左侧 */
function neighborAfterClose(tabs: Tab[], closingId: string): string | null {
  const index = tabs.findIndex((t) => t.id === closingId)
  if (index < 0) return tabs[0]?.id ?? null
  return tabs[index + 1]?.id ?? tabs[index - 1]?.id ?? null
}

export const useTabsStore = create<TabsState>()((set, get) => ({
  tabs: [],
  activeId: null,

  openFileTab: (path, title) => {
    const id = `file:${path}`
    const { tabs } = get()
    if (tabs.some((t) => t.id === id)) {
      set({ activeId: id })
      return
    }
    set({ tabs: [...tabs, { id, kind: 'file', title, filePath: path }], activeId: id })
  },

  openSettingsTab: () => {
    const id = 'settings'
    const { tabs } = get()
    if (tabs.some((t) => t.id === id)) {
      set({ activeId: id })
      return
    }
    set({ tabs: [...tabs, { id, kind: 'settings', title: '设置' }], activeId: id })
  },

  openBrowserTab: (url, title) => {
    const id = `browser:${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
    const { tabs } = get()
    set({
      tabs: [...tabs, { id, kind: 'browser', title: title || url, url }],
      activeId: id,
    })
    return id
  },

  activate: (id) => set({ activeId: id }),

  close: (id) => {
    const { tabs, activeId } = get()
    const remaining = tabs.filter((t) => t.id !== id)
    // 关的不是当前标签：活动标签保持不变
    const nextActive = activeId === id ? neighborAfterClose(tabs, id) : activeId
    set({ tabs: remaining, activeId: remaining.some((t) => t.id === nextActive) ? nextActive : (remaining[0]?.id ?? null) })
    return get().activeId
  },

  setTitle: (id, title) =>
    set((s) => ({ tabs: s.tabs.map((t) => (t.id === id ? { ...t, title } : t)) })),

  setUrl: (id, url) =>
    set((s) => ({ tabs: s.tabs.map((t) => (t.id === id ? { ...t, url } : t)) })),

  renameFileTab: (oldPath, newPath, title) =>
    set((s) => {
      const oldId = `file:${oldPath}`
      const newId = `file:${newPath}`
      return {
        tabs: s.tabs.map((t) =>
          t.id === oldId ? { ...t, id: newId, filePath: newPath, title } : t,
        ),
        activeId: s.activeId === oldId ? newId : s.activeId,
      }
    }),

  removeFileTab: (path) => {
    const id = `file:${path}`
    const { tabs } = get()
    if (!tabs.some((t) => t.id === id)) return
    get().close(id)
  },

  reset: () => set({ tabs: [], activeId: null }),
}))
