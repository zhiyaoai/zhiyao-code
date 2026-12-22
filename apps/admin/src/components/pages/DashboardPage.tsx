/**
 * 用量看板。
 *
 * B 端客户最关心的数据：花了多少、谁在用、哪个模型成本高。
 */

import { useCallback, useEffect, useState } from 'react'

import { EmptyBlock, LoadingBlock, Page, PageHeader, SectionCard } from '@/components/PageShell'
import {
  ApiError,
  fetchUsageByMember,
  fetchUsageByModel,
  fetchUsageSummary,
  type UsageByMember,
  type UsageByModel,
  type UsageSummary,
} from '@/lib/apiClient'
import { Button, Space, Table, Tag, Toast, Typography } from '@/semi'
import { useAuthStore } from '@/stores/useAuthStore'

import styles from './DashboardPage.module.css'

const RANGE_OPTIONS = [
  { days: 7, label: '近 7 天' },
  { days: 30, label: '近 30 天' },
  { days: 90, label: '近 90 天' },
]

export function DashboardPage() {
  const token = useAuthStore((s) => s.token)

  const [days, setDays] = useState(30)
  const [summary, setSummary] = useState<UsageSummary | null>(null)
  const [byMember, setByMember] = useState<UsageByMember[]>([])
  const [byModel, setByModel] = useState<UsageByModel[]>([])
  const [loading, setLoading] = useState(true)

  const load = useCallback(async () => {
    if (!token) return
    setLoading(true)
    try {
      const [s, m, mo] = await Promise.all([
        fetchUsageSummary(token, days),
        fetchUsageByMember(token, days),
        fetchUsageByModel(token, days),
      ])
      setSummary(s)
      setByMember(m)
      setByModel(mo)
    } catch (err) {
      Toast.error(err instanceof ApiError ? err.message : '加载失败')
    } finally {
      setLoading(false)
    }
  }, [token, days])

  useEffect(() => {
    void load()
  }, [load])

  // 趋势图最大成本，用于计算柱高
  const maxCost = Math.max(1, ...(summary?.trend ?? []).map((p) => p.cost))

  return (
    <Page>
      <PageHeader
        title="用量看板"
        description="调用量、Token 消耗与成本归因"
        extra={
          <Space spacing={4}>
            {RANGE_OPTIONS.map((opt) => (
              <Button
                key={opt.days}
                size="small"
                theme={days === opt.days ? 'solid' : 'borderless'}
                type={days === opt.days ? 'primary' : 'tertiary'}
                onClick={() => setDays(opt.days)}
              >
                {opt.label}
              </Button>
            ))}
          </Space>
        }
      />

      {loading ? (
        <SectionCard>
          <LoadingBlock />
        </SectionCard>
      ) : (
        <>
          {/* 概览卡片 */}
          <div className={styles.cards}>
            <StatCard label="调用次数" value={summary?.total.calls ?? 0} />
            <StatCard
              label="Token 总量"
              value={summary?.total.tokens_total ?? 0}
              hint={`输入 ${formatNumber(summary?.total.tokens_input ?? 0)} / 输出 ${formatNumber(summary?.total.tokens_output ?? 0)}`}
            />
            <StatCard label="消耗额度" value={summary?.total.cost ?? 0} />
            <StatCard
              label="平均每次消耗"
              value={
                summary && summary.total.calls > 0
                  ? Math.round(summary.total.cost / summary.total.calls)
                  : 0
              }
            />
          </div>

          {/* 趋势图 */}
          <SectionCard title="每日消耗趋势">
            {summary && summary.trend.length > 0 ? (
              <div className={styles.chart}>
                {summary.trend.map((point) => (
                  <div key={point.date} className={styles.barWrap} title={`${point.date}：${point.cost}`}>
                    <div
                      className={styles.bar}
                      style={{ height: `${Math.max(2, (point.cost / maxCost) * 100)}%` }}
                    />
                    <span className={styles.barLabel}>{point.date.slice(5)}</span>
                  </div>
                ))}
              </div>
            ) : (
              <EmptyBlock title="该时段没有调用记录" minHeight={160} />
            )}
          </SectionCard>

          {/* 明细表 */}
          <div className={styles.tables}>
            <SectionCard title="按成员" flush>
              <Table
                columns={[
                  {
                    title: '成员',
                    dataIndex: 'display_name',
                    render: (_: unknown, r: UsageByMember) => (
                      <div>
                        <div>{r.display_name || r.username || `用户 ${r.user_id}`}</div>
                        <Typography.Text type="tertiary" size="small">
                          {r.username}
                        </Typography.Text>
                      </div>
                    ),
                  },
                  { title: '调用', dataIndex: 'calls', width: 80 },
                  {
                    title: 'Token',
                    dataIndex: 'tokens',
                    width: 110,
                    render: (v: number) => formatNumber(v),
                  },
                  { title: '消耗', dataIndex: 'cost', width: 90 },
                ]}
                dataSource={byMember}
                rowKey={(r) => String(r?.user_id ?? 'unknown')}
                pagination={false}
                size="small"
                empty={<Typography.Text type="tertiary">暂无数据</Typography.Text>}
              />
            </SectionCard>

            <SectionCard title="按模型" flush>
              <Table
                columns={[
                  {
                    title: '模型',
                    dataIndex: 'model_name',
                    render: (v: string | null, r: UsageByModel) => v ?? `模型 ${r?.model_config_id ?? '?'}`,
                  },
                  { title: '调用', dataIndex: 'calls', width: 80 },
                  {
                    title: 'Token',
                    dataIndex: 'tokens',
                    width: 110,
                    render: (v: number) => formatNumber(v),
                  },
                  {
                    title: '消耗',
                    dataIndex: 'cost',
                    width: 90,
                    render: (v: number) => (
                      <Tag color={v > 0 ? 'orange' : 'green'} size="small">
                        {v}
                      </Tag>
                    ),
                  },
                ]}
                dataSource={byModel}
                rowKey={(r) => String(r?.model_config_id ?? 'unknown')}
                pagination={false}
                size="small"
                empty={<Typography.Text type="tertiary">暂无数据</Typography.Text>}
              />
            </SectionCard>
          </div>
        </>
      )}
    </Page>
  )
}

function StatCard({ label, value, hint }: { label: string; value: number; hint?: string }) {
  return (
    <div className={styles.card}>
      <div className={styles.cardLabel}>{label}</div>
      <div className={styles.cardValue}>{formatNumber(value)}</div>
      {hint && <div className={styles.cardHint}>{hint}</div>}
    </div>
  )
}

/** 千分位格式化 */
function formatNumber(value: number): string {
  return value.toLocaleString('zh-CN')
}
