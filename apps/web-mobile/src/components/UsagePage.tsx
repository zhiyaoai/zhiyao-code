/**
 * 移动端用量看板（简化版）。
 *
 * 对应 docs/01-PRD.md §4.4：按成员/模型查看消耗（移动端简化版）。
 *
 * 数据来源：/api/client/account/overview（当前工作区的余额与近 30 天用量）。
 * 不调用 /api/admin/usage/*，因为那是管理员接口，普通成员无权限。
 */

import { useCallback, useEffect, useState } from 'react'

import { Spin, Typography } from '@/semi'
import { ApiError, fetchAccountOverview, type AccountOverview } from '@/lib/apiClient'
import { useAuthStore } from '@/stores/useAuthStore'

import styles from './UsagePage.module.css'

export function UsagePage({ onBack }: { onBack: () => void }) {
  const token = useAuthStore((s) => s.token)

  const [overview, setOverview] = useState<AccountOverview | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    if (!token) return
    setLoading(true)
    setError(null)
    try {
      setOverview(await fetchAccountOverview(token))
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '加载失败')
    } finally {
      setLoading(false)
    }
  }, [token])

  useEffect(() => {
    void load()
  }, [load])

  return (
    <div className={styles.page}>
      <header className={styles.header}>
        <button type="button" className={styles.backBtn} onClick={onBack} aria-label="返回">
          ‹
        </button>
        <h1 className={styles.headerTitle}>用量与额度</h1>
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
        </div>
      )}

      {!loading && !error && overview && (
        <div className={styles.body}>
          <div className={styles.cards}>
            <StatCard label="当前余额" value={overview.balance} highlight />
            <StatCard label="近 30 天调用" value={overview.usage_30d.calls} />
            <StatCard label="近 30 天 Token" value={overview.usage_30d.tokens} />
            <StatCard label="近 30 天消耗" value={overview.usage_30d.cost} />
          </div>

          <section className={styles.section}>
            <h3 className={styles.sectionTitle}>当前套餐</h3>
            {overview.subscription ? (
              <div className={styles.row}>
                <span className={styles.rowName}>{overview.subscription.plan_name ?? '—'}</span>
                <span className={styles.rowMeta}>
                  到期 {formatDate(overview.subscription.period_end)}
                </span>
              </div>
            ) : (
              <div className={styles.empty}>暂无订阅，使用免费额度</div>
            )}
          </section>
        </div>
      )}
    </div>
  )
}

function StatCard({
  label,
  value,
  highlight,
}: {
  label: string
  value: number
  highlight?: boolean
}) {
  return (
    <div className={styles.card}>
      <div className={styles.cardLabel}>{label}</div>
      <div className={`${styles.cardValue} ${highlight ? styles.cardHighlight : ''}`}>
        {formatNumber(value)}
      </div>
    </div>
  )
}

function formatNumber(value: number): string {
  return value.toLocaleString('zh-CN')
}

function formatDate(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${month}-${day}`
}
