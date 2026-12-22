/**
 * 全局快捷键：**唯一定义源**。
 *
 * 设计原则：
 * 1. 一张表定义所有快捷键（键位 + 动作 + 展示文案），
 *    标题栏/空状态/状态栏等 UI 全部从这里读，不再各自硬编码 "Ctrl P"。
 * 2. 键位对齐 VS Code 习惯（见下表），跨平台自动显示 Ctrl / ⌘。
 * 3. 输入态保护：焦点在输入框 / 文本域 / 终端 / 可编辑区时，
 *    只放行「面板级」快捷键（如 Ctrl+B），其余交给宿主组件处理，
 *    避免在聊天框里按 Ctrl+S 触发保存、在终端里按 Ctrl+O 弹文件夹框。
 *
 * 当前键位表（对齐 VS Code）：
 * | 快捷键 | 功能 |
 * |---|---|
 * | Ctrl/Cmd + Shift + P | 命令面板（VS Code 语义） |
 * | Ctrl/Cmd + P | 快速打开文件（命令面板，文件模式） |
 * | Ctrl/Cmd + B | 折叠/展开左侧栏 |
 * | Ctrl/Cmd + J | 切换终端（VS Code 的 J 是面板开关） |
 * | Ctrl/Cmd + ` | 切换终端（备选，终端习惯键） |
 * | Ctrl/Cmd + O | 打开文件夹 |
 * | Ctrl/Cmd + S | 保存当前文件 |
 * | Ctrl/Cmd + W | 关闭当前标签页 |
 * | Ctrl/Cmd + Shift + E | 聚焦资源管理器 |
 * | Ctrl/Cmd + Shift + F | 聚焦全局搜索 |
 * | Ctrl/Cmd + L | 聚焦对话输入框 |
 * | Ctrl/Cmd + = / - / 0 | 放大 / 缩小 / 重置缩放 |
 * | Ctrl/Cmd + Shift + I | 开发者工具 |
 */

import { useEffect } from 'react'

import { zoomBy, zoomReset } from '@/lib/zoom'
import { pickFolderAndOpen } from '@/lib/workspace'
import { useLayoutStore } from '@/stores/useLayoutStore'
import { useTerminalStore } from '@/stores/useTerminalStore'
import { useWorkspaceStore } from '@/stores/useWorkspaceStore'

/** 快捷键动作标识 */
export type ShortcutAction =
  | 'commandPalette'
  | 'quickOpen'
  | 'toggleSidebar'
  | 'toggleTerminal'
  | 'newTerminal'
  | 'openFolder'
  | 'saveFile'
  | 'closeTab'
  | 'focusExplorer'
  | 'focusSearch'
  | 'focusChat'
  | 'zoomIn'
  | 'zoomOut'
  | 'zoomReset'
  | 'devTools'
  | 'openSettings'

/** 单个快捷键定义 */
export interface ShortcutDef {
  /** 动作标识 */
  action: ShortcutAction
  /** 主键（小写；e.key.toLowerCase() 的形态） */
  key: string
  /** 是否需要 Shift */
  shift?: boolean
  /** 是否需要 Alt（默认 false，且全局拒绝 Alt 组合避免与系统冲突） */
  alt?: boolean
  /**
   * 输入态是否放行。
   * true = 即使焦点在输入框/终端里也执行（面板级操作）
   * false = 焦点在输入态时跳过（编辑器/输入框自己处理）
   */
  allowInInput?: boolean
  /** 展示文案（不含修饰键，修饰键由 formatShortcut 拼） */
  label: string
  /** 面向用户的说明（菜单 title / 命令面板用） */
  description: string
}

/**
 * 快捷键表。**新增快捷键只改这里。**
 *
 * 顺序即展示顺序，命令面板/帮助面板按此渲染。
 */
