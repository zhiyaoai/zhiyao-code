/**
 * Git 面板。
 *
 * 功能（对应 docs/01-PRD.md §4.1 真实 Git 集成）：
 * - 状态：当前分支、领先/落后、变更文件列表
 * - 暂存/取消暂存、提交
 * - 分支切换与创建
 * - 查看文件 diff 与提交历史
 */

import { useCallback, useEffect, useState } from 'react'

import { Button, Select, Spin, Tag, TextArea, Toast, Typography } from '@/semi'
import { IconGitLinear } from '@/components/icons/LinearIcons'
import { useWorkspaceStore } from '@/stores/useWorkspaceStore'

import styles from './GitPanel.module.css'

import type { GitBranch, GitCommit, GitStatusResult } from '../../../shared/ipc.js'

export function GitPanel() {
  const projectRoot = useWorkspaceStore((s) => s.projectRoot)

  const [status, setStatus] = useState<GitStatusResult | null>(null)
  const [branches, setBranches] = useState<GitBranch[]>([])
  const [commits, setCommits] = useState<GitCommit[]>([])
  const [loading, setLoading] = useState(false)
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const [selectedDiff, setSelectedDiff] = useState<{ path: string; text: string } | null>(null)

  const refresh = useCallback(async () => {
    const api = window.desktopAPI?.git
    if (!api || !projectRoot) return

    setLoading(true)
    try {
      const result = await api.status({ root: projectRoot })
      if (!result.ok) {
        Toast.error(result.error)
        return
      }
      setStatus(result.data)

      if (result.data.isRepo) {
        const [branchResult, logResult] = await Promise.all([
          api.branches({ root: projectRoot }),
          api.log({ root: projectRoot, limit: 20 }),
        ])
        if (branchResult.ok) setBranches(branchResult.data)
        if (logResult.ok) setCommits(logResult.data)
      }
    } finally {
      setLoading(false)
    }
  }, [projectRoot])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const handleStage = async (paths: string[]) => {
    const api = window.desktopAPI?.git
    if (!api || !projectRoot) return
    setBusy(true)
    try {
      const result = await api.stage({ root: projectRoot, paths })
      if (!result.ok) {
        Toast.error(result.error)
        return
      }
      await refresh()
    } finally {
      setBusy(false)
    }
  }

  const handleUnstage = async (paths: string[]) => {
    const api = window.desktopAPI?.git
    if (!api || !projectRoot) return
    setBusy(true)
    try {
      const result = await api.unstage({ root: projectRoot, paths })
      if (!result.ok) {
        Toast.error(result.error)
        return
      }
      await refresh()
    } finally {
      setBusy(false)
    }
  }

  const handleCommit = async () => {
    const api = window.desktopAPI?.git
    if (!api || !projectRoot) return
    if (!message.trim()) {
      Toast.warning('请填写提交信息')
      return
    }
    setBusy(true)
    try {
      const result = await api.commit({ root: projectRoot, message: message.trim() })
      if (!result.ok) {
        Toast.error(result.error)
        return
      }
      Toast.success(`已提交 ${result.data.hash.slice(0, 7)}`)
      setMessage('')
      await refresh()
    } finally {
      setBusy(false)
    }
  }

  const handleCheckout = async (branch: string) => {
    const api = window.desktopAPI?.git
    if (!api || !projectRoot) return
    setBusy(true)
    try {
      const result = await api.checkout({ root: projectRoot, branch })
      if (!result.ok) {
        Toast.error(result.error)
        return
      }
      Toast.success(`已切换到 ${branch}`)
      await refresh()
      // 分支切换后文件内容变化，刷新文件树
      void useWorkspaceStore.getState().refreshTree()
    } finally {
      setBusy(false)
    }
  }

  const handleShowDiff = async (path: string, staged: boolean) => {
    const api = window.desktopAPI?.git
    if (!api || !projectRoot) return
    const result = await api.diff({ root: projectRoot, path, staged })
    if (!result.ok) {
      Toast.error(result.error)
      return
    }
    setSelectedDiff({ path, text: result.data || '（无差异）' })
  }

  if (!projectRoot) {
    return (
      <div className={styles.emptyState}>
        <p className={styles.emptyDesc}>打开一个文件夹后，这里显示分支、变更文件与提交历史。</p>
      </div>
    )
  }

  if (loading && !status) {
    return (
      <div className={styles.center}>
        <Spin />
      </div>
    )
  }

  if (status && !status.isRepo) {
    return (
      <div className={styles.emptyState}>
        <p className={styles.emptyDesc}>
          该目录下没有 .git。可在终端执行 git init，或直接打开一个已有的仓库目录。
        </p>
      </div>
    )
  }

  const staged = status?.files.filter((f) => f.index !== ' ' && f.index !== '?') ?? []
  const unstaged = status?.files.filter((f) => f.index === ' ' || f.index === '?') ?? []
  // 提到渲染外：内联构造 optionList 会触发 Semi 泛型推导的递归过深（TS2589）
  const branchOptions = branches
    .filter((b) => !b.remote)
    .map((b) => ({ label: b.name, value: b.name }))

  return (
    <div className={styles.container}>
      <div className={styles.header}>
        <div className={styles.branchRow}>
          <span className={styles.branchIcon}>
            <IconGitLinear size="small" />
          </span>
          {/* 分支切换用 Semi Select：原生 <select> 跟随系统主题，暗色下与整体割裂 */}
          {/* 显式写泛型参数：Semi 的 SelectProps 泛型推导在 optionList 内联时会让 TS 递归过深（TS2589） */}
          <Select<string>
            size="small"
            className={styles.branchSelect}
            value={status?.branch ?? ''}
            onChange={(value) => void handleCheckout(String(value))}
            optionList={branchOptions}
            disabled={busy}
            style={{ minWidth: 120 }}
          />
          {status && (status.ahead > 0 || status.behind > 0) && (
            <span className={styles.tracking}>
              {status.ahead > 0 && `↑${status.ahead}`}
              {status.behind > 0 && `↓${status.behind}`}
            </span>
          )}
          <Button size="small" theme="borderless" type="tertiary" onClick={() => void refresh()} loading={loading}>
            刷新
          </Button>
        </div>
      </div>

      <div className={styles.body}>
        {/* 提交区 */}
        <div className={styles.commitBox}>
          <TextArea
            value={message}
            onChange={setMessage}
            placeholder="提交信息（Ctrl+Enter 提交）"
            autosize={{ minRows: 2, maxRows: 5 }}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                e.preventDefault()
                void handleCommit()
              }
            }}
          />
          <Button
            theme="solid"
            type="primary"
            size="small"
            block
            onClick={() => void handleCommit()}
            loading={busy}
            disabled={staged.length === 0}
          >
            提交 {staged.length > 0 ? `(${staged.length})` : ''}
          </Button>
        </div>

        {/* 已暂存 */}
        {staged.length > 0 && (
          <div className={styles.section}>
            <div className={styles.sectionHeader}>
              <Typography.Text size="small" strong>
                已暂存
              </Typography.Text>
              <Button
                size="small"
                theme="borderless"
                type="tertiary"
                onClick={() => void handleUnstage(staged.map((f) => f.path))}
                disabled={busy}
              >
                全部取消
              </Button>
            </div>
            {staged.map((file) => (
              <div
                key={file.path}
                className={styles.fileRow}
                onClick={() => void handleShowDiff(file.path, true)}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void handleShowDiff(file.path, true)
                }}
              >
                <span className={styles.fileStatus} data-status={file.index}>
                  {file.index}
                </span>
                <span className={styles.filePath}>{file.path}</span>
                <Button
                  size="small"
                  theme="borderless"
                  onClick={(e) => {
                    e.stopPropagation()
                    void handleUnstage([file.path])
                  }}
                >
                  −
                </Button>
              </div>
            ))}
          </div>
        )}

        {/* 未暂存 */}
        {unstaged.length > 0 && (
          <div className={styles.section}>
            <div className={styles.sectionHeader}>
              <Typography.Text size="small" strong>
                更改
              </Typography.Text>
              <Button
                size="small"
                theme="borderless"
                onClick={() => void handleStage(unstaged.map((f) => f.path))}
                disabled={busy}
              >
                全部暂存
              </Button>
            </div>
            {unstaged.map((file) => (
              <div
                key={file.path}
                className={styles.fileRow}
                onClick={() => void handleShowDiff(file.path, false)}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void handleShowDiff(file.path, false)
                }}
              >
                <span className={styles.fileStatus} data-status={file.worktree}>
                  {file.index === '?' ? 'U' : file.worktree}
                </span>
                <span className={styles.filePath}>{file.path}</span>
                <Button
                  size="small"
                  theme="borderless"
                  onClick={(e) => {
                    e.stopPropagation()
                    void handleStage([file.path])
                  }}
                >
                  +
                </Button>
              </div>
            ))}
          </div>
        )}

        {status?.clean && (
          <div className={styles.cleanTip}>
            <Tag color="green" size="small">
              工作区干净
            </Tag>
          </div>
        )}

        {/* diff 查看 */}
        {selectedDiff && (
          <div className={styles.diffBox}>
            <div className={styles.diffHeader}>
              <Typography.Text size="small" strong>
                {selectedDiff.path}
              </Typography.Text>
              <Button size="small" theme="borderless" onClick={() => setSelectedDiff(null)}>
                关闭
              </Button>
            </div>
            <pre className={styles.diffText}>{selectedDiff.text}</pre>
          </div>
        )}

        {/* 提交历史 */}
        {commits.length > 0 && (
          <div className={styles.section}>
            <div className={styles.sectionHeader}>
              <Typography.Text size="small" strong>
                最近提交
              </Typography.Text>
            </div>
            {commits.map((commit) => (
              <div key={commit.hash} className={styles.commitRow}>
                <span className={styles.commitHash}>{commit.shortHash}</span>
                <span className={styles.commitMsg} title={commit.message}>
                  {commit.message}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
