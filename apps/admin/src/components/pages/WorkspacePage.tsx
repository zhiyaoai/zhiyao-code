/**
 * 个人中心（C 端自助主页）。
 *
 * 每个人登录都看到同一套数据面板：积分余额、用量、可用模型、我的订单。
 * 「升级 / 充值」跳转到独立的「订阅套餐」页——购买是需要对比权益的动作，
 * 塞在弹窗里看不清（见 PlansPage 顶部的说明）。
 *
 * 数据源：
 * - /api/client/account/overview  余额、订阅、近 30 天用量
 * - /api/client/models            可用模型与计费方式
 * - /api/client/orders            我的订单
 */

import { useCallback, useEffect, useState } from 'react'

import { LoadingBlock, Page, PageHeader, SectionCard } from '@/components/PageShell'
import {
  ApiError,
  fetchAccountOverview,
  fetchMyModels,
  fetchMyOrders,
  type AccountOverview,
  type ClientModel,
  type ClientOrder,
} from '@/lib/apiClient'
import { Button, Table, Tag, Toast, Typography } from '@/semi'
import { useAuthStore } from '@/stores/useAuthStore'

import styles from './WorkspacePage.module.css'

export function WorkspacePage({ onNavigatePlans }: { onNavigatePlans: () => void }) {
  const token = useAuthStore((s) => s.token)
  const tenant = useAuthStore((s) => s.tenant)

  const [overview, setOverview] = useState<AccountOverview | null>(null)
  const [models, setModels] = useState<ClientModel[]>([])
  const [orders, setOrders] = useState<ClientOrder[]>([])
  const [loading, setLoading] = useState(true)

  const load = useCallback(async () => {
    if (!token) return
    setLoading(true)
    try {
      const [ov, ms, os] = await Promise.all([
        fetchAccountOverview(token),
        fetchMyModels(token),
        fetchMyOrders(token),
      ])
      setOverview(ov)
      setModels(ms)
      setOrders(os)
    } catch (err) {
      Toast.error(err instanceof ApiError ? err.message : '加载失败')
    } finally {
      setLoading(false)
    }
  }, [token])

  useEffect(() => {
    void load()
  }, [load])

  if (loading) {
    return (
      <Page>
        <LoadingBlock minHeight={320} />
      </Page>
    )
  }

  const byokCount = models.filter((m) => m.billing === 'byok').length

  return (
    <Page>
      <PageHeader
        title={tenant?.name ?? '个人中心'}
        description="积分余额 · 用量 · 我的订单"
        extra={
          <Button theme="solid" type="primary" onClick={onNavigatePlans}>
            升级 / 充值
          </Button>
        }
      />

      <div className={styles.cards}>
        <StatCard
          label="积分余额"
          value={overview ? overview.balance.toLocaleString('zh-CN') : '0'}
          highlight
        />
        <StatCard label="近 30 天调用" value={String(overview?.usage_30d.calls ?? 0)} />
        <StatCard
          label="近 30 天 Token"
          value={(overview?.usage_30d.tokens ?? 0).toLocaleString('zh-CN')}
        />
        <StatCard label="当前套餐" value={overview?.subscription?.plan_name ?? '免费'} />
      </div>

      {/* 模型与计费方式 */}
      <SectionCard
        title="可用模型"
        extra={
          <Typography.Text type="secondary" size="small">
            {byokCount > 0
              ? `${byokCount} 个走自有 Key（不扣积分），其余走平台积分`
              : '全部走平台积分'}
          </Typography.Text>
        }
        flush
      >
        <Table
          columns={[
            { title: '模型', dataIndex: 'name' },
            {
              title: '计费',
              dataIndex: 'billing',
              width: 130,
              render: (v: string) => (
                <Tag size="small" color={v === 'byok' ? 'green' : 'indigo'}>
                  {v === 'byok' ? '自有 Key' : '平台积分'}
                </Tag>
              ),
            },
            {
              title: '归属',
              dataIndex: 'owned',
              width: 100,
              render: (v: boolean) => (
                <Tag size="small" color={v ? 'light-blue' : 'grey'}>
                  {v ? '自有' : '平台池'}
                </Tag>
              ),
            },
            {
              title: '上下文',
              dataIndex: 'context_window',
              width: 110,
              render: (v: number) => `${Math.round((v || 0) / 1000)}K`,
            },
          ]}
          dataSource={models}
          rowKey="id"
          pagination={false}
          size="small"
          empty={<Typography.Text type="tertiary">还没有可用模型</Typography.Text>}
        />
      </SectionCard>

      {/* 我的订单 */}
      <SectionCard title="我的订单" flush>
        <Table
          columns={[
            { title: '订单号', dataIndex: 'order_no', width: 210 },
            {
              title: '金额',
              dataIndex: 'amount_cents',
              width: 100,
              render: (v: number) => `¥${(v / 100).toFixed(2)}`,
            },
            {
              title: '状态',
              dataIndex: 'status',
              width: 100,
              render: (v: string) => (
                <Tag size="small" color={v === 'paid' ? 'green' : v === 'refunded' ? 'grey' : 'orange'}>
                  {v === 'paid' ? '已支付' : v === 'refunded' ? '已退款' : '待支付'}
                </Tag>
              ),
            },
            {
              title: '时间',
              dataIndex: 'created_at',
              render: (v: string | null) => (v ? v.replace('T', ' ').slice(0, 16) : '—'),
            },
          ]}
          dataSource={orders}
          rowKey="order_no"
          pagination={false}
          size="small"
          empty={<Typography.Text type="tertiary">还没有订单</Typography.Text>}
        />
      </SectionCard>
    </Page>
  )
}

function StatCard({
  label,
  value,
  highlight,
}: {
  label: string
  value: string
  highlight?: boolean
}) {
  return (
    <div className={styles.card}>
      <div className={styles.cardLabel}>{label}</div>
      <div className={`${styles.cardValue} ${highlight ? styles.cardHighlight : ''}`}>{value}</div>
    </div>
  )
}