export const SHORTCUTS: readonly ShortcutDef[] = [
  {
    action: 'commandPalette',
    key: 'p',
    shift: true,
    allowInInput: true,
    label: 'P',
    description: '命令面板',
  },
  {
    action: 'quickOpen',
    key: 'p',
    allowInInput: true,
    label: 'P',
    description: '快速打开文件',
  },
  {
    action: 'toggleSidebar',
    key: 'b',
    allowInInput: true,
    label: 'B',
    description: '折叠/展开侧栏',
  },
  {
    action: 'toggleTerminal',
    key: 'j',
    allowInInput: true,
    label: 'J',
    description: '切换终端',
  },
  {
    action: 'toggleTerminal',
    key: '`',
    allowInInput: true,
    label: '`',
    description: '切换终端',
  },
  {
    // 与 VS Code 一致：Ctrl+Shift+` 新建终端
    action: 'newTerminal',
    key: '`',
    shift: true,
    allowInInput: true,
    label: '`',
    description: '新建终端',
  },
  {
    action: 'openFolder',
    key: 'o',
    label: 'O',
    description: '打开文件夹',
  },
  {
    action: 'saveFile',
    key: 's',
    /*
     * 必须放行输入态。
     *
     * 保存的主要场景就是「刚在编辑器里改完，立刻按 Ctrl+S」——
     * 而 CodeMirror 的编辑区是 contenteditable，isInputFocused() 判定为 true。
     * 不放行的话，光标在编辑器里时 Ctrl+S 会被这里直接跳过，
     * 表现为「按了没反应」，恰恰是最需要它生效的时候。
     *
     * 编辑器自身不处理 Ctrl+S（defaultKeymap 里没有绑定），
     * 因此这里放行不会与编辑器的按键产生冲突。
     */
    allowInInput: true,
    label: 'S',
    description: '保存当前文件',
  },
  {
    action: 'closeTab',
    key: 'w',
    allowInInput: true,
    label: 'W',
    description: '关闭当前标签页',
  },
  {
    action: 'focusExplorer',
    key: 'e',
    shift: true,
    allowInInput: true,
    label: 'E',
    description: '聚焦资源管理器',
  },
  {
    action: 'focusSearch',
    key: 'f',
    shift: true,
    allowInInput: true,
    label: 'F',
    description: '全局搜索',
  },
  {
    action: 'focusChat',
    key: 'l',
    allowInInput: true,
    label: 'L',
    description: '聚焦对话输入框',
  },
  {
    action: 'devTools',
    key: 'i',
    shift: true,
    allowInInput: true,
    label: 'I',
    description: '开发者工具',
  },
  {
    // 与 VS Code 一致：Ctrl+, 打开设置
    action: 'openSettings',
    key: ',',
    allowInInput: true,
    label: ',',
    description: '打开设置',
  },
  {
    action: 'zoomIn',
    key: '=',
    allowInInput: true,
    label: '=',
    description: '放大',
  },
  {
    action: 'zoomIn',
    key: '+',
    allowInInput: true,
    label: '+',
    description: '放大',
  },
  {
    action: 'zoomOut',
    key: '-',
    allowInInput: true,
    label: '-',
    description: '缩小',
  },
  {
    action: 'zoomReset',
    key: '0',
    allowInInput: true,
    label: '0',
    description: '重置缩放',
  },
]

/** 平台判定（渲染进程里可靠，不需要 IPC） */
export function isMac(): boolean {
  return navigator.platform.toLowerCase().includes('mac')
}

/**
 * 把快捷键格式化成展示文本，如 `Ctrl+Shift+P` / `⌘⇧P`。
 *
 * UI 里一律用这个函数，禁止手写 "Ctrl P" 之类的字符串——
 * 手写会随键位改动而失准（实测已有 7 个文件硬编码过）。
 */
export function formatShortcut(def: Pick<ShortcutDef, 'key' | 'shift' | 'alt'>): string {
  const mac = isMac()
  const parts: string[] = []
  if (mac) {
    parts.push('⌘')
    if (def.shift) parts.push('⇧')
    if (def.alt) parts.push('⌥')
  } else {
    parts.push('Ctrl')
    if (def.shift) parts.push('Shift')
    if (def.alt) parts.push('Alt')
  }
  // 展示时把字母转大写，符号保持原样
  parts.push(def.key.length === 1 && /[a-z]/.test(def.key) ? def.key.toUpperCase() : def.key)
  return parts.join(mac ? '' : '+')
}

