/**
 * Markdown 文件视图：编辑（源码）/ 预览（渲染）双模式。
 *
 * 模式状态由父组件（EditorArea）持有：
 * 参考图里「编辑 | Markdown」分段按钮与面包屑在**同一行**，
 * 所以按钮必须渲染在 EditorArea 的面包屑行里，而不是组件内部另起一行。
 * 本组件只负责按 mode 渲染内容。
 *
 * 编辑模式复用 CodeEditor：它带语法高亮、撤销栈、多光标、查找替换，
 * 与其它文件共用同一套主题。自己写一个 <pre> 等于把这些能力全丢掉。
 *
 * 预览复用 chat 的 Markdown 渲染器：react-markdown 不做 eval、
 * 不解析内联 HTML，适合渲染不可信内容；观感也与对话里一致。
 */

import { Markdown } from '@/components/chat/Markdown'

import { CodeEditor } from './CodeEditor'
import styles from './MarkdownPreview.module.css'

/** 视图模式 */
export type MarkdownMode = 'edit' | 'preview'

export interface MarkdownPreviewProps {
  /** 文件路径（判定语言 + CodeEditor 的 key） */
  path: string
  /** 文件名（预览区标题用） */
  title: string
  /** 文件内容 */
  value: string
  /** 内容变化回调 */
  onChange: (value: string) => void
  /** 光标位置回调（状态栏行列号） */
  onCursor?: (line: number, column: number) => void
  /** 当前模式 */
  mode: MarkdownMode
}

export function MarkdownPreview({
  path,
  title,
  value,
  onChange,
  onCursor,
  mode,
}: MarkdownPreviewProps) {
  if (mode === 'edit') {
    /*
     * 源码模式用 CodeEditor：与其它文件同一套编辑能力。
     * 切到预览再切回来会重建编辑器（卸载 / 挂载），撤销栈随之丢失——
     * 这是可接受的：用户改内容时会一直停留在编辑模式，
     * 切预览是「看效果」，回来继续改不需要跨模式撤销。
     */
    return (
      <div className={styles.editorHost}>
        <CodeEditor
          key={path}
          path={path}
          value={value}
          onChange={onChange}
          {...(onCursor ? { onCursor } : {})}
        />
      </div>
    )
  }

  return (
    <div className={styles.scroll}>
      <article className={styles.doc}>
        <h1 className={styles.docTitle}>{title}</h1>
        <Markdown content={value} />
      </article>
    </div>
  )
}
