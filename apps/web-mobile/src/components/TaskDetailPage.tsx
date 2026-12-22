/**
 * 任务详情与审批页（移动端核心）。
 *
 * 对应 docs/01-PRD.md §4.4：
 * - 查看任务状态、耗时、模型、测试结果
 * - 查看 diff 变更（逐块查看，不做逐块编辑）
 * - 批准 / 驳回 / 要求修改，反馈同步回桌面端
 */

import { useCallback, useEffect, useState } from 'react'

import { Button, Input, Spin, Tag, Toast, Typography } from '@/semi'
import {
  ApiError,
  decideTask,
  fetchTask,
  type DiffHunk,
  type TaskDetail,
} from '@/lib/apiClient'
import { useAuthStore } from '@/stores/useAuthStore'

import styles from './TaskDetailPage.module.css'

const STATUS_MAP: Record<string, { label: string; color: 'green' | 'orange' | 'red' | 'grey' | 'indigo' }> = {
  running: { label: '执行中', color: 'indigo' },
  completed: { label: '已完成', color: 'green' },
  failed: { label: '失败', color: 'red' },
  pending_approval: { label: '待审批', color: 'orange' },
  approved: { label: '已批准', color: 'green' },
  rejected: { label: '已驳回', color: 'red' },
}

interface TaskDetailPageProps {
  taskId: string
  onBack: () => void
}

export function TaskDetailPage({ taskId, onBack }: TaskDetailPageProps) {
  const token = useAuthStore((s) => s.token)

  const [task, setTask] = useState<TaskDetail | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [comment, setComment] = useState('')
  const [expanded, setExpanded] = useState<Set<number>>(new Set([0]))

  const load = useCallback(async () => {
    if (!token) return
    setLoading(true)
    setError(null)
    try {
      const detail = await fetchTask(token, taskId)
      setTask(detail)
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '加载失败')
    } finally {
      setLoading(false)
    }
  }, [token, taskId])

  useEffect(() => {
    void load()
  }, [load])

  const handleDecision = async (decision: 'approve' | 'reject' | 'request_changes') => {
    if (!token) return
    setSubmitting(true)
    try {
      const result = await decideTask(token, taskId, decision, comment.trim())
      Toast.success(
        decision === 'approve'
          ? '已批准'
          : decision === 'reject'
            ? '已驳回'
            : '已要求修改',
      )
      // 本地同步状态，避免重新拉取
      setTask((prev) => (prev ? { ...prev, status: result.status } : prev))
      setComment('')
    } catch (err) {
      Toast.error(err instanceof ApiError ? err.message : '操作失败')
    } finally {
      setSubmitting(false)
    }
  }

  const toggleHunk = (index: number) => {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(index)) next.delete(index)
      else next.add(index)
      return next
    })
  }

  const canDecide = task !== null && task.status === 'pending_approval'

  return (
    <div className={styles.page}>
      <header className={styles.header}>
        <button type="button" className={styles.backBtn} onClick={onBack} aria-label="返回">
          ‹
        </button>
        <h1 className={styles.headerTitle}>任务详情</h1>
        <span className={styles.headerSpacer} />
      </header>

      {loading && (
        <div className={styles.center}>
          <Spin />
        </div>
      )}

      {!loading && error && (
        <div className={styles.center}>
          <Typography.Text type="danger" size="small">
            {error}
          </Typography.Text>
          <Button size="small" onClick={() => void load()}>
            重试
          </Button>
        </div>
      )}

      {!loading && task && (
        <div className={styles.body}>
          {/* 概要 */}
          <section className={styles.card}>
            <div className={styles.titleRow}>
              <h2 className={styles.taskTitle}>{task.title || '未命名任务'}</h2>
              <Tag size="small" color={(STATUS_MAP[task.status] ?? { color: 'grey' as const }).color}>
                {(STATUS_MAP[task.status] ?? { label: task.status }).label}
              </Tag>
            </div>

            <div className={styles.metaGrid}>
              <Meta label="变更文件" value={`${task.diff.length} 个`} />
              <Meta label="耗时" value={formatDuration(task.duration_ms)} />
              <Meta
                label="同步时间"
                value={task.synced_at ? formatTime(task.synced_at) : '—'}
              />
              {task.test_result && (
                <Meta
                  label="测试"
                  value={`${task.test_result.passed} 通过${
                    task.test_result.failed > 0 ? ` / ${task.test_result.failed} 失败` : ''
                  }`}
                  danger={task.test_result.failed > 0}
                />
              )}
            </div>

            {task.test_result?.summary && (
              <div className={styles.testSummary}>{task.test_result.summary}</div>
            )}

            {task.risk_assessment && (
              <div className={styles.risk}>风险评估：{task.risk_assessment}</div>
            )}
          </section>

          {/* diff */}
          <section className={styles.section}>
            <h3 className={styles.sectionTitle}>代码变更</h3>
            {task.diff.length === 0 ? (
              <div className={styles.emptyDiff}>本次任务没有文件变更</div>
            ) : (
              task.diff.map((hunk, index) => (
                <HunkCard
                  key={`${hunk.path}-${index}`}
                  hunk={hunk}
                  expanded={expanded.has(index)}
                  onToggle={() => toggleHunk(index)}
                />
              ))
            )}
          </section>

          {/* 审批 */}
          {canDecide && (
            <section className={styles.section}>
              <h3 className={styles.sectionTitle}>审批意见</h3>
              <Input
                value={comment}
                onChange={setComment}
                placeholder="选填：说明批准理由或修改要求"
              />
            </section>
          )}
        </div>
      )}

      {/* 底部操作栏（固定） */}
      {!loading && task && canDecide && (
        <footer className={styles.footer}>
          <Button
            size="large"
            type="danger"
            theme="light"
            loading={submitting}
            onClick={() => void handleDecision('reject')}
            className={styles.footerBtn}
          >
            驳回
          </Button>
          <Button
            size="large"
            theme="light"
            loading={submitting}
            onClick={() => void handleDecision('request_changes')}
            className={styles.footerBtn}
          >
            要求修改
          </Button>
          <Button
            size="large"
            theme="solid"
            type="primary"
            loading={submitting}
            onClick={() => void handleDecision('approve')}
            className={styles.footerBtn}
          >
            批准
          </Button>
        </footer>
      )}
    </div>
  )
}