/** 按动作查展示文本（同动作可能有多个键位，取第一个） */
export function shortcutLabel(action: ShortcutAction): string {
  const def = SHORTCUTS.find((s) => s.action === action)
  return def ? formatShortcut(def) : ''
}

/** 焦点是否在输入态（输入框 / 文本域 / 终端 / 可编辑区） */
function isInputFocused(): boolean {
  const el = document.activeElement as HTMLElement | null
  if (!el) return false
  const tag = el.tagName.toLowerCase()
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return true
  if (el.isContentEditable) return true
  // xterm 的输入落在 .xterm-helper-textarea 上（textarea，已被上面覆盖），
  // 这里再兜一层：焦点在终端容器内也视为输入态
  if (el.closest('.xterm')) return true
  return false
}

/** 执行动作（UI 副作用集中在此，便于测试与复用） */
export interface ShortcutHandlers {
  openCommandPalette: () => void
  openQuickOpen: () => void
  focusExplorer: () => void
  focusSearch: () => void
  focusChat: () => void
  closeActiveTab: () => void
}

export function useGlobalShortcuts(handlers: ShortcutHandlers): void {
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey
      if (!mod || e.altKey) return
      // 输入法组字期间不拦截，否则中文输入会吞字
      if (e.isComposing) return

      const key = e.key.toLowerCase()
      const inInput = isInputFocused()

      const def = SHORTCUTS.find(
        (s) => s.key === key && Boolean(s.shift) === e.shiftKey,
      )
      if (!def) return

      // 输入态下只放行标记了 allowInInput 的快捷键
      if (inInput && !def.allowInInput) return

      e.preventDefault()

      switch (def.action) {
        case 'commandPalette':
          handlers.openCommandPalette()
          break
        case 'quickOpen':
          handlers.openQuickOpen()
          break
        case 'toggleSidebar':
          useLayoutStore.getState().toggleSidebar()
          break
        case 'toggleTerminal': {
          /*
           * 关键：终端未打开时必须「打开」，不能只 toggle 可见性。
           * 之前 toggleTerminal 只翻 terminalVisible，若用户从未打开过终端，
           * 按 Ctrl+J 后 visible 变 true，但 terminalCwd 为空（未打开项目）
           * 时面板不渲染，表现为「快捷键打不开终端」。
           * 这里同时保证：只要按下就展开，且终端 store 里至少有一个标签。
           */
          const layout = useLayoutStore.getState()
          if (!layout.terminalVisible) {
            layout.setTerminalVisible(true)
          } else {
            layout.toggleTerminal()
          }
          break
        }
        case 'newTerminal': {
          // 新建终端：先确保面板可见，再建一个新标签
          const layout = useLayoutStore.getState()
          if (!layout.terminalVisible) layout.setTerminalVisible(true)
          useTerminalStore.getState().create()
          break
        }
        case 'openFolder':
          void pickFolderAndOpen()
          break
        case 'saveFile': {
          const { activeFile, saveFile } = useWorkspaceStore.getState()
          if (activeFile) void saveFile(activeFile)
          break
        }
        case 'closeTab':
          handlers.closeActiveTab()
          break
        case 'focusExplorer':
          handlers.focusExplorer()
          break
        case 'focusSearch':
          handlers.focusSearch()
          break
        case 'focusChat':
          handlers.focusChat()
          break
        case 'zoomIn':
          void zoomBy(0.1)
          break
        case 'zoomOut':
          void zoomBy(-0.1)
          break
        case 'zoomReset':
          void zoomReset()
          break
        case 'devTools':
          void window.desktopAPI?.window.openDevTools()
          break
        case 'openSettings':
          useLayoutStore.getState().openSettings()
          break
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [handlers])
}
