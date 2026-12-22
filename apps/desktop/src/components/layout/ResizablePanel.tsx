/**
 * 可拖拽分栏容器。
 *
 * Semi 不提供此组件（docs/06-前端规范.md §2.3 明确要求自建）。
 * 支持：横向/纵向分栏、最小/最大宽度、双击复位、拖拽时禁用文本选中。
 */

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'

import styles from './ResizablePanel.module.css'

export interface ResizablePanelProps {
  /** 左侧（或上方）内容 */
  left: ReactNode
  /** 右侧（或下方）内容 */
  right: ReactNode
  /** 初始尺寸（px），默认 260 */
  defaultSize?: number
  /** 最小尺寸，默认 160 */
  minSize?: number
  /** 最大尺寸，默认 600 */
  maxSize?: number
  /** 方向，默认横向 */
  direction?: 'horizontal' | 'vertical'
  /** 尺寸变化回调 */
  onResize?: (size: number) => void
  /** 外部受控尺寸 */
  size?: number
  /**
   * 反向布局：第一个面板放在右侧（或下方），尺寸从容器右边缘计算。
   * 用于「编辑器 + 右侧对话栏」这种右侧固定宽度的场景。
   */
  reverse?: boolean
  /**
   * 最大化：left 占满整个容器，分隔条与 right 一起隐藏。
   *
   * 为什么不靠把 size 设成一个大数：pane 是 `flex: 0 0 auto` 固定高度，
   * 超出容器的部分会被 overflow 裁掉，终端底部会看不见。
   * 这里显式改成弹性占满，同时保留 left 的挂载（卸载会丢 xterm 历史）。
   */
  maximize?: boolean
  /**
   * 隐藏 left（折叠该栏），但**保持挂载**。
   *
   * 为什么不能用条件渲染（`collapsed ? <main/> : <Panel left=.../>`）：
   * 那样会改变 JSX 树形，React 判定为不同结构，于是把 right 子树
   * 整体卸载再重建。right 里可能是 TerminalPanel（卸载会 kill PTY、
   * 丢全部终端历史）或 CodeMirror（丢撤销栈）。
   * 切换折叠时重建 xterm/PTY 还会造成主线程长时间阻塞（表现为卡死）。
   *
   * 用 display:none 隐藏：子组件保持挂载，xterm 的 ResizeObserver
   * 在 offsetParent === null 时自动跳过 fit，恢复显示时再重新适配。
   */
  hidden?: boolean
}

export function ResizablePanel({
  left,
  right,
  defaultSize = 260,
  minSize = 160,
  maxSize = 600,
  direction = 'horizontal',
  onResize,
  size: controlledSize,
  reverse = false,
  maximize = false,
  hidden = false,
}: ResizablePanelProps) {
  const [internalSize, setInternalSize] = useState(defaultSize)
  const [dragging, setDragging] = useState(false)
  const containerRef = useRef<HTMLDivElement>(null)

  const size = controlledSize ?? internalSize
  const isHorizontal = direction === 'horizontal'

  const clamp = useCallback(
    (value: number) => Math.min(maxSize, Math.max(minSize, value)),
    [minSize, maxSize],
  )

  const updateSize = useCallback(
    (value: number) => {
      const next = clamp(value)
      if (controlledSize === undefined) {
        setInternalSize(next)
      }
      onResize?.(next)
    },
    [clamp, controlledSize, onResize],
  )

  const handlePointerDown = useCallback((e: React.PointerEvent) => {
    e.preventDefault()
    setDragging(true)
  }, [])

  useEffect(() => {
    if (!dragging) return

    const handleMove = (e: PointerEvent) => {
      const rect = containerRef.current?.getBoundingClientRect()
      if (!rect) return

      let next: number
      if (isHorizontal) {
        // 反向布局：尺寸从右边缘计算
        next = reverse ? rect.right - e.clientX : e.clientX - rect.left
      } else {
        next = reverse ? rect.bottom - e.clientY : e.clientY - rect.top
      }
      updateSize(next)
    }

    const handleUp = () => setDragging(false)

    // 拖拽期间禁用文本选中，避免选中内容
    document.body.style.userSelect = 'none'
    document.body.style.cursor = isHorizontal ? 'col-resize' : 'row-resize'

    window.addEventListener('pointermove', handleMove)
    window.addEventListener('pointerup', handleUp)

    return () => {
      document.body.style.userSelect = ''
      document.body.style.cursor = ''
      window.removeEventListener('pointermove', handleMove)
      window.removeEventListener('pointerup', handleUp)
    }
  }, [dragging, isHorizontal, reverse, updateSize])

  // 双击分隔条复位
  const handleDoubleClick = useCallback(() => {
    updateSize(defaultSize)
  }, [defaultSize, updateSize])

  const leftStyle = maximize
    ? { flex: '1 1 auto' }
    : isHorizontal
      ? { width: size, flex: '0 0 auto' }
      : { height: size, flex: '0 0 auto' }

  /*
   * 折叠态：**只隐藏 left 这一栏**，right 保留并占满整个容器。
   *
   * 这里曾经写错成「整个容器 display:none」，结果点折叠时
   * right（编辑器 / 终端 / 整个工作台）也跟着消失——因为三层是嵌套的：
   * 外层 left=侧栏、right=内层；内层 left=对话、right=编辑器+终端。
   * 隐藏外层容器等于把整个界面抹掉（用户反馈：点左折叠全部消失）。
   *
   * 正确语义：折叠 = 收起「这一栏」，让剩下的内容吃掉它的空间。
   * 与 maximize 恰好相反（maximize 隐藏 right，让 left 占满）。
   */
  const containerClass = `${styles.container} ${isHorizontal ? styles.horizontal : styles.vertical} ${
    reverse ? styles.reverse : ''
  }`

  /*
   * **所有状态共用同一个 JSX 结构，只切样式**。
   *
   * 为什么不能写成 `if (hidden) return <另一种结构/>`：
   * React 无 key 时按子节点**索引**复用组件。hidden 时是
   * [pane, paneFill]，不隐藏时是 [pane, divider, paneFill]，
   * paneFill 从索引 1 挪到索引 2，React 判定为新节点而卸载重建——
   * right 里可能是 TerminalPanel（重建会 kill PTY、重开 xterm）
   * 或 CodeMirror（丢撤销栈）。来回折叠几次主线程就被打满（用户反馈卡死）。
   *
   * 这里给三个子节点固定 key，React 按 key 匹配，结构恒定，
   * 折叠只改变 display / 是否渲染分隔条，right 子树永不重建。
   */
  return (
    <div ref={containerRef} className={containerClass}>
      <div key="pane" className={styles.pane} style={hidden ? { display: 'none' } : leftStyle}>
        {left}
      </div>
      {!maximize && !hidden && (
        <div
          key="divider"
          className={`${styles.divider} ${dragging ? styles.dragging : ''}`}
          onPointerDown={handlePointerDown}
          onDoubleClick={handleDoubleClick}
          role="separator"
          aria-orientation={isHorizontal ? 'vertical' : 'horizontal'}
          aria-valuenow={size}
          aria-valuemin={minSize}
          aria-valuemax={maxSize}
        />
      )}
      {/*
        最大化时只隐藏 right，不卸载：
        right 里可能是 CodeMirror 编辑器，卸载会丢撤销历史与滚动位置。
        display:none 期间尺寸为 0，恢复时 CodeMirror 不需要重新 fit（它按行高布局）。
      */}
      <div
        key="fill"
        className={styles.paneFill}
        style={maximize ? { display: 'none' } : undefined}
      >
        {right}
      </div>
    </div>
  )
}
