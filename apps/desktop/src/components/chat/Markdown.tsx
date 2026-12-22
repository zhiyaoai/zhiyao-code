import { memo } from 'react'

import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'

import { useTabsStore } from '@/stores/useTabsStore'

import styles from './Markdown.module.css'

/**
 * 链接点击：交给内置浏览器标签打开，而不是让主窗口自己导航。
 *
 * 不拦截时 `<a href>` 走的是 Chromium 的默认导航，整个 IDE 渲染进程
 * 会被目标网页替换——标题栏 / 侧栏 / 对话栏全部消失，看起来就是
 * 「网页撑满遮盖了全屏」。主进程的 setWindowOpenHandler 只拦新窗口
 * （target=_blank / window.open），管不到这种同窗口导航。
 *
 * 非 http/https（mailto、file 等）同样阻断默认行为：桌面端没有对应的
 * 内置处理，放行只会把应用导航走。锚点（#xxx）保持浏览器原样处理。
 *
 * 定义在模块级而不是组件内：Markdown 被 memo 包裹，components 每次
 * 重建会让 react-markdown 判定属性变化，抵消掉 memo 的收益。
 */
const components: Components = {
  // node 是 react-markdown 注入的 AST 节点，不能透传到 DOM，否则 React 会告警
  a({ node: _node, href, children, ...rest }) {
    return (
      <a
        {...rest}
        href={href}
        onClick={(e) => {
          if (!href || href.startsWith('#')) return
          e.preventDefault()
          if (/^https?:\/\//i.test(href)) {
            useTabsStore.getState().openBrowserTab(href, href)
          }
        }}
      >
        {children}
      </a>
    )
  },
}

/**
 * 助手消息的 Markdown 渲染。
 *
 * 为什么不用 Semi 的 MarkdownRender：
 * 它底层是 `@mdx-js/mdx`，会在渲染层编译并执行 JSX —— 既会被 Electron 的 CSP
 * （没有 unsafe-eval）拦下，也不适合直接渲染模型输出。
 * react-markdown 不做 eval、默认不解析内联 HTML，适合这种不可信内容。
 *
 * 为什么 memo：流式输出时每个 delta 都会触发父组件重渲染。没有 memo 的话，
 * 同一屏内所有 Markdown 组件都要重新走一遍完整解析（remark 解析 + AST 构建
 * + React 元素生成）。memo 让内容未变的消息完全跳过——
 * 这是长会话流式不卡的关键一环。
 */
export const Markdown = memo(function Markdown({ content }: { content: string }) {
  return (
    <div className={styles.markdown}>
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
        {content}
      </ReactMarkdown>
    </div>
  )
})
