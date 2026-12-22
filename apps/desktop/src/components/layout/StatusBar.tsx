/**
 * 状态栏：运行状态 + Git 分支/更改 + 项目路径 | 行列号 + 语言模式 + 终端开关 + 工作区。
 *
 * Git 数据走 git.status（真实读取，不造假）：项目切换与窗口聚焦时刷新，
 * 覆盖「AI 或外部工具改了文件」后回到窗口的场景。
 */

import { useEffect } from 'react'

import { shortcutLabel } from '@/hooks/useGlobalShortcuts'
import { IconFolderOpenStroked, IconLoading, IconTerminal, IconTick } from '@/semi'
import { IconGitLinear } from '@/components/icons/LinearIcons'
import { languageLabelForPath } from '@/components/editor/languageLoader'
import { useAuthStore } from '@/stores/useAuthStore'
import { useChatStore } from '@/stores/useChatStore'
import { useGitStore } from '@/stores/useGitStore'
import { useLayoutStore } from '@/stores/useLayoutStore'
import { useWorkspaceStore } from '@/stores/useWorkspaceStore'

import styles from './StatusBar.module.css'

/**
 * 从文件内容推断缩进宽度（单位：空格）。
 *
 * 为什么推断而不是写死 2：VS Code / Trae 的状态栏都按文件实际缩进显示，
 * 写死会在 4 空格的项目里给出错误信息。这里取前 200 行里最小的正缩进，
 * 找不到（如纯 Markdown / 单行文件）时回落到 CodeMirror 的默认值 2。
 */
function detectIndent(content: string): number {
  let min = Number.POSITIVE_INFINITY
  const lines = content.split('\n', 200)
  for (const line of lines) {
    const match = /^( +)\S/.exec(line)
    if (!match) continue
    const width = match[1]!.length
    if (width > 0 && width < min) min = width
    if (min === 1) break
  }
  return Number.isFinite(min) ? min : 2
}

/** 换行符：按内容里是否出现 CR 判定（fs 层原样读写，不做归一化） */
function detectEol(content: string): 'CRLF' | 'LF' {
  return content.includes('\r\n') ? 'CRLF' : 'LF'
}

export function StatusBar() {
  const projectRoot = useWorkspaceStore((s) => s.projectRoot)
  const running = useChatStore((s) => s.running)
  const tenant = useAuthStore((s) => s.tenant)
  const terminalVisible = useLayoutStore((s) => s.terminalVisible)
  const toggleTerminal = useLayoutStore((s) => s.toggleTerminal)
  const cursor = useWorkspaceStore((s) => s.cursor)
  const active = useWorkspaceStore((s) => s.openFiles.find((f) => f.path === s.activeFile))

  const git = useGitStore((s) => s.status)
  const refreshGit = useGitStore((s) => s.refresh)

  // 项目切换刷新 + 窗口聚焦刷新（外部改文件后回到窗口即可看到最新状态）
  useEffect(() => {
    void refreshGit(projectRoot)
    const onFocus = () => void refreshGit(projectRoot)
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [refreshGit, projectRoot])

  return (
    <footer className={styles.bar}>
      <div className={styles.left}>
        <span className={`${styles.item} ${running ? styles.itemBusy : styles.itemReady}`}>
          {running ? <IconLoading size="small" /> : <IconTick size="small" />}
          {running ? 'AI 执行中' : '就绪'}
        </span>
        {git?.isRepo && git.branch && (
          <span
            className={styles.item}
            title={git.upstream ? `分支 ${git.branch}（${git.upstream}）` : `分支 ${git.branch}`}
          >
            <IconGitLinear size="small" />
            {git.branch}
            {git.ahead > 0 && `↑${git.ahead}`}
            {git.behind > 0 && `↓${git.behind}`}
            {!git.clean && (
              <span className={styles.gitDirty} title={`${git.files.length} 个文件有未提交更改`}>
                ●{git.files.length}
              </span>
            )}
          </span>
        )}
        {projectRoot && (
          <span className={styles.item} title={projectRoot}>
            <IconFolderOpenStroked size="small" />
            {projectRoot}
          </span>
        )}
      </div>
      <div className={styles.right}>
        {active && (
          <>
            <span className={styles.item} title="光标位置">
              行 {cursor.line}，列 {cursor.column}
            </span>
            {/* IDE 状态栏惯例：缩进 / 编码 / 换行 / 语言，四项固定顺序 */}
            <span className={styles.item} title="缩进宽度（按文件内容推断）">
              空格：{detectIndent(active.content)}
            </span>
            <span className={styles.item} title="文件编码">
              UTF-8
            </span>
            <span className={styles.item} title="换行符">
              {detectEol(active.content)}
            </span>
            <span className={styles.item} title="语言模式">
              {languageLabelForPath(active.path)}
            </span>
            {active.dirty && (
              <span
                className={`${styles.item} ${styles.dirty}`}
                title={`当前文件未保存（${shortcutLabel('saveFile')}）`}
              >
                未保存
              </span>
            )}
          </>
        )}
        <button
          type="button"
          className={`${styles.item} ${styles.action} ${terminalVisible ? styles.actionActive : ''}`}
          onClick={toggleTerminal}
          disabled={!projectRoot}
          title={projectRoot ? '切换终端面板' : '请先打开项目文件夹'}
        >
          <IconTerminal size="small" />
          终端
        </button>
        {/* 租户名保留（多租户下是有效信息）；「平台模型 / BYOK」与头像面板的
            「个人权益」重复，去掉以免状态栏拥挤 */}
        {tenant && (
          <span className={styles.item} title="当前工作区">
            {tenant.name}
          </span>
        )}
      </div>
    </footer>
  )
}
