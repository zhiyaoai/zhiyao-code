/**
 * CodeMirror 6 编辑器封装。
 *
 * 设计要点：
 * 1. 语言按文件扩展名动态加载，未识别的语言用纯文本
 * 2. 用 Compartment 支持运行时切换语言（不重建编辑器）
 * 3. 内容变化走 onChange 回调，由 store 统一管理
 * 4. 外部内容变化（如 AI 改文件）通过 dispatch 同步进编辑器
 *
 * 为什么不用 @uiw/react-codemirror：多一层依赖，且其内部状态
 * 与我们的 zustand store 容易打架。直接控制 EditorView 更可控。
 */

import { useEffect, useRef } from 'react'

import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { bracketMatching, foldGutter, indentOnInput, syntaxHighlighting, defaultHighlightStyle } from '@codemirror/language'
import { highlightSelectionMatches, search, searchKeymap } from '@codemirror/search'
import { Compartment, EditorState } from '@codemirror/state'
import { oneDarkHighlightStyle } from '@codemirror/theme-one-dark'
import {
  EditorView,
  drawSelection,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  rectangularSelection,
} from '@codemirror/view'

import { useEditorStore } from '@/stores/useEditorStore'
import { useThemeStore } from '@/stores/useThemeStore'

import { languageForPath } from './languageLoader'

export interface CodeEditorProps {
  /** 文件路径（用于判定语言） */
  path: string
  /** 内容 */
  value: string
  /** 内容变化回调 */
  onChange: (value: string) => void
  /** 只读 */
  readOnly?: boolean
  /** 光标位置回调（状态栏行列号） */
  onCursor?: (line: number, column: number) => void
}

/**
 * 编辑器主题：底色/文字色全部指回 CSS 变量（--bg-panel 等），
 * 这样明暗切换时只需要浏览器重解析变量，不用重建编辑器。
 *
 * 暗色档**只借用 oneDark 的语法高亮配色**（oneDarkHighlightStyle），
 * 不再整体套 oneDark 主题。原因（实测踩过）：
 * oneDark 是一个完整的 EditorView.theme，自带 `& { background: #282c34 }`
 * 和 gutter 色。CodeMirror 挂载样式模块时会 reverse 数组，靠后的优先级更高；
 * 原来写成 `[oneDark, surface]`，reverse 后 oneDark 反而排最后，
 * 于是 `surface` 里的 --bg-panel 被 #282c34 覆盖 ——
 * 表现就是「编辑器内容区一种黑、行号栏另一种黑、面板又是第三种灰」。
 *
 * 现在把「表面色」和「语法配色」彻底拆开：
 * - 表面色（背景/边框/光标/选区）永远来自项目令牌
 * - 语法色（关键字/字符串/注释）来自 oneDark 的 HighlightStyle
 * 两者不再互相覆盖，深色下编辑器、终端、面板三层底色完全一致。
 */
function buildThemeExtensions(dark: boolean) {
  const surface = EditorView.theme(
    {
      '&': { backgroundColor: 'var(--bg-panel)', color: 'var(--text-primary)' },
      /*
       * .cm-content 必须透明，不能设不透明底色。
       *
       * drawSelection() 把选区画在 .cm-selectionLayer 里，而这一层的
       * z-index 是 -1（CodeMirror 的 LayerView.setOrder 对 above:false 的层
       * 固定取 -1），即位于 .cm-content 的**下方**。一旦给 .cm-content
       * 铺上不透明的 --bg-panel，整个选区层就被完全盖住——
       * 表现就是「拖选了文字，但看不到任何选中颜色」。
       *
       * 背景只留在根元素 '&' 上，content 透明，选区层才能透出来。
       */
      '.cm-content': { backgroundColor: 'transparent' },
      '.cm-gutters': {
        backgroundColor: 'var(--bg-panel)',
        color: 'var(--text-disabled)',
        border: 'none',
      },
      /*
       * 当前行高亮用半透明叠加，不能是实色。
       *
       * .cm-line 是 .cm-content 的子元素，位于选区层（z-index: -1）之上。
       * 实色底会把当前行内的选区整段盖掉——表现就是「跨行拖选时，
       * 只有当前行那段没有颜色」，与「完全选不中」是两个不同故障，
       * 但根因同属一层：不透明背景压在了选区层上面。
       */
      '.cm-activeLine': { backgroundColor: 'var(--bg-hover)' },
      '.cm-activeLineGutter': { backgroundColor: 'var(--bg-hover)', color: 'var(--text-secondary)' },
      '.cm-selectionBackground': {
        backgroundColor: 'color-mix(in srgb, var(--semi-color-primary) 22%, transparent) !important',
      },
      '.cm-cursor': { borderLeftColor: 'var(--brand)' },
      '.cm-matchingBracket': {
        backgroundColor: 'color-mix(in srgb, var(--semi-color-primary) 28%, transparent)',
      },
    },
    { dark },
  )

  // 暗色：项目表面色 + oneDark 语法配色（不含其背景）
  return dark
    ? [surface, syntaxHighlighting(oneDarkHighlightStyle)]
    : [surface, syntaxHighlighting(defaultHighlightStyle, { fallback: true })]
}

/**
 * 编辑器外观偏好扩展（字号 / Tab 宽度）。
 *
 * 与主题扩展分开：主题只在明暗切换时重配，偏好只在用户改设置时重配，
 * 两者的触发条件完全不同，合并会让任一变化都引起整块重配。
 */
function buildPreferenceExtensions(fontSize: number, tabSize: number) {
  return EditorView.theme({
    '.cm-content': {
      fontSize: `${fontSize}px`,
      fontFamily: 'var(--font-mono)',
    },
    '.cm-gutters': {
      fontSize: `${fontSize - 1}px`,
      fontFamily: 'var(--font-mono)',
    },
    // 用 tab-size 让 Tab 字符按设定宽度渲染，比把 Tab 转空格更轻
    '.cm-line': { tabSize: String(tabSize) },
  })
}

