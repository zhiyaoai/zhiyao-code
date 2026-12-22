/**
 * Diff 审阅面板。
 *
 * 流程：
 * 1. AI 完成任务后自动进入审阅态，展示每个文件的差异块
 * 2. 用户逐块勾选接受/拒绝，或一键全接受 / 全部回滚
 * 3. 确认后写回磁盘
 *
 * 关键约束：回滚必须精确恢复「任务开始前」的内容，
 * 因此使用 checkpoint 里保存的旧内容，而不是当前磁盘内容。
 */

import { useMemo, useState } from 'react'

import { Button, Checkbox, Empty, Tag, Toast, Typography } from '@/semi'
import { applySelectedHunks, computeDiff } from '@/lib/diff'
import { useCheckpointStore, type Checkpoint } from '@/stores/useCheckpointStore'
import { useWorkspaceStore } from '@/stores/useWorkspaceStore'

import styles from './DiffReviewPanel.module.css'

export function DiffReviewPanel() {
  const checkpoints = useCheckpointStore((s) => s.checkpoints)
  const reviewingId = useCheckpointStore((s) => s.reviewingId)
  const endReview = useCheckpointStore((s) => s.endReview)
  const discard = useCheckpointStore((s) => s.discard)

  const checkpoint = checkpoints.find((c) => c.id === reviewingId)

  if (!checkpoint) return null

  return (
    <div className={styles.container}>
      <DiffReviewContent
        key={checkpoint.id}
        checkpoint={checkpoint}
        onClose={endReview}
        onDone={() => {
          discard(checkpoint.id)
          endReview()
        }}
      />
    </div>
  )
}

interface ContentProps {
  checkpoint: Checkpoint
  onClose: () => void
  onDone: () => void
}

