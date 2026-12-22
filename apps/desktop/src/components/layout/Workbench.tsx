/**
 * 三栏主工作台：左文件树 / 中编辑器 + 终端 / 右对话。
 *
 * 这是应用唯一的外壳（对应 docs/01-PRD.md §4.1）。
 * 布局尺寸持久化到 localStorage。
 */

import { useCallback } from 'react'

import { ChatPanel } from '@/components/chat/ChatPanel'
import { DiffReviewPanel } from '@/components/diff/DiffReviewPanel'
import { EditorArea } from '@/components/editor/EditorArea'
import { ErrorBoundary } from '@/components/layout/ErrorBoundary'
import { ResizablePanel } from '@/components/layout/ResizablePanel'
import { Sidebar } from '@/components/layout/Sidebar'
import { TerminalPanel } from '@/components/terminal/TerminalPanel'
import { useCheckpointStore } from '@/stores/useCheckpointStore'
import { useLayoutStore } from '@/stores/useLayoutStore'
import { useWorkspaceStore } from '@/stores/useWorkspaceStore'

import styles from './Workbench.module.css'

export interface WorkbenchProps {
  /** 编辑器空态「与 AI 对话」 */
  onFocusChat: () => void
  /** 编辑器空态「快速打开文件」 */
  onOpenQuickOpen: () => void
}

export function Workbench({ onFocusChat, onOpenQuickOpen }: WorkbenchProps) {
  const {
    sidebarWidth,
    chatWidth,
    terminalHeight,
    terminalVisible,
    terminalMaximized,
    sidebarCollapsed,
    chatCollapsed,
    setSidebarWidth,
    setChatWidth,
    setTerminalHeight,
  } = useLayoutStore()
  const projectRoot = useWorkspaceStore((s) => s.projectRoot)
  // 有正在审阅的 checkpoint 时，编辑器区域切换为 diff 视图
  const reviewingId = useCheckpointStore((s) => s.reviewingId)

  const handleSidebarResize = useCallback(
    (size: number) => setSidebarWidth(size),
    [setSidebarWidth],
  )

  const handleChatResize = useCallback((size: number) => setChatWidth(size), [setChatWidth])

  const handleTerminalResize = useCallback(
    (size: number) => setTerminalHeight(size),
    [setTerminalHeight],
  )

  /*
   * 终端工作目录：优先项目根目录，未打开项目时传空串。
   *
   * 空串由主进程回退到用户主目录（见 electron/ipc/terminal.ts），
   * 渲染进程拿不到可靠的 home 路径，不在这一层猜。
   *
   * 另外：这里**不再把 terminalCwd 作为渲染条件**——之前写成
   * `terminalVisible && terminalCwd`，导致没打开项目时按 Ctrl+J 什么也不发生。
   * 终端是否显示只由 terminalVisible 决定。
   */
  const terminalCwd = projectRoot ?? ''

  /*
   * 设置页与内置浏览器都是**标签**（见 useTabsStore），不再整块替换编辑器区域。
   * 这里只保留 diff 审阅的优先级：审阅是临时态，需要占满编辑器区。
   */
  const mainArea = reviewingId ? (
    <ErrorBoundary label="Diff 审阅">
      <DiffReviewPanel />
    </ErrorBoundary>
  ) : (
    <ErrorBoundary label="编辑器">
      <EditorArea onFocusChat={onFocusChat} onOpenQuickOpen={onOpenQuickOpen} />
    </ErrorBoundary>
  )

  /*
   * 折叠一律用 `hidden` 而不是条件渲染。
   *
   * 条件渲染会改变 JSX 树形（`A` ↔ `<Panel right={A}/>`），React 判定为
   * 不同结构，于是把 A 整棵卸载重建。A 里可能是 TerminalPanel——
   * 卸载会 kill PTY、丢全部终端历史，重建时又同步创建 xterm + PTY，
   * 主线程被阻塞到看起来「卡死」（用户反馈：点击折叠各栏卡死）。
   *
   * 用 hidden 保持挂载，折叠只影响 display，组件状态与 PTY 全部保留。
   */

  /** 编辑器（或 diff）+ 终端 —— 两者各自是独立卡片 */
  const editorWithTerminal = (
    <ResizablePanel
      left={
        <div className={styles.panel}>
          <ErrorBoundary label="终端面板">
            <TerminalPanel cwd={terminalCwd} visible={terminalVisible} />
          </ErrorBoundary>
        </div>
      }
      right={<div className={styles.panel}>{mainArea}</div>}
      size={terminalHeight}
      onResize={handleTerminalResize}
      minSize={100}
      maxSize={600}
      direction="vertical"
      reverse
      maximize={terminalMaximized}
      hidden={!terminalVisible}
    />
  )

  /* 内层：编辑器（弹性） + 右侧对话栏（固定宽，从右边缘计算） */
  const mainInner = (
    <ResizablePanel
      left={
        <div className={styles.panel}>
          <ErrorBoundary label="AI 对话">
            <ChatPanel />
          </ErrorBoundary>
        </div>
      }
      right={editorWithTerminal}
      size={chatWidth}
      onResize={handleChatResize}
      minSize={260}
      maxSize={720}
      reverse
      hidden={chatCollapsed}
    />
  )

  return (
    <div className={styles.workbench}>
      {/* 外层：左侧栏（自带活动栏 + 内容卡片）+ 右侧主体。
          侧栏不套 .panel —— 它内部已经把活动栏和卡片分开了，
          再套一层会多出一个圆角外壳。
          sidebarWidth 语义是「整条侧栏占位」（含活动栏），
          拖动时直接改它，内容卡片宽度由 flex 自动吃掉剩余空间。 */}
      <ResizablePanel
        left={
          <ErrorBoundary label="侧边栏">
            <Sidebar />
          </ErrorBoundary>
        }
        size={sidebarWidth}
        onResize={handleSidebarResize}
        minSize={180}
        maxSize={480}
        right={mainInner}
        hidden={sidebarCollapsed}
      />
    </div>
  )
}