export function CodeEditor({ path, value, onChange, readOnly = false, onCursor }: CodeEditorProps) {
  const containerRef = useRef<HTMLDivElement>(null)
  const viewRef = useRef<EditorView | null>(null)
  const languageCompartment = useRef(new Compartment())
  const readOnlyCompartment = useRef(new Compartment())
  const themeCompartment = useRef(new Compartment())
  /** 字号 / Tab 宽度 / 换行：设置页可改，运行时重配 */
  const preferenceCompartment = useRef(new Compartment())
  const wrapCompartment = useRef(new Compartment())
  /** 记录最近一次由编辑器自身发出的内容，避免回环更新 */
  const lastEmitted = useRef<string>(value)
  /** onChange 用 ref 持有，避免频繁重建编辑器 */
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange
  const onCursorRef = useRef(onCursor)
  onCursorRef.current = onCursor

  const theme = useThemeStore((s) => s.theme)
  const fontSize = useEditorStore((s) => s.fontSize)
  const tabSize = useEditorStore((s) => s.tabSize)
  const wordWrap = useEditorStore((s) => s.wordWrap)

  // 初始化编辑器（只做一次）
  useEffect(() => {
    if (!containerRef.current) return

    const state = EditorState.create({
      doc: value,
      extensions: [
        lineNumbers(),
        highlightActiveLineGutter(),
        highlightActiveLine(),
        foldGutter(),
        drawSelection(),
        history(),
        indentOnInput(),
        bracketMatching(),
        highlightSelectionMatches(),
        /*
         * 多光标支持。
         *
         * `allowMultipleSelections` 默认是 false——不开的话，
         * defaultKeymap 里的 Mod-Alt-↑/↓（加光标）和 searchKeymap 里的
         * Mod-d（选中下一个相同项）都会静默失效，表现就是「按了没反应」。
         * drawSelection 负责把次要选区画出来（原生 DOM 选区只能画一个）。
         *
         * rectangularSelection：Alt+拖拽列选，是批量改对齐文本的高频操作。
         */
        EditorState.allowMultipleSelections.of(true),
        rectangularSelection(),
        /*
         * 查找替换面板。
         *
         * 只加 searchKeymap 是不够的：Ctrl+F 触发 openSearchPanel，
         * 但面板本身由 search() 扩展渲染。缺了它，按键被消费却什么也不出现。
         * search() 同时提供替换 UI（Ctrl+F 面板内的替换行）。
         */
        search({ top: true }),
        themeCompartment.current.of(buildThemeExtensions(useThemeStore.getState().theme === 'dark')),
        preferenceCompartment.current.of(
          buildPreferenceExtensions(
            useEditorStore.getState().fontSize,
            useEditorStore.getState().tabSize,
          ),
        ),
        wrapCompartment.current.of(
          useEditorStore.getState().wordWrap ? EditorView.lineWrapping : [],
        ),
        keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap, indentWithTab]),
        languageCompartment.current.of([]),
        readOnlyCompartment.current.of(EditorView.editable.of(!readOnly)),
        EditorView.updateListener.of((update) => {
          if (update.selectionSet) {
            const head = update.state.selection.main.head
            const line = update.state.doc.lineAt(head)
            onCursorRef.current?.(line.number, head - line.from + 1)
          }
          if (!update.docChanged) return
          const next = update.state.doc.toString()
          lastEmitted.current = next
          onChangeRef.current(next)
        }),
      ],
    })

    const view = new EditorView({ state, parent: containerRef.current })
    viewRef.current = view

    return () => {
      view.destroy()
      viewRef.current = null
    }
    // 只在挂载时初始化；后续变化通过下面的 effect 同步
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 切换文件或语言：重建语言扩展
  useEffect(() => {
    const view = viewRef.current
    if (!view) return

    let cancelled = false
    void languageForPath(path).then((ext) => {
      if (cancelled || !viewRef.current) return
      view.dispatch({
        effects: languageCompartment.current.reconfigure(ext),
      })
    })

    return () => {
      cancelled = true
    }
  }, [path])

  // 外部内容变化（AI 修改 / 切换文件）：同步进编辑器
  useEffect(() => {
    const view = viewRef.current
    if (!view) return

    // 与编辑器当前内容一致时不处理，避免光标跳动
    if (value === lastEmitted.current) return

    const current = view.state.doc.toString()
    if (current === value) {
      lastEmitted.current = value
      return
    }

    lastEmitted.current = value
    view.dispatch({
      changes: { from: 0, to: current.length, insert: value },
    })
  }, [value])

  // 只读切换
  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    view.dispatch({
      effects: readOnlyCompartment.current.reconfigure(EditorView.editable.of(!readOnly)),
    })
  }, [readOnly])

  // 明暗切换：重配主题扩展（不重建编辑器，光标与历史保留）
  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    view.dispatch({
      effects: themeCompartment.current.reconfigure(buildThemeExtensions(theme === 'dark')),
    })
  }, [theme])

  // 字号 / Tab 宽度变化：重配外观扩展
  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    view.dispatch({
      effects: preferenceCompartment.current.reconfigure(
        buildPreferenceExtensions(fontSize, tabSize),
      ),
    })
  }, [fontSize, tabSize])

  // 自动换行开关
  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    view.dispatch({
      effects: wrapCompartment.current.reconfigure(wordWrap ? EditorView.lineWrapping : []),
    })
  }, [wordWrap])

  return <div ref={containerRef} style={{ height: '100%', overflow: 'hidden' }} />
}