function Meta({ label, value, danger }: { label: string; value: string; danger?: boolean }) {
  return (
    <div className={styles.metaItem}>
      <span className={styles.metaLabel}>{label}</span>
      <span className={`${styles.metaValue} ${danger ? styles.metaDanger : ''}`}>{value}</span>
    </div>
  )
}

function HunkCard({
  hunk,
  expanded,
  onToggle,
}: {
  hunk: DiffHunk
  expanded: boolean
  onToggle: () => void
}) {
  const typeLabel = hunk.type === 'add' ? '新增' : hunk.type === 'delete' ? '删除' : '修改'

  return (
    <div className={styles.hunk}>
      <button type="button" className={styles.hunkHeader} onClick={onToggle}>
        <span className={styles.hunkIcon}>{expanded ? '▾' : '▸'}</span>
        <span className={styles.hunkPath}>{hunk.path}</span>
        <Tag size="small" color={hunk.type === 'delete' ? 'red' : hunk.type === 'add' ? 'green' : 'orange'}>
          {typeLabel}
        </Tag>
      </button>

      {expanded && (
        <div className={styles.hunkBody}>
          {hunk.old_content && (
            <pre className={styles.diffBlock}>
              {hunk.old_content.split('\n').map((line, i) => (
                <div key={`old-${i}`} className={styles.diffLineOld}>
                  <span className={styles.diffSign}>-</span>
                  <span className={styles.diffText}>{line}</span>
                </div>
              ))}
            </pre>
          )}
          {hunk.new_content && (
            <pre className={styles.diffBlock}>
              {hunk.new_content.split('\n').map((line, i) => (
                <div key={`new-${i}`} className={styles.diffLineNew}>
                  <span className={styles.diffSign}>+</span>
                  <span className={styles.diffText}>{line}</span>
                </div>
              ))}
            </pre>
          )}
        </div>
      )}
    </div>
  )
}

function formatDuration(ms: number): string {
  if (!ms || ms <= 0) return '—'
  const seconds = Math.round(ms / 1000)
  if (seconds < 60) return `${seconds} 秒`
  const minutes = Math.floor(seconds / 60)
  return `${minutes} 分 ${seconds % 60} 秒`
}

function formatTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  const hour = String(date.getHours()).padStart(2, '0')
  const minute = String(date.getMinutes()).padStart(2, '0')
  return `${month}-${day} ${hour}:${minute}`
}
