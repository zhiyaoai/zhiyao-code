/**
 * 编辑器区域：统一标签容器。
 *
 * 三种标签共用一个标签栏：
 * - file    → CodeMirror 编辑器
 * - settings → 设置页（原先是整块替换编辑器区域，现在是一个标签）
 * - browser  → 内置浏览器（Electron webview）
 *
 * 文件标签的内容仍由 useWorkspaceStore.openFiles 持有，
 * 本组件只负责「按当前活动标签渲染对应内容」。
 */

import { useState } from 'react'

import { IconFileLinear } from '@/components/icons/LinearIcons'
import { shortcutLabel } from '@/hooks/useGlobalShortcuts'
import { IconChevronRightStroked, IconCrossStroked, IconSettingStroked } from '@/semi'
import { useTabsStore, type Tab } from '@/stores/useTabsStore'
import { useWorkspaceStore } from '@/stores/useWorkspaceStore'

import { BrowserTab } from '../browser/BrowserTab'
import { CodeEditor } from './CodeEditor'
import { ImageViewer } from './ImageViewer'
import { MarkdownPreview, type MarkdownMode } from './MarkdownPreview'
import { SettingsPage } from '../settings/SettingsPage'
import styles from './EditorArea.module.css'

/** Markdown 扩展名：走「编辑 / 预览」双模式视图，而不是纯文本编辑器 */
const MARKDOWN_EXT_RE = /\.(md|markdown|mdx)$/i

/**
 * 路径面包屑：按分隔符切段，段间用 chevron 连接。
 * 路径过长时只保留末尾几段，避免撑爆标签栏下方的窄条。
 */
function Breadcrumb({ path }: { path: string }) {
  const parts = path.split(/[\\/]/).filter(Boolean)
  const visible = parts.length > 4 ? parts.slice(-4) : parts
  const truncated = parts.length > 4

  return (
    <div className={styles.crumbList} title={path}>
      {truncated && (
        <>
          <span className={styles.crumbEllipsis}>…</span>
          <IconChevronRightStroked size="small" className={styles.crumbSep} />
        </>
      )}
      {visible.map((part, index) => {
        const isLast = index === visible.length - 1
        return (
          <span key={`${part}-${index}`} className={styles.crumbItem}>
            <span className={isLast ? styles.crumbCurrent : undefined}>{part}</span>
            {!isLast && <IconChevronRightStroked size="small" className={styles.crumbSep} />}
          </span>
        )
      })}
    </div>
  )
}

export interface EditorAreaProps {
  /** 空状态「与 AI 对话」：展开并聚焦对话输入框 */
  onFocusChat: () => void
  /** 空状态「快速打开文件」：打开命令面板 */
  onOpenQuickOpen: () => void
}

/** 标签图标：按类型区分，让用户一眼看出这页是什么 */
function TabIcon({ tab }: { tab: Tab }) {
  if (tab.kind === 'settings') {
    return <IconSettingStroked size="small" className={styles.tabIcon} />
  }
  if (tab.kind === 'browser') {
    return <span className={styles.tabIcon}>◎</span>
  }
  return <IconFileLinear size="small" className={styles.tabIcon} />
}

