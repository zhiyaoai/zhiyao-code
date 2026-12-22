/**
 * 全局命令面板（Ctrl/Cmd + Shift + P 或 Ctrl/Cmd + P）。
 *
 * 之前整个应用没有命令入口，所有操作都依赖鼠标点击固定位置。
 * 命令面板把分散在活动栏、标题栏、右键菜单里的动作收敛到一个可搜索的入口。
 *
 * 与 useGlobalShortcuts 的分工：
 * - 快捷键表管「按什么键触发什么」，是键位绑定的唯一来源
 * - 本文件管「用户能搜到什么命令」，是动作目录
 * 两者有意不合并：同一动作可能没有快捷键（如「新对话」），
 * 也有快捷键只作用于面板不产生命令项（如缩放）。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { IconLoading, IconSearchStroked } from '@/semi'
import { useAuthStore } from '@/stores/useAuthStore'
import { useChatStore } from '@/stores/useChatStore'
import { useLayoutStore } from '@/stores/useLayoutStore'
import { useWorkspaceStore } from '@/stores/useWorkspaceStore'

import styles from './CommandPalette.module.css'

interface Command {
  id: string
  title: string
  /** 分组标签，用于在列表里做视觉分区 */
  group: string
  /** 额外搜索关键词（拼音首字母、英文别名等） */
  keywords?: string
  run: () => void | Promise<void>
}

/** 打开文件夹对话框（与文件树头部按钮走同一条 IPC） */
async function pickFolder(): Promise<void> {
  const api = window.desktopAPI?.shell
  if (!api) return
  const result = await api.openFolderDialog()
  if (result.ok && result.data) {
    await useWorkspaceStore.getState().setProject(result.data)
  }
}

function buildCommands(): Command[] {
  const workspace = useWorkspaceStore.getState()
  const chat = useChatStore.getState()

  return [
    {
      id: 'folder.open',
      title: '打开项目文件夹',
      group: '项目',
      keywords: 'open folder project',
      run: pickFolder,
    },
    {
      id: 'folder.close',
      title: '关闭当前项目',
      group: '项目',
      keywords: 'close folder',
      run: () => useWorkspaceStore.getState().clearProject(),
    },
    {
      id: 'file.save',
      title: '保存当前文件',
      group: '文件',
      keywords: 'save file',
      run: () => {
        const { activeFile, saveFile } = useWorkspaceStore.getState()
        if (activeFile) return saveFile(activeFile)
      },
    },
    {
      id: 'file.close',
      title: '关闭当前文件',
      group: '文件',
      keywords: 'close file tab',
      run: () => {
        const { activeFile, closeFile } = useWorkspaceStore.getState()
        if (activeFile) closeFile(activeFile)
      },
    },
    {
      id: 'view.explorer',
      title: '视图：资源管理器',
      group: '视图',
      keywords: 'explorer files',
      run: () => useLayoutStore.getState().setSidebarView('explorer'),
    },
    {
      id: 'view.search',
      title: '视图：全局搜索',
      group: '视图',
      keywords: 'search grep',
      run: () => useLayoutStore.getState().setSidebarView('search'),
    },
    {
      id: 'view.symbols',
      title: '视图：代码索引',
      group: '视图',
      keywords: 'symbol index code',
      run: () => useLayoutStore.getState().setSidebarView('symbols'),
    },
    {
      id: 'view.git',
      title: '视图：Git',
      group: '视图',
      keywords: 'git scm',
      run: () => useLayoutStore.getState().setSidebarView('git'),
    },
    {
      id: 'view.terminal',
      title: '切换终端面板',
      group: '视图',
      keywords: 'terminal shell',
      run: () => useLayoutStore.getState().toggleTerminal(),
    },
    {
      id: 'view.settings',
      title: '打开设置',
      group: '视图',
      keywords: 'settings preferences config',
      run: () => useLayoutStore.getState().openSettings(),
    },
    {
      id: 'chat.new',
      title: '新对话',
      group: '对话',
      keywords: 'new chat conversation',
      run: () => useChatStore.getState().clear(),
    },
    {
      id: 'chat.stop',
      title: '停止当前生成',
      group: '对话',
      keywords: 'stop abort',
      run: () => useChatStore.getState().abort(),
    },
    {
      id: 'account.logout',
      title: '退出登录',
      group: '账号',
      keywords: 'logout sign out',
      run: () => useAuthStore.getState().logout(),
    },
  ].filter((cmd) => {
    // 只在相关状态可用时展示，避免点了没反应
    if (cmd.id.startsWith('file.') || cmd.id === 'folder.close') return Boolean(workspace.projectRoot)
    if (cmd.id === 'chat.stop') return chat.running
    if (cmd.id === 'chat.new') return chat.messages.length > 0
    return true
  })
}

