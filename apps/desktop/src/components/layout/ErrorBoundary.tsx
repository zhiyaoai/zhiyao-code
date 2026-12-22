/**
 * 局部错误边界。
 *
 * 为什么需要：React 18 里任何渲染期异常都会卸载整棵组件树，
 * 用户看到的就是整屏白。IDE 这种多面板应用里，一个面板崩掉
 * （终端 / 编辑器 / diff）不该带走整个窗口——这正是一次
 * 主题切换白屏的直接原因（终端调了不存在的 setTheme）。
 *
 * 只做一件事：把异常限制在子树内，显示可读的错误 + 重试入口。
 * 不吞异常——仍然 console.error，便于 DevTools 定位。
 */

import { Component, type ErrorInfo, type ReactNode } from 'react'

import styles from './ErrorBoundary.module.css'

interface Props {
  /** 出错时的区域名称，用于提示文案（如「终端面板」） */
  label: string
  children: ReactNode
}

interface State {
  error: Error | null
}

export class ErrorBoundary extends Component<Props, State> {
  override state: State = { error: null }

  static getDerivedStateFromError(error: Error): State {
    return { error }
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error(`[${this.props.label}] 渲染失败`, error, info.componentStack)
  }

  private handleRetry = () => {
    this.setState({ error: null })
  }

  override render(): ReactNode {
    const { error } = this.state
    if (!error) return this.props.children

    return (
      <div className={styles.fallback}>
        <p className={styles.title}>{this.props.label}出现异常</p>
        <p className={styles.message}>{error.message}</p>
        <button type="button" className={styles.retry} onClick={this.handleRetry}>
          重试
        </button>
      </div>
    )
  }
}
