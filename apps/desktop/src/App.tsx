/**
 * 应用根组件。
 *
 * 结构：
 * - 未登录 → 登录页
 * - 已登录 → 标题栏 + 三栏工作台 + 状态栏
 *
 * 主题实现说明：Semi Design 2.x 的 ConfigProvider 没有 theme 属性，
 * 主题完全通过 CSS 变量 + body 上的 theme-mode 属性实现。
 */

import { useCallback, useEffect, useMemo, useState } from 'react'

import zhCN from '@douyinfe/semi-ui/lib/es/locale/source/zh_CN'

import { LoginPage } from '@/components/auth/LoginPage'
import { CommandPalette } from '@/components/command/CommandPalette'
import { StatusBar } from '@/components/layout/StatusBar'
import { TitleBar } from '@/components/layout/TitleBar'
import { Workbench } from '@/components/layout/Workbench'
import { useGlobalShortcuts } from '@/hooks/useGlobalShortcuts'
import { ConfigProvider, Spin } from '@/semi'
import { useAuthStore } from '@/stores/useAuthStore'
import { useLayoutStore } from '@/stores/useLayoutStore'
import { syncThemeEffects, useThemeStore } from '@/stores/useThemeStore'
import { useWorkspaceStore } from '@/stores/useWorkspaceStore'

import styles from './App.module.css'

/** 聚焦到第一个匹配的元素（找不到就静默跳过，不抛错） */
function focusBySelector(selector: string): void {
  const el = document.querySelector<HTMLElement>(selector)
  el?.focus()
}

export function App() {
  const token = useAuthStore((s) => s.token)
  const restore = useAuthStore((s) => s.restore)
  const theme = useThemeStore((s) => s.theme)
  const [checking, setChecking] = useState(Boolean(token))
  const [paletteOpen, setPaletteOpen] = useState(false)

  const openPalette = useCallback(() => setPaletteOpen(true), [])
  const closePalette = useCallback(() => setPaletteOpen(false), [])

  /*
   * 聚焦对话输入框：快捷键与编辑器空态的「与 AI 对话」共用一份实现。
   * 先展开（若已折叠），再等一帧 DOM 更新后聚焦。
   */
  const focusChat = useCallback(() => {
    if (useLayoutStore.getState().chatCollapsed) {
      useLayoutStore.getState().toggleChat()
    }
    requestAnimationFrame(() => focusBySelector('[data-panel="chat"] textarea'))
  }, [])

  // 主题变化时同步 DOM 属性与 Electron 窗口外壳色
  useEffect(() => {
    syncThemeEffects(theme)
  }, [theme])

  /*
   * 设置页 Esc 返回工作台。
   *
   * 只在设置打开时挂监听：常驻监听会和命令面板 / 菜单 / 审批弹窗的
   * Esc 处理互相抢事件。
   */
  const settingsOpen = useLayoutStore((s) => s.settingsOpen)
  useEffect(() => {
    if (!settingsOpen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      // 设置页里有输入框（MCP 配置），正在编辑时不关页面
      const el = document.activeElement as HTMLElement | null
      const tag = el?.tagName.toLowerCase()
      if (tag === 'input' || tag === 'textarea') return
      useLayoutStore.getState().closeSettings()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [settingsOpen])

  // 启动时用已有 token 恢复登录态
  useEffect(() => {
    if (!token) {
      setChecking(false)
      return
    }
    void restore().finally(() => setChecking(false))
    // 仅在挂载时执行一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const isLoggedIn = Boolean(useAuthStore((s) => s.user))

  /*
   * 快捷键 handlers。
   *
   * 统一用 DOM 查询聚焦各面板：这些面板是跨 store 的 UI 关注点，
   * 与其在每个 store 里加「聚焦标记」字段，不如用 data 属性做单向指令，
   * 简单且不会污染业务状态。
   */
  const shortcutHandlers = useMemo(
    () => ({
      openCommandPalette: openPalette,
      openQuickOpen: openPalette,
      focusExplorer: () => {
        useLayoutStore.getState().setSidebarView('explorer')
        if (useLayoutStore.getState().sidebarCollapsed) {
          useLayoutStore.getState().toggleSidebar()
        }
        focusBySelector('[data-panel="explorer"] input, [data-panel="explorer"] [role="tree"]')
      },
      focusSearch: () => {
        useLayoutStore.getState().setSidebarView('search')
        if (useLayoutStore.getState().sidebarCollapsed) {
          useLayoutStore.getState().toggleSidebar()
        }
        // 视图切换后 DOM 需要一帧才更新
        requestAnimationFrame(() =>
          focusBySelector('[data-panel="search"] input'),
        )
      },
      focusChat: () => {
        focusChat()
      },
      closeActiveTab: () => {
        const { activeFile, closeFile } = useWorkspaceStore.getState()
        if (activeFile) closeFile(activeFile)
      },
    }),
    [openPalette, focusChat],
  )

  useGlobalShortcuts(shortcutHandlers)

  return (
    <ConfigProvider locale={zhCN}>
      <div className={styles.app}>
        {checking ? (
          <div className={styles.loading}>
            <Spin size="large" />
          </div>
        ) : isLoggedIn ? (
          <>
            <TitleBar onOpenPalette={openPalette} />
            <main className={styles.main}>
              <Workbench onFocusChat={focusChat} onOpenQuickOpen={openPalette} />
            </main>
            <StatusBar />
            {paletteOpen && <CommandPalette onClose={closePalette} />}
          </>
        ) : (
          <LoginPage />
        )}
      </div>
    </ConfigProvider>
  )
}