function DiffReviewContent({ checkpoint, onClose, onDone }: ContentProps) {
  const openFiles = useWorkspaceStore((s) => s.openFiles)
  const refreshTree = useWorkspaceStore((s) => s.refreshTree)
  const projectRoot = useWorkspaceStore((s) => s.projectRoot)

  const [busy, setBusy] = useState(false)

  // 每个文件的当前内容（从已打开文件或磁盘读取）
  const [currentContents, setCurrentContents] = useState<Record<string, string>>({})
  const [loaded, setLoaded] = useState(false)

  // 每个文件的已接受块集合
  const [accepted, setAccepted] = useState<Record<string, Set<string>>>({})

  // 加载当前磁盘内容
  useMemo(() => {
    if (loaded || !projectRoot) return
    const api = window.desktopAPI?.fs
    if (!api) return

    void (async () => {
      const contents: Record<string, string> = {}
      const initialAccepted: Record<string, Set<string>> = {}

      for (const file of checkpoint.files) {
        // 优先用已打开文件的内存内容（可能未保存）
        const opened = openFiles.find((f) => f.path === file.path)
        if (opened) {
          contents[file.path] = opened.content
        } else {
          const result = await api.readFile({ root: projectRoot, path: file.path })
          contents[file.path] = result.ok ? result.data.content : ''
        }

        // 默认全部接受
        const diff = computeDiff(file.content ?? '', contents[file.path] ?? '')
        initialAccepted[file.path] = new Set(diff.hunks.map((h) => h.id))
      }

      setCurrentContents(contents)
      setAccepted(initialAccepted)
      setLoaded(true)
    })()
  }, [loaded, projectRoot, checkpoint, openFiles])

  const diffs = useMemo(() => {
    const result: Array<{
      path: string
      oldContent: string
      newContent: string
      diff: ReturnType<typeof computeDiff>
    }> = []

    for (const file of checkpoint.files) {
      const oldContent = file.content ?? ''
      const newContent = currentContents[file.path] ?? ''
      result.push({
        path: file.path,
        oldContent,
        newContent,
        diff: computeDiff(oldContent, newContent),
      })
    }
    return result
  }, [checkpoint, currentContents])

  const totalAdditions = diffs.reduce((sum, d) => sum + d.diff.additions, 0)
  const totalDeletions = diffs.reduce((sum, d) => sum + d.diff.deletions, 0)

  const toggleHunk = (path: string, hunkId: string) => {
    setAccepted((prev) => {
      const next = { ...prev }
      const set = new Set(prev[path] ?? [])
      if (set.has(hunkId)) set.delete(hunkId)
      else set.add(hunkId)
      next[path] = set
      return next
    })
  }

  const toggleFile = (path: string, allHunkIds: string[], accept: boolean) => {
    setAccepted((prev) => ({
      ...prev,
      [path]: accept ? new Set(allHunkIds) : new Set(),
    }))
  }

  /** 应用所有已接受的块并写盘 */
  const handleApply = async () => {
    const api = window.desktopAPI?.fs
    if (!api || !projectRoot) return

    setBusy(true)
    try {
      let written = 0
      for (const item of diffs) {
        if (item.diff.identical) continue

        const acceptedIds = accepted[item.path] ?? new Set()
        // 全部接受 → 直接写新内容；部分接受 → 按块合成
        const finalContent =
          acceptedIds.size === item.diff.hunks.length
            ? item.newContent
            : applySelectedHunks(item.oldContent, item.newContent, acceptedIds)

        const result = await api.writeFile({
          root: projectRoot,
          path: item.path,
          content: finalContent,
        })
        if (!result.ok) {
          Toast.error(`写入失败 ${item.path}: ${result.error}`)
          return
        }
        written++
      }

      Toast.success(`已应用 ${written} 个文件的修改`)
      await refreshTree()
      onDone()
    } finally {
      setBusy(false)
    }
  }

  /** 全部回滚：恢复 checkpoint 里的旧内容 */
  const handleRollback = async () => {
    const api = window.desktopAPI?.fs
    if (!api || !projectRoot) return

    setBusy(true)
    try {
      for (const file of checkpoint.files) {
        if (file.content === null) {
          // 原本不存在 → 删除
          await api.delete({ root: projectRoot, path: file.path })
        } else {
          await api.writeFile({ root: projectRoot, path: file.path, content: file.content })
        }
      }
      Toast.success('已回滚到修改前')
      await refreshTree()
      onDone()
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <div className={styles.header}>
        <div className={styles.headerLeft}>
          <Typography.Text strong size="small">
            {checkpoint.label}
          </Typography.Text>
          <Tag color="green" size="small">
            +{totalAdditions}
          </Tag>
          <Tag color="red" size="small">
            -{totalDeletions}
          </Tag>
        </div>
        <div className={styles.headerActions}>
          <Button size="small" theme="borderless" onClick={onClose} disabled={busy}>
            稍后
          </Button>
          <Button size="small" type="danger" theme="light" onClick={() => void handleRollback()} loading={busy}>
            全部回滚
          </Button>
          <Button size="small" theme="solid" type="primary" onClick={() => void handleApply()} loading={busy}>
            应用修改
          </Button>
        </div>
      </div>

      <div className={styles.body}>
        {!loaded && (
          <div className={styles.center}>
            <Typography.Text type="tertiary" size="small">
              加载中…
            </Typography.Text>
          </div>
        )}

        {loaded && diffs.length === 0 && (
          <div className={styles.center}>
            <Empty title="没有文件变更" />
          </div>
        )}

        {loaded &&
          diffs.map((item) => {
            const acceptedIds = accepted[item.path] ?? new Set<string>()
            const allIds = item.diff.hunks.map((h) => h.id)
            const allAccepted = allIds.length > 0 && acceptedIds.size === allIds.length

            return (
              <div key={item.path} className={styles.fileBlock}>
                <div className={styles.fileHeader}>
                  <label className={styles.fileLabel}>
                    <Checkbox
                      checked={allAccepted}
                      onChange={(e) => toggleFile(item.path, allIds, Boolean(e.target.checked))}
                    />
                    <span className={styles.filePath}>{item.path}</span>
                  </label>
                  <span className={styles.fileStat}>
                    {item.diff.identical ? (
                      <Tag color="grey" size="small">无变化</Tag>
                    ) : (
                      <>
                        <span className={styles.add}>+{item.diff.additions}</span>
                        <span className={styles.del}>-{item.diff.deletions}</span>
                      </>
                    )}
                  </span>
                </div>

                {item.diff.hunks.map((hunk) => {
                  const isAccepted = acceptedIds.has(hunk.id)
                  return (
                    <div
                      key={hunk.id}
                      className={`${styles.hunk} ${isAccepted ? '' : styles.hunkRejected}`}
                    >
                      <div className={styles.hunkHeader}>
                        <label className={styles.hunkLabel}>
                          <Checkbox
                            checked={isAccepted}
                            onChange={() => toggleHunk(item.path, hunk.id)}
                          />
                          <span>
                            第 {hunk.oldStart + 1} 行 ·{' '}
                            {hunk.type === 'add'
                              ? `新增 ${hunk.newLines} 行`
                              : hunk.type === 'delete'
                                ? `删除 ${hunk.oldLines} 行`
                                : `修改 ${hunk.oldLines} → ${hunk.newLines} 行`}
                          </span>
                        </label>
                      </div>

                      <div className={styles.hunkBody}>
                        {hunk.oldContent.map((line, i) => (
                          <div key={`o-${i}`} className={styles.lineDel}>
                            <span className={styles.lineNo}>{hunk.oldStart + i + 1}</span>
                            <span className={styles.lineSign}>-</span>
                            <span className={styles.lineText}>{line || ' '}</span>
                          </div>
                        ))}
                        {hunk.newContent.map((line, i) => (
                          <div key={`n-${i}`} className={styles.lineAdd}>
                            <span className={styles.lineNo}>{hunk.newStart + i + 1}</span>
                            <span className={styles.lineSign}>+</span>
                            <span className={styles.lineText}>{line || ' '}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )
                })}
              </div>
            )
          })}
      </div>
    </>
  )
}
