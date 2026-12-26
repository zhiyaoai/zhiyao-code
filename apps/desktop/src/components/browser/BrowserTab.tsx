/**
 * 内置浏览器标签。
 *
 * 用 Electron <webview> 承载页面：
 * - 与标签页同生命周期（切走即隐藏、关闭即销毁），不会像 BrowserView 那样位置错乱
 * - 渲染进程可直接 executeJavaScript，AI 工具经 browserRegistry 操作它
 *
 * 安全基线（与主进程 main.ts 保持一致）：
 * - webview 不开启 nodeIntegration
 * - 新窗口一律拦截（target=_blank 不外弹，避免脱离标签管理）
 */

import { useEffect, useRef, useState } from 'react'

import { IconChevronLeft, IconCrossStroked, IconRefresh } from '@/semi'
import { registerBrowserView, unregisterBrowserView } from '@/lib/browserRegistry'
import { useTabsStore } from '@/stores/useTabsStore'

import styles from './BrowserTab.module.css'

/** Electron 的 webview 元素（React 未内置类型） */
interface WebviewElement extends HTMLElement {
  getURL(): string
  loadURL(url: string): Promise<void>
  reload(): void
  goBack(): void
  goForward(): void
  canGoBack(): boolean
  canGoForward(): boolean
  executeJavaScript(code: string, userGesture?: boolean): Promise<unknown>
  addEventListener(type: string, listener: (ev: Event) => void): void
  removeEventListener(type: string, listener: (ev: Event) => void): void
}

export interface BrowserTabProps {
  /** 标签 id（AI 工具用它定位这个页面） */
  tabId: string
  /** 初始地址 */
  initialUrl: string
}

/** 规范化用户输入：补全协议，纯域名当作 https */
function normalizeUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(trimmed)) return trimmed
  // localhost:5173 这类本地地址默认 http，其余默认 https
  if (/^(localhost|127\.0\.0\.1)(:\d+)?/i.test(trimmed)) return `http://${trimmed}`
  return `https://${trimmed}`
}

export function BrowserTab({ tabId, initialUrl }: BrowserTabProps) {
  const containerRef = useRef<HTMLDivElement>(null)
  const webviewRef = useRef<WebviewElement | null>(null)
  const [address, setAddress] = useState(initialUrl)
  const [canBack, setCanBack] = useState(false)
  const [canForward, setCanForward] = useState(false)
  const [loading, setLoading] = useState(false)
  const setTitle = useTabsStore((s) => s.setTitle)
  const setUrl = useTabsStore((s) => s.setUrl)

  /*
   * webview 必须用原生 DOM 创建，不能用 JSX：
   * React 会把未知标签当作普通元素渲染，不会触发 Electron 的 webview 初始化。
   */
  useEffect(() => {
    const container = containerRef.current
    if (!container) return

    const wv = document.createElement('webview') as WebviewElement
    wv.setAttribute('src', normalizeUrl(initialUrl) || 'about:blank')
    wv.setAttribute('allowpopups', 'false')
    wv.setAttribute('partition', 'persist:zhiyao-browser')
    wv.style.width = '100%'
    wv.style.height = '100%'
    wv.style.border = 'none'
    container.appendChild(wv)
    webviewRef.current = wv

    /** 同步地址栏、标题、前进后退可用性 */
    const sync = () => {
      try {
        const current = wv.getURL()
        if (current) {
          setAddress(current)
          setUrl(tabId, current)
        }
        setCanBack(wv.canGoBack())
        setCanForward(wv.canGoForward())
      } catch {
        // 导航中取 URL 会抛，忽略
      }
    }

    const onStart = () => setLoading(true)
    const onStop = () => {
      setLoading(false)
      sync()
    }
    const onNavigate = () => {
      sync()
      try {
        // getTitle 是 Electron webview 的运行时方法，类型声明里没有
        const title = (wv as unknown as { getTitle?(): string }).getTitle?.() || wv.getURL()
        if (title) setTitle(tabId, title)
      } catch {
        // 忽略
      }
    }

    wv.addEventListener('did-start-loading', onStart)
    wv.addEventListener('did-stop-loading', onStop)
    wv.addEventListener('did-navigate', onNavigate)
    wv.addEventListener('did-navigate-in-page', onNavigate)
    wv.addEventListener('page-title-updated', onNavigate)

    // 注册到 AI 可访问的注册表
    registerBrowserView(tabId, wv)

    return () => {
      unregisterBrowserView(tabId)
      wv.removeEventListener('did-start-loading', onStart)
      wv.removeEventListener('did-stop-loading', onStop)
      wv.removeEventListener('did-navigate', onNavigate)
      wv.removeEventListener('did-navigate-in-page', onNavigate)
      wv.removeEventListener('page-title-updated', onNavigate)
      wv.remove()
      webviewRef.current = null
    }
    // initialUrl 只在首次挂载时使用，后续导航由地址栏驱动
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabId])

  const go = (raw: string) => {
    const url = normalizeUrl(raw)
    if (!url || !webviewRef.current) return
    void webviewRef.current.loadURL(url)
  }

  return (
    <div className={styles.container}>
      <div className={styles.toolbar}>
        <button
          type="button"
          className={styles.navButton}
          disabled={!canBack}
          onClick={() => webviewRef.current?.goBack()}
          title="后退"
        >
          <IconChevronLeft size="small" />
        </button>
        <button
          type="button"
          className={`${styles.navButton} ${styles.forwardButton}`}
          disabled={!canForward}
          onClick={() => webviewRef.current?.goForward()}
          title="前进"
        >
          <IconChevronLeft size="small" />
        </button>
        <button
          type="button"
          className={styles.navButton}
          onClick={() => webviewRef.current?.reload()}
          title="刷新"
        >
          <IconRefresh size="small" className={loading ? styles.spinning : undefined} />
        </button>

        <input
          className={styles.address}
          value={address}
          onChange={(e) => setAddress(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') go(address)
          }}
          placeholder="输入网址，回车打开"
          spellCheck={false}
        />

        <button
          type="button"
          className={styles.navButton}
          onClick={() => go(address)}
          title="打开"
        >
          <IconCrossStroked size="small" className={styles.goIcon} />
        </button>
      </div>

      <div ref={containerRef} className={styles.webviewHost} />
    </div>
  )
}
