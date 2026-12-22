/**
 * 任务列表页（移动端首页）。
 *
 * 对应 docs/01-PRD.md §4.4：
 * - 展示待审批 / 全部任务
 * - 卡片式布局，适合拇指点击
 * - 下拉刷新（简化：点击刷新按钮）
 */

import { useCallback, useEffect, useState } from 'react'

import { Button, Empty, Spin, Tag, Typography } from '@/semi'
import { ApiError, fetchTasks, type TaskSummary } from '@/lib/apiClient'
import { useAuthStore } from '@/stores/useAuthStore'

import styles from './TaskListPage.module.css'

/** 状态 → 中文与颜色 */
const STATUS_MAP: Record<string, { label: string; color: 'green' | 'orange' | 'red' | 'grey' | 'indigo' }> = {
  running: { label: '执行中', color: 'indigo' },
  completed: { label: '已完成', color: 'green' },
  failed: { label: '失败', color: 'red' },
  pending_approval: { label: '待审批', color: 'orange' },
  approved: { label: '已批准', color: 'green' },
  rejected: { label: '已驳回', color: 'red' },
}

type FilterKey = 'pending_approval' | 'all'

interface TaskListPageProps {
  onOpenTask: (taskId: string) => void
  onOpenUsage: () => void
}

export function TaskListPage({ onOpenTask, onOpenUsage }: TaskListPageProps) {
  const token = useAuthStore((s) => s.token)
  const username = useAuthStore((s) => s.username)
  const logout = useAuthStore((s) => s.logout)

  const [filter, setFilter] = useState<FilterKey>('pending_approval')
  const [tasks, setTasks] = useState<TaskSummary[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    if (!token) return
    setLoading(true)
    setError(null)
    try {
      const result = await fetchTasks(token, filter === 'all' ? undefined : filter)
      setTasks(result.items)
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '加载失败')
    } finally {
      setLoading(false)
    }
  }, [token, filter])

  useEffect(() => {
    void load()
  }, [load])

  return (
    <div className={styles.page}>
      <header className={styles.header}>
        <div>
          <h1 className={styles.title}>审批台</h1>
          <span className={styles.user}>{username ?? ''}</span>
        </div>
        <div className={styles.headerActions}>
          <button type="button" className={styles.iconBtn} onClick={onOpenUsage} title="用量">
            ▤
          </button>
          <button type="button" className={styles.iconBtn} onClick={() => void load()} title="刷新">
            ⟳
          </button>
          <button type="button" className={styles.iconBtn} onClick={() => void logout()} title="退出">
            ⎋
          </button>
        </div>
      </header>

      <div className={styles.tabs}>
        <button
          type="button"
          className={`${styles.tab} ${filter === 'pending_approval' ? styles.tabActive : ''}`}
          onClick={() => setFilter('pending_approval')}
        >
          待我审批
        </button>
        <button
          type="button"
          className={`${styles.tab} ${filter === 'all' ? styles.tabActive : ''}`}
          onClick={() => setFilter('all')}
        >
          全部任务
        </button>
      </div>

      <div className={styles.body}>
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
            <Button size="small" onClick={() => void load()} className={styles.retry}>
              重试
            </Button>
          </div>
        )}

        {!loading && !error && tasks.length === 0 && (
          <div className={styles.center}>
            <Empty
              title={filter === 'pending_approval' ? '没有待审批任务' : '暂无任务'}
              description="桌面端完成任务后会同步到这里"
            />
          </div>
        )}

        {!loading &&
          !error &&
          tasks.map((task) => {
            const status = STATUS_MAP[task.status] ?? { label: task.status, color: 'grey' as const }
            return (
              <button
                key={task.task_id}
                type="button"
                className={styles.card}
                onClick={() => onOpenTask(task.task_id)}
              >
                <div className={styles.cardHeader}>
                  <span className={styles.cardTitle}>{task.title || '未命名任务'}</span>
                  <Tag size="small" color={status.color}>
                    {status.label}
                  </Tag>
                </div>

                <div className={styles.cardMeta}>
                  <span>{task.diff_count} 个变更</span>
                  <span>·</span>
                  <span>{formatDuration(task.duration_ms)}</span>
                  {task.test_result && (
                    <>
                      <span>·</span>
                      <span className={task.test_result.failed > 0 ? styles.testFail : styles.testPass}>
                        测试 {task.test_result.passed} 通过
                        {task.test_result.failed > 0 ? ` / ${task.test_result.failed} 失败` : ''}
                      </span>
                    </>
                  )}
                </div>

                {task.risk_assessment && (
                  <div className={styles.cardRisk}>{task.risk_assessment}</div>
                )}

                {task.decision && (
                  <div className={styles.cardDecision}>
                    审批结果：{decisionLabel(task.decision.decision)}
                    {task.decision.comment ? ` · ${task.decision.comment}` : ''}
                  </div>
                )}
              </button>
            )
          })}
      </div>
    </div>
  )
}

function formatDuration(ms: number): string {
  if (!ms || ms <= 0) return '—'
  const seconds = Math.round(ms / 1000)
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  return `${minutes}m${seconds % 60}s`
}

function decisionLabel(decision: string): string {
  if (decision === 'approve') return '已批准'
  if (decision === 'reject') return '已驳回'
  if (decision === 'request_changes') return '要求修改'
  return decision
}