export function EditorArea({ onFocusChat, onOpenQuickOpen }: EditorAreaProps) {
  const { tabs, activeId, activate, close } = useTabsStore()
  const { openFiles, updateFileContent, setCursor, closeFile } = useWorkspaceStore()
  /**
   * Markdown 视图模式。
   *
   * 放在 EditorArea 而不是 MarkdownPreview 内部：模式按钮要渲染在
   * 面包屑行（与参考图一致），而面包屑属于 EditorArea。状态提升到
   * 这里，按钮与内容才能共享同一个 mode。
   *
   * 默认预览：.md 的主要用途是阅读（README / 文档），打开就渲染
   * 比看到一堆 # 和 | 更符合预期。
   */
  const [mdMode, setMdMode] = useState<MarkdownMode>('preview')

  const activeTab = tabs.find((t) => t.id === activeId) ?? null
  const activeFile = activeTab?.kind === 'file' && activeTab.filePath
    ? openFiles.find((f) => f.path === activeTab.filePath)
    : undefined
  const isMarkdown = Boolean(activeFile && MARKDOWN_EXT_RE.test(activeFile.path))

  /** 关闭标签：file 类型同时清理文件内容，避免 openFiles 泄漏 */
  const handleClose = (tab: Tab) => {
    if (tab.kind === 'file' && tab.filePath) closeFile(tab.filePath)
    close(tab.id)
  }

  return (
    <div className={styles.container}>
      {tabs.length > 0 && (
        <div className={styles.tabs}>
          {tabs.map((tab) => (
            <div
              key={tab.id}
              className={`${styles.tab} ${tab.id === activeId ? styles.tabActive : ''}`}
              onClick={() => activate(tab.id)}
              role="tab"
              aria-selected={tab.id === activeId}
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === 'Enter') activate(tab.id)
              }}
            >
              <span className={styles.tabName}>
                <TabIcon tab={tab} />
                {tab.title}
                {tab.kind === 'file' &&
                  openFiles.find((f) => f.path === tab.filePath)?.dirty && (
                    <span className={styles.dirty} aria-label="未保存" />
                  )}
              </span>
              <button
                type="button"
                className={styles.tabClose}
                onClick={(e) => {
                  e.stopPropagation()
                  handleClose(tab)
                }}
                aria-label={`关闭 ${tab.title}`}
              >
                <IconCrossStroked size="small" />
              </button>
            </div>
          ))}
        </div>
      )}

      <div className={styles.body}>
        {!activeTab && (
          /*
           * 空状态（参考图 1）：只留两行「动作 + 快捷键」，居中、无图标无标题。
           * 参考图的空态是极简的——大量留白 + 两组左标签右快捷键，
           * 不放插画、不放说明段落。信息越少，越像专业工具。
           */
          <div className={styles.emptyState}>
            <div className={styles.emptyActions}>
              <button type="button" className={styles.emptyAction} onClick={onFocusChat}>
                <span>与 AI 对话</span>
                <kbd className={styles.kbd}>{shortcutLabel('focusChat')}</kbd>
              </button>
              <button type="button" className={styles.emptyAction} onClick={onOpenQuickOpen}>
                <span>快速打开文件</span>
                <kbd className={styles.kbd}>{shortcutLabel('quickOpen')}</kbd>
              </button>
            </div>
          </div>
        )}

        {activeTab?.kind === 'settings' && <SettingsPage />}

        {activeTab?.kind === 'browser' && (
          <BrowserTab tabId={activeTab.id} initialUrl={activeTab.url ?? ''} />
        )}

        {activeTab?.kind === 'file' && activeFile && (
          <div className={styles.editorWrap}>
            <div className={styles.breadcrumb}>
              <Breadcrumb path={activeFile.path} />
              {activeFile.dirty && <span className={styles.unsaved}>未保存</span>}
              {/*
               * Markdown 的「编辑 | Markdown」分段按钮放在面包屑行右侧，
               * 与参考图一致：同一个顶栏里，左边路径、右边视图切换，
               * 不额外占一行高度。
               */}
              {isMarkdown && (
                <div className={styles.modeGroup} role="group" aria-label="视图模式">
                  <button
                    type="button"
                    className={`${styles.modeBtn} ${mdMode === 'edit' ? styles.modeBtnActive : ''}`}
                    aria-pressed={mdMode === 'edit'}
                    onClick={() => setMdMode('edit')}
                  >
                    编辑
                  </button>
                  <button
                    type="button"
                    className={`${styles.modeBtn} ${mdMode === 'preview' ? styles.modeBtnActive : ''}`}
                    aria-pressed={mdMode === 'preview'}
                    onClick={() => setMdMode('preview')}
                  >
                    Markdown
                  </button>
                </div>
              )}
            </div>
            <div className={styles.editorHost}>
              {/*
               * 三种文件视图按类型分流：
               * - 图片：只读预览（不能编辑，Ctrl+S 已在 store 里拦掉）
               * - Markdown：编辑 / 预览双模式
               * - 其余：CodeMirror 编辑器
               *
               * key 必须是文件路径：切换标签时强制重建，否则 CodeMirror
               * 会复用实例，history() 的撤销栈跨文件保留（按 Ctrl+Z
               * 会撤销成上一个文件的内容）。
               */}
              {activeFile.imageUrl ? (
                <ImageViewer
                  key={activeFile.path}
                  src={activeFile.imageUrl}
                  name={activeFile.name}
                />
              ) : isMarkdown ? (
                <MarkdownPreview
                  key={activeFile.path}
                  path={activeFile.path}
                  title={activeFile.name}
                  value={activeFile.content}
                  onChange={(next) => updateFileContent(activeFile.path, next)}
                  onCursor={(line, column) => setCursor({ line, column })}
                  mode={mdMode}
                />
              ) : (
                <CodeEditor
                  key={activeFile.path}
                  path={activeFile.path}
                  value={activeFile.content}
                  onChange={(next) => updateFileContent(activeFile.path, next)}
                  onCursor={(line, column) => setCursor({ line, column })}
                />
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