/** 简单的模糊匹配：子串命中即算，按命中位置排序 */
function scoreOf(command: Command, query: string): number {
  if (!query) return 0
  const q = query.toLowerCase()
  const title = command.title.toLowerCase()
  const direct = title.indexOf(q)
  if (direct >= 0) return direct
  const keywords = command.keywords?.toLowerCase() ?? ''
  if (keywords.includes(q) || `${title} ${keywords}`.includes(q)) return 100
  return -1
}

export function CommandPalette({ onClose }: { onClose: () => void }) {
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  const [busy, setBusy] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)

  // 命令表在打开时快照一次：执行期间 store 变化不应该让列表跳动
  const commands = useMemo(() => buildCommands(), [])

  const filtered = useMemo(() => {
    const scored = commands
      .map((cmd) => ({ cmd, score: scoreOf(cmd, query) }))
      .filter((item) => item.score >= 0)
    if (query) scored.sort((a, b) => a.score - b.score)
    return scored.map((item) => item.cmd)
  }, [commands, query])

  useEffect(() => {
    inputRef.current?.focus()
  }, [])

  // Esc 在全局监听：焦点可能因为点击列表项而离开输入框，
  // 只绑在 input 上会导致「点了某项但没执行」的场景关不掉面板。
  useEffect(() => {
    const handleEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', handleEscape)
    return () => window.removeEventListener('keydown', handleEscape)
  }, [onClose])

  // 选中项滚入可视区
  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(`[data-index="${activeIndex}"]`)
    el?.scrollIntoView({ block: 'nearest' })
  }, [activeIndex])

  const execute = useCallback(
    async (command: Command | undefined) => {
      if (!command || busy) return
      setBusy(true)
      try {
        await command.run()
      } finally {
        onClose()
      }
    },
    [busy, onClose],
  )

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setActiveIndex((i) => (filtered.length === 0 ? 0 : (i + 1) % filtered.length))
      return
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      setActiveIndex((i) => (filtered.length === 0 ? 0 : (i - 1 + filtered.length) % filtered.length))
      return
    }
    if (e.key === 'Enter') {
      e.preventDefault()
      void execute(filtered[activeIndex])
    }
  }

  return (
    <div
      className={styles.backdrop}
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div className={styles.panel} role="dialog" aria-modal="true" aria-label="命令面板">
        <div className={styles.inputRow}>
          <IconSearchStroked size="small" />
          <input
            ref={inputRef}
            className={styles.input}
            value={query}
            placeholder="输入命令名称…"
            onChange={(e) => {
              setQuery(e.target.value)
              setActiveIndex(0)
            }}
            onKeyDown={handleKeyDown}
          />
          {busy && <IconLoading size="small" />}
        </div>

        <div className={styles.list} ref={listRef}>
          {filtered.length === 0 && <div className={styles.empty}>没有匹配的命令</div>}
          {filtered.map((cmd, index) => (
            <button
              key={cmd.id}
              type="button"
              data-index={index}
              className={`${styles.item} ${index === activeIndex ? styles.itemActive : ''}`}
              onMouseEnter={() => setActiveIndex(index)}
              onClick={() => void execute(cmd)}
            >
              <span className={styles.itemTitle}>{cmd.title}</span>
              <span className={styles.itemGroup}>{cmd.group}</span>
            </button>
          ))}
        </div>

        <div className={styles.footer}>
          <span>↑↓ 选择</span>
          <span>Enter 执行</span>
          <span>Esc 关闭</span>
        </div>
      </div>
    </div>
  )
}
