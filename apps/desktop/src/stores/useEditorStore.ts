/**
 * 编辑器偏好。
 *
 * 只放**真正会生效**的项：字号、Tab 宽度、自动换行、自动保存。
 * 不预置「主题色」「字体族」这类没有实现支持的开关——设置项不生效
 * 比没有设置项更糟，用户会以为改了但实际没变。
 *
 * CodeEditor 通过 Compartment 重配这些扩展，不重建编辑器（保留撤销历史）。
 */

import { create } from 'zustand'
import { persist } from 'zustand/middleware'

interface EditorPreferences {
  /** 字号（px），12–20 */
  fontSize: number
  /** Tab 宽度（空格数），2 / 4 / 8 */
  tabSize: number
  /** 是否自动换行 */
  wordWrap: boolean
  /**
   * 是否自动保存。
   *
   * 默认关闭：AI 会直接改文件，自动保存会让「用户手改」和「AI 改」
   * 的边界变模糊，出问题时难以判断是谁写的。开启后按 800ms 防抖落盘。
   */
  autoSave: boolean
  setFontSize: (size: number) => void
  setTabSize: (size: number) => void
  setWordWrap: (enabled: boolean) => void
  setAutoSave: (enabled: boolean) => void
}

export const FONT_SIZE_MIN = 12
export const FONT_SIZE_MAX = 20

export const useEditorStore = create<EditorPreferences>()(
  persist(
    (set) => ({
      fontSize: 14,
      tabSize: 2,
      wordWrap: true,
      autoSave: false,
      setFontSize: (size) =>
        set({ fontSize: Math.min(FONT_SIZE_MAX, Math.max(FONT_SIZE_MIN, Math.round(size))) }),
      setTabSize: (size) => set({ tabSize: size }),
      setWordWrap: (enabled) => set({ wordWrap: enabled }),
      setAutoSave: (enabled) => set({ autoSave: enabled }),
    }),
    {
      name: 'zhiyao:editor',
      partialize: (state) => ({
        fontSize: state.fontSize,
        tabSize: state.tabSize,
        wordWrap: state.wordWrap,
        autoSave: state.autoSave,
      }),
    },
  ),
)
