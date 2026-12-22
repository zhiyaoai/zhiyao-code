/**
 * 平台运营页（平台运营方视角）。
 *
 * 对应 docs/01-PRD.md §4.2 的「平台运营」分区：
 * - 收入看板：GMV / 订单数 / 付费工作区 / ARPU
 * - 套餐管理：价格、积分、席位数、上下架
 * - 订单管理：查询与退款
 * - 工作区管理：积分调整、启用禁用
 * - 用户管理：跨工作区按人查看积分，单人调整与批量发放
 * - 兑换码：批量生成、查看使用情况
 *
 * 权限：仅 is_platform_admin 可访问，工作区管理员调用会被后端拒绝（403）。
 */

import { useCallback, useEffect, useRef, useState } from 'react'

import { EmptyBlock, LoadingBlock, Page, PageHeader, SectionCard } from '@/components/PageShell'
import {
  adjustUserCredits,
  adjustWorkspaceQuota,
  ApiError,
  batchGrantCredits,
  createOpsPlan,
  createRedemptionCodes,
  fetchOpsOrders,
  fetchOpsPlans,
  fetchOpsUsers,
  fetchOpsUserDetail,
  fetchOpsWorkspaces,
  fetchRedemptionCodes,
  fetchRevenue,
  refundOrder,
  updateOpsPlan,
  updateOpsUser,
  updateOpsWorkspace,
  type OpsOrder,
  type OpsPlan,
  type OpsRedemptionCode,
  type OpsUser,
  type OpsUserDetail,
  type OpsWorkspace,
  type RevenueOverview,
} from '@/lib/apiClient'
import {
  Button,
  Checkbox,
  Dropdown,
  Input,
  Modal,
  Select,
  Space,
  Table,
  Tabs,
  Tag,
  Toast,
  Typography,
} from '@/semi'
import { useAuthStore } from '@/stores/useAuthStore'

import styles from './OpsPage.module.css'

type TabKey = 'revenue' | 'plans' | 'orders' | 'workspaces' | 'users' | 'redeem'

const TABS = [
  { itemKey: 'revenue', tab: '收入看板' },
  { itemKey: 'plans', tab: '套餐管理' },
  { itemKey: 'orders', tab: '订单管理' },
  { itemKey: 'workspaces', tab: '工作区管理' },
  { itemKey: 'users', tab: '用户管理' },
  { itemKey: 'redeem', tab: '兑换码' },
]

const ORDER_STATUS: Record<string, { label: string; color: 'green' | 'orange' | 'red' | 'grey' }> = {
  pending: { label: '待支付', color: 'orange' },
  paid: { label: '已支付', color: 'green' },
  refunded: { label: '已退款', color: 'grey' },
  failed: { label: '失败', color: 'red' },
  closed: { label: '已关闭', color: 'grey' },
}

/** 套餐计费周期：与后端 period 字段一一对应 */
const PERIOD_OPTIONS = [
  { label: '月', value: 'month' },
  { label: '年', value: 'year' },
  { label: '一次性', value: 'once' },
]

export function OpsPage() {
  const token = useAuthStore((s) => s.token)
  const [tab, setTab] = useState<TabKey>('revenue')

  return (
    <Page>
      <PageHeader
        title="平台运营"
        description="平台运营方视角，跨工作区查看套餐、订单、收入与积分"
      />

      <Tabs
        type="line"
        activeKey={tab}
        onChange={(key) => setTab(key as TabKey)}
        tabList={TABS}
      />

      {!token ? (
        <EmptyBlock title="请先登录" />
      ) : (
        <>
          {tab === 'revenue' && <RevenueTab token={token} />}
          {tab === 'plans' && <PlansTab token={token} />}
          {tab === 'orders' && <OrdersTab token={token} />}
          {tab === 'workspaces' && <WorkspacesTab token={token} />}
          {tab === 'users' && <UsersTab token={token} />}
          {tab === 'redeem' && <RedeemTab token={token} />}
        </>
      )}
    </Page>
  )
}

// ==================== 收入看板 ====================

function RevenueTab({ token }: { token: string }) {
  const [days, setDays] = useState(30)
  const [data, setData] = useState<RevenueOverview | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      setData(await fetchRevenue(token, days))
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '加载失败')
    } finally {
      setLoading(false)
    }
  }, [token, days])

  useEffect(() => {
    void load()
  }, [load])

  if (loading) {
    return (
      <SectionCard>
        <LoadingBlock />
      </SectionCard>
    )
  }

  if (error) {
    return (
      <SectionCard>
        <div className={styles.center}>
          <Typography.Text type="danger" size="small">
            {error}
          </Typography.Text>
          <Button size="small" onClick={() => void load()}>
            重试
          </Button>
        </div>
      </SectionCard>
    )
  }

  const maxRevenue = Math.max(1, ...(data?.by_plan ?? []).map((p) => p.revenue_cents))

  return (
    <>
      <Space spacing={8}>
        {[7, 30, 90].map((d) => (
          <Button
            key={d}
            size="small"
            theme={days === d ? 'solid' : 'borderless'}
            type={days === d ? 'primary' : 'tertiary'}
            onClick={() => setDays(d)}
          >
            近 {d} 天
          </Button>
        ))}
      </Space>

      <div className={styles.cards}>
        <StatCard label="成交金额" value={`¥${((data?.gmv_cents ?? 0) / 100).toFixed(2)}`} />
        <StatCard label="订单数" value={String(data?.orders ?? 0)} />
        <StatCard label="付费工作区" value={String(data?.paying_workspaces ?? 0)} />
        <StatCard label="ARPU（按工作区）" value={`¥${((data?.arpu_cents ?? 0) / 100).toFixed(2)}`} />
      </div>

      <SectionCard title="套餐收入分布">
        {(data?.by_plan ?? []).length === 0 ? (
          <EmptyBlock title="该时段没有成交记录" minHeight={120} />
        ) : (
          (data?.by_plan ?? []).map((row) => (
            <div key={row.plan_id} className={styles.barRow}>
              <span className={styles.barLabel}>{row.plan_name}</span>
              <div className={styles.barTrack}>
                <div
                  className={styles.barFill}
                  style={{ width: `${Math.max(3, (row.revenue_cents / maxRevenue) * 100)}%` }}
                />
              </div>
              <span className={styles.barValue}>
                ¥{(row.revenue_cents / 100).toFixed(0)} · {row.orders} 单
              </span>
            </div>
          ))
        )}
      </SectionCard>

      <SectionCard title="积分发放与消耗">
        <div className={styles.cards}>
          <StatCard label="发放积分" value={formatNumber(data?.granted_credits ?? 0)} />
          <StatCard label="消耗积分" value={formatNumber(data?.consumed_credits ?? 0)} />
        </div>
      </SectionCard>
    </>
  )
}

// ==================== 套餐管理 ====================

function PlansTab({ token }: { token: string }) {
  const [plans, setPlans] = useState<OpsPlan[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [createOpen, setCreateOpen] = useState(false)

  const [form, setForm] = useState({
    code: '',
    name: '',
    price: '49',
    quota: '20000',
    period: 'month',
  })

  const load = useCallback(async () => {
    setLoading(true)
    try {
      setPlans(await fetchOpsPlans(token))
    } catch (err) {
      Toast.error(err instanceof ApiError ? err.message : '加载失败')
    } finally {
      setLoading(false)
    }
  }, [token])

  useEffect(() => {
    void load()
  }, [load])

  const handleCreate = async () => {
    if (!form.code.trim() || !form.name.trim()) {
      Toast.warning('套餐编码与名称必填')
      return
    }
    setBusy(true)
    try {
      await createOpsPlan(token, {
        code: form.code.trim(),
        name: form.name.trim(),
        price_cents: Math.round(Number(form.price) * 100),
        quota_credits: Number(form.quota),
        period: form.period,
        is_active: true,
      })
      Toast.success('套餐已创建')
      setCreateOpen(false)
      setForm({ code: '', name: '', price: '49', quota: '20000', period: 'month' })
      await load()
    } catch (err) {
      Toast.error(err instanceof ApiError ? err.message : '创建失败')
    } finally {
      setBusy(false)
    }
  }

  const toggleActive = async (plan: OpsPlan) => {
    try {
      await updateOpsPlan(token, plan.id, { is_active: !plan.is_active })
      Toast.success(plan.is_active ? '已下架' : '已上架')
      await load()
    } catch (err) {
      Toast.error(err instanceof ApiError ? err.message : '操作失败')
    }
  }

  const changePrice = async (plan: OpsPlan, yuan: string) => {
    const cents = Math.round(Number(yuan) * 100)
    if (!Number.isFinite(cents) || cents < 0) {
      Toast.warning('价格不合法')
      return
    }
    try {
      await updateOpsPlan(token, plan.id, { price_cents: cents })
      Toast.success('价格已更新')
      await load()
    } catch (err) {
      Toast.error(err instanceof ApiError ? err.message : '保存失败')
    }
  }

  return (
    <>
      <div>
        <Button theme="solid" type="primary" size="small" onClick={() => setCreateOpen(true)}>
          新增套餐
        </Button>
      </div>

      {loading ? (
        <SectionCard>
          <LoadingBlock />
        </SectionCard>
      ) : (
        <SectionCard flush>
          <Table
            columns={[
              { title: '编码', dataIndex: 'code', width: 130 },
              { title: '名称', dataIndex: 'name' },
              {
                title: '价格（元）',
                dataIndex: 'price_cents',
                width: 140,
                render: (v: number, r: OpsPlan) => (
                  <Input
                    defaultValue={(v / 100).toString()}
                    onBlur={(e) => {
                      if (e.target.value !== (v / 100).toString()) {
                        void changePrice(r, e.target.value)
                      }
                    }}
                    size="small"
                  />
                ),
              },
              {
                title: '积分',
                dataIndex: 'quota_credits',
                width: 130,
                render: (v: number) => formatNumber(v),
              },
              { title: '周期', dataIndex: 'period', width: 80 },
              {
                title: '状态',
                dataIndex: 'is_active',
                width: 90,
                render: (v: boolean) => (
                  <Tag size="small" color={v ? 'green' : 'grey'}>
                    {v ? '已上架' : '已下架'}
                  </Tag>
                ),
              },
              {
                title: '操作',
                width: 100,
                render: (_: unknown, r: OpsPlan) => (
                  <Button size="small" theme="borderless" onClick={() => void toggleActive(r)}>
                    {r.is_active ? '下架' : '上架'}
                  </Button>
                ),
              },
            ]}
            dataSource={plans}
            rowKey="id"
            pagination={false}
            size="small"
            empty={<Typography.Text type="tertiary">还没有套餐</Typography.Text>}
          />
        </SectionCard>
      )}

      <Modal
        title="新增套餐"
        visible={createOpen}
        onCancel={() => setCreateOpen(false)}
        onOk={() => void handleCreate()}
        confirmLoading={busy}
        okText="创建"
        cancelText="取消"
      >
        <div className={styles.form}>
          <Field label="套餐编码">
            <Input
              value={form.code}
              onChange={(v) => setForm({ ...form, code: v })}
              placeholder="如 pro_month"
            />
          </Field>
          <Field label="套餐名称">
            <Input
              value={form.name}
              onChange={(v) => setForm({ ...form, name: v })}
              placeholder="如 专业版 · 月付"
            />
          </Field>
          <Field label="价格（元）">
            <Input
              value={form.price}
              onChange={(v) => setForm({ ...form, price: v })}
              placeholder="49"
            />
          </Field>
          <Field label="包含积分">
            <Input
              value={form.quota}
              onChange={(v) => setForm({ ...form, quota: v })}
              placeholder="20000"
            />
          </Field>
          <Field label="计费周期">
            <Select
              value={form.period}
              optionList={PERIOD_OPTIONS}
              onChange={(v) => setForm({ ...form, period: String(v) })}
              style={{ width: '100%' }}
            />
          </Field>
        </div>
      </Modal>
    </>
  )
}

// ==================== 订单管理 ====================

function OrdersTab({ token }: { token: string }) {
  const [orders, setOrders] = useState<OpsOrder[]>([])
  const [status, setStatus] = useState<string>('')
  const [loading, setLoading] = useState(true)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      setOrders(await fetchOpsOrders(token, status || undefined))
    } catch (err) {
      Toast.error(err instanceof ApiError ? err.message : '加载失败')
    } finally {
      setLoading(false)
    }
  }, [token, status])

  useEffect(() => {
    void load()
  }, [load])

  const handleRefund = async (order: OpsOrder) => {
    const reason = window.prompt(`确认退款订单 ${order.order_no}？可填写原因：`)
    if (reason === null) return
    try {
      await refundOrder(token, order.order_no, reason)
      Toast.success('退款完成，积分已扣回')
      await load()
    } catch (err) {
      Toast.error(err instanceof ApiError ? err.message : '退款失败')
    }
  }

  return (
    <>
      <Space spacing={8}>
        {[
          { value: '', label: '全部' },
          { value: 'paid', label: '已支付' },
          { value: 'pending', label: '待支付' },
          { value: 'refunded', label: '已退款' },
        ].map((opt) => (
          <Button
            key={opt.value}
            size="small"
            theme={status === opt.value ? 'solid' : 'borderless'}
            type={status === opt.value ? 'primary' : 'tertiary'}
            onClick={() => setStatus(opt.value)}
          >
            {opt.label}
          </Button>
        ))}
      </Space>

      {loading ? (
        <SectionCard>
          <LoadingBlock />
        </SectionCard>
      ) : (
        <SectionCard flush>
          <Table
            columns={[
              { title: '订单号', dataIndex: 'order_no', width: 200 },
              {
                title: '用户',
                dataIndex: 'username',
                width: 140,
                render: (v: string | null, r: OpsOrder) => v ?? `#${r.user_id}`,
              },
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
                render: (v: string) => {
                  const info = ORDER_STATUS[v] ?? { label: v, color: 'grey' as const }
                  return (
                    <Tag size="small" color={info.color}>
                      {info.label}
                    </Tag>
                  )
                },
              },
              { title: '支付渠道', dataIndex: 'pay_channel', width: 100 },
              {
                title: '创建时间',
                dataIndex: 'created_at',
                width: 160,
                render: (v: string | null) => (v ? v.replace('T', ' ').slice(0, 16) : '—'),
              },
              {
                title: '操作',
                width: 90,
                render: (_: unknown, r: OpsOrder) =>
                  r.status === 'paid' ? (
                    <Button
                      size="small"
                      theme="borderless"
                      type="danger"
                      onClick={() => void handleRefund(r)}
                    >
                      退款
                    </Button>
                  ) : null,
              },
            ]}
            dataSource={orders}
            rowKey="order_no"
            pagination={false}
            size="small"
            empty={<Typography.Text type="tertiary">没有订单</Typography.Text>}
          />
        </SectionCard>
      )}
    </>
  )
}

// ==================== 工作区管理 ====================

function WorkspacesTab({ token }: { token: string }) {
  const [rows, setRows] = useState<OpsWorkspace[]>([])
  const [keyword, setKeyword] = useState('')
  const [loading, setLoading] = useState(true)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      setRows(await fetchOpsWorkspaces(token, keyword || undefined))
    } catch (err) {
      Toast.error(err instanceof ApiError ? err.message : '加载失败')
    } finally {
      setLoading(false)
    }
  }, [token, keyword])

  useEffect(() => {
    void load()
  }, [load])

  const handleAdjust = async (row: OpsWorkspace) => {
    const input = window.prompt(`调整「${row.name}」的积分（正数赠送 / 负数扣减）`, '100')
    if (input === null) return
    const amount = Number(input)
    if (!Number.isFinite(amount) || amount === 0) {
      Toast.warning('请输入非零数字')
      return
    }
    try {
      const result = await adjustWorkspaceQuota(token, row.id, amount, '运营手动调整')
      Toast.success(`积分已调整，当前余额 ${result.balance}`)
      await load()
    } catch (err) {
      Toast.error(err instanceof ApiError ? err.message : '调整失败')
    }
  }

  const toggleStatus = async (row: OpsWorkspace) => {
    try {
      await updateOpsWorkspace(token, row.id, {
        status: row.status === 'active' ? 'suspended' : 'active',
      })
      Toast.success(row.status === 'active' ? '已停用' : '已启用')
      await load()
    } catch (err) {
      Toast.error(err instanceof ApiError ? err.message : '操作失败')
    }
  }

  return (
    <>
      <Space spacing={8}>
        <Input
          value={keyword}
          onChange={setKeyword}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void load()
          }}
          placeholder="搜索工作区名称 / 标识"
          size="small"
          style={{ width: 240 }}
        />
        <Button size="small" onClick={() => void load()}>
          搜索
        </Button>
      </Space>

      {loading ? (
        <SectionCard>
          <LoadingBlock />
        </SectionCard>
      ) : (
        <SectionCard flush>
          <Table
            columns={[
              {
                title: '工作区',
                dataIndex: 'name',
                width: 180,
                render: (v: string, r: OpsWorkspace) => (
                  <div>
                    <div>{v}</div>
                    <Typography.Text type="tertiary" size="small">
                      {r.slug}
                    </Typography.Text>
                  </div>
                ),
              },
              {
                title: '类型',
                dataIndex: 'type',
                width: 90,
                render: (v: string) => (
                  <Tag size="small" color={v === 'team' ? 'blue' : 'grey'}>
                    {v === 'team' ? '团队' : '个人'}
                  </Tag>
                ),
              },
              {
                title: '成员数',
                dataIndex: 'member_count',
                width: 90,
              },
              {
                title: '余额',
                dataIndex: 'balance',
                width: 130,
                render: (v: number) => formatNumber(v),
              },
              {
                title: '套餐',
                dataIndex: 'license_type',
                width: 100,
                render: (v: string) => <Tag size="small">{v}</Tag>,
              },
              {
                title: '状态',
                dataIndex: 'status',
                width: 90,
                render: (v: string) => (
                  <Tag size="small" color={v === 'active' ? 'green' : 'red'}>
                    {v === 'active' ? '正常' : '已停用'}
                  </Tag>
                ),
              },
              {
                title: '创建时间',
                dataIndex: 'created_at',
                width: 160,
                render: (v: string | null) => (v ? v.replace('T', ' ').slice(0, 16) : '—'),
              },
              {
                title: '操作',
                width: 220,
                render: (_: unknown, r: OpsWorkspace) => (
                  <div className={styles.rowActions}>
                    <Button size="small" theme="borderless" onClick={() => void handleAdjust(r)}>
                      调积分
                    </Button>
                    <Button
                      size="small"
                      theme="borderless"
                      type={r.status === 'active' ? 'danger' : 'primary'}
                      onClick={() => void toggleStatus(r)}
                    >
                      {r.status === 'active' ? '停用' : '启用'}
                    </Button>
                  </div>
                ),
              },
            ]}
            dataSource={rows}
            rowKey="id"
            pagination={false}
            size="small"
            /* 列宽合计 1060（工作区180+类型90+成员90+余额130+套餐100+状态90+创建160+操作220），取 1080 留余量 */
            scroll={{ x: 1080 }}
            empty={<Typography.Text type="tertiary">没有工作区</Typography.Text>}
          />
        </SectionCard>
      )}
    </>
  )
}

// ==================== 用户管理 ====================

/**
 * 用户管理：按人看积分。
 *
 * C 端化后「一个用户一个工作区」，运营真正要操作的是人。
 * 与「工作区管理」的分工：工作区调积分会落到该工作区 owner 名下，
 * 这里则是精确到具体用户，且支持批量。
 */
function UsersTab({ token }: { token: string }) {
  const [rows, setRows] = useState<OpsUser[]>([])
  const [keyword, setKeyword] = useState('')
  const [loading, setLoading] = useState(true)
  const [selected, setSelected] = useState<number[]>([])

  const [batchOpen, setBatchOpen] = useState(false)
  const [batchAmount, setBatchAmount] = useState('100')
  const [batchRemark, setBatchRemark] = useState('')
  const [batchAll, setBatchAll] = useState(false)
  const [batchBusy, setBatchBusy] = useState(false)

  const [detailOpen, setDetailOpen] = useState(false)
  const [detailLoading, setDetailLoading] = useState(false)
  const [detail, setDetail] = useState<OpsUserDetail | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      setRows(await fetchOpsUsers(token, keyword || undefined))
      setSelected([])
    } catch (err) {
      Toast.error(err instanceof ApiError ? err.message : '加载失败')
    } finally {
      setLoading(false)
    }
  }, [token, keyword])

  useEffect(() => {
    void load()
  }, [load])

  const handleAdjust = async (row: OpsUser) => {
    const input = window.prompt(
      `调整「${row.display_name || row.username}」的积分（正数发放 / 负数扣减）`,
      '100',
    )
    if (input === null) return
    const amount = Number(input)
    if (!Number.isFinite(amount) || amount === 0) {
      Toast.warning('请输入非零数字')
      return
    }
    try {
      const result = await adjustUserCredits(token, row.id, amount, '运营手动调整')
      Toast.success(`已调整，当前余额 ${result.balance}`)
      await load()
    } catch (err) {
      Toast.error(err instanceof ApiError ? err.message : '调整失败')
    }
  }

  const handleBatch = async () => {
    const amount = Number(batchAmount)
    if (!Number.isFinite(amount) || amount <= 0) {
      Toast.warning('批量发放的积分必须为正数')
      return
    }
    if (!batchAll && selected.length === 0) {
      Toast.warning('请先勾选用户，或选择「全部活跃用户」')
      return
    }
    setBatchBusy(true)
    try {
      const result = await batchGrantCredits(token, {
        amount,
        ...(batchRemark ? { remark: batchRemark } : {}),
        ...(batchAll ? { all_users: true } : { user_ids: selected }),
      })
      if (result.failed.length > 0) {
        Toast.warning(`成功 ${result.granted} 人，失败 ${result.failed.length} 人`)
      } else {
        Toast.success(`已给 ${result.granted} 人各发放 ${amount} 积分`)
      }
      setBatchOpen(false)
      setBatchAll(false)
      setBatchRemark('')
      await load()
    } catch (err) {
      Toast.error(err instanceof ApiError ? err.message : '批量发放失败')
    } finally {
      setBatchBusy(false)
    }
  }

  const toggleSelect = (id: number) => {
    setSelected((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]))
  }

  /** 切换平台管理员权限 */
  const handleToggleAdmin = async (row: OpsUser) => {
    const next = !row.is_platform_admin
    const label = next ? '授予' : '取消'
    if (!window.confirm(`确认${label}「${row.display_name || row.username}」的平台管理员权限？`)) {
      return
    }
    try {
      await updateOpsUser(token, row.id, { is_platform_admin: next })
      Toast.success(`已${label}平台管理员权限`)
      await load()
    } catch (err) {
      Toast.error(err instanceof ApiError ? err.message : '操作失败')
    }
  }

  /** 封禁 / 解封 */
  const handleToggleStatus = async (row: OpsUser) => {
    const next = row.status === 'active' ? 'disabled' : 'active'
    const label = next === 'disabled' ? '封禁' : '解封'
    if (!window.confirm(`确认${label}「${row.display_name || row.username}」？`)) return
    try {
      await updateOpsUser(token, row.id, { status: next })
      Toast.success(`已${label}`)
      await load()
    } catch (err) {
      Toast.error(err instanceof ApiError ? err.message : '操作失败')
    }
  }

  /** 重置密码 */
  const handleResetPassword = async (row: OpsUser) => {
    const pwd = window.prompt(
      `为「${row.display_name || row.username}」设置新密码（至少 8 位，重置后该用户所有登录会话将失效）`,
      '',
    )
    if (pwd === null) return
    if (pwd.length < 8) {
      Toast.warning('密码至少 8 位')
      return
    }
    try {
      await updateOpsUser(token, row.id, { new_password: pwd })
      Toast.success('密码已重置，该用户需重新登录')
    } catch (err) {
      Toast.error(err instanceof ApiError ? err.message : '重置失败')
    }
  }

  const openDetail = async (row: OpsUser) => {
    setDetailOpen(true)
    setDetailLoading(true)
    setDetail(null)
    try {
      setDetail(await fetchOpsUserDetail(token, row.id))
    } catch (err) {
      Toast.error(err instanceof ApiError ? err.message : '加载详情失败')
      setDetailOpen(false)
    } finally {
      setDetailLoading(false)
    }
  }

  const allSelected = rows.length > 0 && selected.length === rows.length

  return (
    <>
      <Space spacing={8} wrap>
        <Input
          value={keyword}
          onChange={setKeyword}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void load()
          }}
          placeholder="搜索用户名 / 昵称 / 邮箱 / 手机号"
          size="small"
          style={{ width: 260 }}
        />
        <Button size="small" onClick={() => void load()}>
          搜索
        </Button>
        <Button size="small" theme="solid" type="primary" onClick={() => setBatchOpen(true)}>
          批量发放
        </Button>
        {selected.length > 0 && (
          <Typography.Text type="tertiary" size="small">
            已选 {selected.length} 人
          </Typography.Text>
        )}
      </Space>

      {loading ? (
        <SectionCard>
          <LoadingBlock />
        </SectionCard>
      ) : (
        <SectionCard flush>
          <Table
            columns={[
              {
                title: (
                  <Checkbox
                    checked={allSelected}
                    onChange={() => setSelected(allSelected ? [] : rows.map((r) => r.id))}
                    aria-label="全选"
                  />
                ),
                width: 44,
                fixed: 'left',
                render: (_: unknown, r: OpsUser) => (
                  <Checkbox
                    checked={selected.includes(r.id)}
                    onChange={() => toggleSelect(r.id)}
                    aria-label={`选择 ${r.username}`}
                  />
                ),
              },
              {
                title: '用户',
                dataIndex: 'display_name',
                width: 180,
                fixed: 'left',
                render: (v: string, r: OpsUser) => (
                  <div>
                    <div>{v || r.username}</div>
                    <Typography.Text type="tertiary" size="small">
                      {r.username}
                    </Typography.Text>
                  </div>
                ),
              },
              {
                title: '联系方式',
                dataIndex: 'email',
                width: 200,
                render: (v: string | null, r: OpsUser) => (
                  <Typography.Text type="tertiary" size="small">
                    {v || r.phone || '—'}
                  </Typography.Text>
                ),
              },
              {
                /*
                 * 余额与月度免费积分合并成一列。
                 *
                 * 分开占 250px，但两者语义相近（都是「这个人有多少积分」），
                 * 运营看的时候也是连着读。合并成「248,516 / 月 0」后省 130px，
                 * 这是本表能一屏放下的关键一步。
                 */
                title: '积分（余额 / 月赠）',
                dataIndex: 'balance',
                width: 170,
                render: (v: number, r: OpsUser) => (
                  <span className={styles.creditCell}>
                    <span className={styles.creditMain}>{formatNumber(v)}</span>
                    <span className={styles.creditSub}>
                      {r.quota_monthly > 0 ? formatNumber(r.quota_monthly) : '未配置'}
                    </span>
                  </span>
                ),
              },
              {
                title: '状态',
                dataIndex: 'status',
                width: 90,
                render: (v: string) => (
                  <Tag size="small" color={v === 'active' ? 'green' : 'red'}>
                    {v === 'active' ? '正常' : '已禁用'}
                  </Tag>
                ),
              },
              {
                title: '权限',
                dataIndex: 'is_platform_admin',
                width: 110,
                render: (v: boolean) =>
                  v ? (
                    <Tag size="small" color="blue">
                      平台管理员
                    </Tag>
                  ) : (
                    <Typography.Text type="tertiary" size="small">
                      普通用户
                    </Typography.Text>
                  ),
              },
              {
                title: '最近发放',
                dataIndex: 'last_credit_grant_at',
                width: 160,
                render: (v: string | null) => (v ? v.replace('T', ' ').slice(0, 16) : '—'),
              },
              {
                /*
                 * 操作列：从 5 个按钮（300px）收成「详情」+「更多」下拉（130px）。
                 *
                 * 5 个 borderless 按钮并排会占掉 300px，是本表溢出到 1510px
                 * 的主因；而其中「设为管理员 / 封禁 / 重置密码」都是低频危险操作，
                 * 平铺在列表里既占宽度又容易误点。收进下拉后：
                 * - 常用操作（看详情）一步可达
                 * - 危险操作多一次点击，等于多一层确认
                 */
                title: '操作',
                width: 130,
                fixed: 'right',
                render: (_: unknown, r: OpsUser) => (
                  <div className={styles.rowActions}>
                    <Button size="small" theme="borderless" onClick={() => void openDetail(r)}>
                      详情
                    </Button>
                    <RowActionsMenu
                      row={r}
                      onAdjust={handleAdjust}
                      onToggleAdmin={handleToggleAdmin}
                      onToggleStatus={handleToggleStatus}
                      onResetPassword={handleResetPassword}
                    />
                  </div>
                ),
              },
            ]}
            dataSource={rows}
            rowKey="id"
            pagination={false}
            size="small"
            /*
             * scroll.x 必须 ≥ 真实列宽合计，否则 Semi 不会启用横向滚动，
             * 列会被压扁。真实合计：
             * 勾选44 + 用户180 + 联系方式200 + 积分170 + 状态90
             * + 权限110 + 最近发放160 + 操作130 = 1084。
             * 取 1100 留 16px 余量。
             *
             * 之前写 980 小于实际宽度，等于没有约束——这也是
             * 「表格被压得看不见操作列」的原因之一。
             */
            scroll={{ x: 1100 }}
            empty={<Typography.Text type="tertiary">没有用户</Typography.Text>}
          />
        </SectionCard>
      )}

      <Modal
        title="批量发放积分"
        visible={batchOpen}
        onCancel={() => setBatchOpen(false)}
        onOk={() => void handleBatch()}
        okText="发放"
        cancelText="取消"
        confirmLoading={batchBusy}
        footer={null}
        width={480}
      >
        <div className={styles.form}>
          <Field label="每人发放积分">
            <Input value={batchAmount} onChange={setBatchAmount} size="small" />
          </Field>
          <Field label="发放范围">
            <Checkbox checked={batchAll} onChange={(e) => setBatchAll(Boolean(e.target.checked))}>
              全部活跃用户（忽略勾选）
            </Checkbox>
            {!batchAll && (
              <Typography.Text type="tertiary" size="small">
                将发给已勾选的 {selected.length} 位用户
              </Typography.Text>
            )}
          </Field>
          <Field label="备注">
            <Input
              value={batchRemark}
              onChange={setBatchRemark}
              size="small"
              placeholder="例如：11 月月度发放"
            />
          </Field>
          <div className={styles.rowActions}>
            <Button theme="solid" type="primary" loading={batchBusy} onClick={() => void handleBatch()}>
              确认发放
            </Button>
            <Button theme="borderless" onClick={() => setBatchOpen(false)}>
              取消
            </Button>
          </div>
        </div>
      </Modal>

      <Modal
        title="用户详情"
        visible={detailOpen}
        onCancel={() => setDetailOpen(false)}
        footer={null}
        width={760}
      >
        {detailLoading ? (
          <LoadingBlock />
        ) : detail ? (
          <div className={styles.form}>
            <div className={styles.detailGrid}>
              <DetailItem label="用户名" value={detail.user.username} />
              <DetailItem label="昵称" value={detail.user.display_name || '—'} />
              <DetailItem label="邮箱" value={detail.user.email || '—'} />
              <DetailItem label="手机号" value={detail.user.phone || '—'} />
              <DetailItem
                label="状态"
                value={detail.user.status === 'active' ? '正常' : '已禁用'}
              />
              <DetailItem
                label="权限"
                value={detail.user.is_platform_admin ? '平台管理员' : '普通用户'}
              />
              <DetailItem label="积分余额" value={formatNumber(detail.user.balance)} />
              <DetailItem label="月度免费积分" value={formatNumber(detail.user.quota_monthly)} />
              <DetailItem
                label="注册时间"
                value={
                  detail.user.created_at ? detail.user.created_at.replace('T', ' ').slice(0, 16) : '—'
                }
              />
              <DetailItem
                label="最近登录"
                value={
                  detail.user.last_login_at
                    ? detail.user.last_login_at.replace('T', ' ').slice(0, 16)
                    : '—'
                }
              />
              <DetailItem
                label="邀请人"
                value={detail.invites.inviter?.username ?? '—'}
              />
              <DetailItem label="已邀请" value={`${detail.invites.invited.length} 人`} />
            </div>

            <Typography.Text strong size="small">
              最近积分流水
            </Typography.Text>
            <Table
              columns={[
                { title: '类型', dataIndex: 'change_type', width: 100 },
                {
                  title: '变动',
                  dataIndex: 'amount',
                  width: 100,
                  render: (v: number) => (
                    <span style={{ color: v >= 0 ? '#1a7f37' : '#cf222e' }}>
                      {v >= 0 ? '+' : ''}
                      {formatNumber(v)}
                    </span>
                  ),
                },
                {
                  title: '余额',
                  dataIndex: 'balance_after',
                  width: 110,
                  render: (v: number) => formatNumber(v),
                },
                { title: '备注', dataIndex: 'remark', render: (v: string | null) => v || '—' },
                {
                  title: '时间',
                  dataIndex: 'created_at',
                  width: 150,
                  render: (v: string | null) => (v ? v.replace('T', ' ').slice(0, 16) : '—'),
                },
              ]}
              dataSource={detail.ledger}
              rowKey="id"
              pagination={false}
              size="small"
              empty={<Typography.Text type="tertiary">暂无流水</Typography.Text>}
            />

            <Typography.Text strong size="small">
              最近订单
            </Typography.Text>
            <Table
              columns={[
                { title: '订单号', dataIndex: 'order_no', width: 200 },
                {
                  title: '金额',
                  dataIndex: 'amount_cents',
                  width: 100,
                  render: (v: number) => `¥${(v / 100).toFixed(2)}`,
                },
                { title: '状态', dataIndex: 'status', width: 90 },
                {
                  title: '时间',
                  dataIndex: 'created_at',
                  render: (v: string | null) => (v ? v.replace('T', ' ').slice(0, 16) : '—'),
                },
              ]}
              dataSource={detail.orders}
              rowKey="order_no"
              pagination={false}
              size="small"
              empty={<Typography.Text type="tertiary">暂无订单</Typography.Text>}
            />
          </div>
        ) : null}
      </Modal>
    </>
  )
}

/**
 * 行内「更多」菜单（受控）。
 *
 * **为什么必须受控**：Semi 2.105 的 `trigger="click"` 只把 click 绑成
 * 幂等的 `show()`，不是 toggle；配 `clickTriggerToHide` 也不行——
 * 它注册的是 mousedown 关闭，同一次交互的 click 又立刻 `show()` 回来，
 * 表现为「点了没反应」（实测确认）。
 *
 * **为什么还要自己补关闭逻辑**：`trigger="custom"` 的语义是「开合完全由
 * 外部 state 决定」，Semi 在 custom 分支里注册的是**空的** outside 回调
 * （foundation.js 的 `registerClickOutsideHandler(() => {})`），
 * Esc 也不走 hide。所以点外部与 Esc 这两条关闭路径必须本组件自己实现，
 * 否则菜单只能靠再点一次「更多」才关得掉。
 *
 * 为什么提到文件顶层而不是在 UsersTab 内定义：
 * 在 render 里定义子组件会让它每次渲染都是新类型，React 会卸载重建，
 * 内部 state（开合状态）随之丢失——表现为「刚点开就自动关闭」。
 * 因此这里用 props 接收四个 handler。
 */
function RowActionsMenu({
  row,
  onAdjust,
  onToggleAdmin,
  onToggleStatus,
  onResetPassword,
}: {
  row: OpsUser
  onAdjust: (row: OpsUser) => Promise<void>
  onToggleAdmin: (row: OpsUser) => Promise<void>
  onToggleStatus: (row: OpsUser) => Promise<void>
  onResetPassword: (row: OpsUser) => Promise<void>
}) {
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLSpanElement>(null)

  /*
   * 点外部关闭。
   *
   * 用 mousedown 而不是 click：click 在 mouseup 之后触发，
   * 用户按下后拖走再松开（拖选文本）会被误判成点击外部。
   *
   * 必须同时判断浮层内部：Semi 把菜单渲染到 body 下的 portal，
   * 它不在 triggerRef 的子树里，只判 triggerRef 会把「点菜单项」
   * 也当成点外部——菜单会先关掉，菜单项的 onClick 就永远收不到。
   *
   * **Esc 不在这里处理**：Semi 在触发元素上会 stopPropagation，
   * 事件冒泡不到 document，监听收不到。Esc 走 Dropdown 的
   * onEscKeyDown 回调（见下方）。
   */
  useEffect(() => {
    if (!open) return

    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node | null
      if (!target) return
      if (triggerRef.current?.contains(target)) return
      // 浮层在 portal 里，用 closest 判断是否落在菜单内部
      if ((target as Element).closest?.('.semi-dropdown')) return
      setOpen(false)
    }

    document.addEventListener('mousedown', onMouseDown)
    return () => {
      document.removeEventListener('mousedown', onMouseDown)
    }
  }, [open])

  /** 选中任一项后先关菜单，再执行动作 */
  const run = (fn: (row: OpsUser) => Promise<void>) => {
    setOpen(false)
    void fn(row)
  }

  return (
    <Dropdown
      position="bottomRight"
      trigger="custom"
      visible={open}
      onVisibleChange={setOpen}
      onEscKeyDown={() => setOpen(false)}
      menu={[
        { node: 'item', name: '调积分', onClick: () => run(onAdjust) },
        {
          node: 'item',
          name: row.is_platform_admin ? '取消管理员' : '设为管理员',
          onClick: () => run(onToggleAdmin),
        },
        { node: 'divider' },
        {
          node: 'item',
          name: row.status === 'active' ? '封禁账号' : '解封账号',
          type: 'danger',
          onClick: () => run(onToggleStatus),
        },
        { node: 'item', name: '重置密码', onClick: () => run(onResetPassword) },
      ]}
    >
      {/* 包一层 span 拿稳定的 DOM 引用：Dropdown 会 cloneElement 子节点，
          直接在 Button 上挂 ref 会被覆盖 */}
      <span ref={triggerRef}>
        <Button size="small" theme="borderless" onClick={() => setOpen((v) => !v)}>
          更多
        </Button>
      </span>
    </Dropdown>
  )
}

/** 详情弹窗里的键值对 */
function DetailItem({ label, value }: { label: string; value: string }) {
  return (
    <div className={styles.detailItem}>
      <span className={styles.detailLabel}>{label}</span>
      <span className={styles.detailValue}>{value}</span>
    </div>
  )
}

// ==================== 兑换码 ====================

function RedeemTab({ token }: { token: string }) {
  const [rows, setRows] = useState<OpsRedemptionCode[]>([])
  const [loading, setLoading] = useState(true)
  const [batchFilter, setBatchFilter] = useState('')
  const [createOpen, setCreateOpen] = useState(false)
  const [busy, setBusy] = useState(false)

  const [form, setForm] = useState({
    credits: '100',
    count: '10',
    maxUses: '1',
    expiresAt: '',
    remark: '',
  })
  /** 刚生成的一批码，用于「复制全部」 */
  const [lastBatch, setLastBatch] = useState<{ batchId: string; codes: string[] } | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      setRows(await fetchRedemptionCodes(token, batchFilter || undefined))
    } catch (err) {
      Toast.error(err instanceof ApiError ? err.message : '加载失败')
    } finally {
      setLoading(false)
    }
  }, [token, batchFilter])

  useEffect(() => {
    void load()
  }, [load])

  const handleCreate = async () => {
    const credits = Number(form.credits)
    const count = Number(form.count)
    const maxUses = Number(form.maxUses)
    if (!Number.isFinite(credits) || credits <= 0) {
      Toast.warning('积分面值必须为正数')
      return
    }
    if (!Number.isInteger(count) || count < 1 || count > 1000) {
      Toast.warning('生成数量需在 1~1000 之间')
      return
    }
    if (!Number.isInteger(maxUses) || maxUses < 1) {
      Toast.warning('每张可用次数至少为 1')
      return
    }

    setBusy(true)
    try {
      const result = await createRedemptionCodes(token, {
        credits,
        count,
        max_uses: maxUses,
        ...(form.expiresAt ? { expires_at: new Date(form.expiresAt).toISOString() } : {}),
        ...(form.remark ? { remark: form.remark } : {}),
      })
      setLastBatch({ batchId: result.batch_id, codes: result.codes })
      Toast.success(`已生成 ${result.count} 张兑换码`)
      setCreateOpen(false)
      await load()
    } catch (err) {
      Toast.error(err instanceof ApiError ? err.message : '生成失败')
    } finally {
      setBusy(false)
    }
  }

  const copyCodes = async (codes: string[]) => {
    try {
      await navigator.clipboard.writeText(codes.join('\n'))
      Toast.success(`已复制 ${codes.length} 张兑换码`)
    } catch {
      Toast.error('复制失败，请手动选择文本')
    }
  }

  return (
    <>
      <Space spacing={8} wrap>
        <Input
          value={batchFilter}
          onChange={setBatchFilter}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void load()
          }}
          placeholder="按批次 ID 筛选（留空看全部）"
          size="small"
          style={{ width: 260 }}
        />
        <Button size="small" onClick={() => void load()}>
          筛选
        </Button>
        <Button size="small" theme="solid" type="primary" onClick={() => setCreateOpen(true)}>
          生成兑换码
        </Button>
        {lastBatch && (
          <Button size="small" theme="borderless" onClick={() => void copyCodes(lastBatch.codes)}>
            复制上一批（{lastBatch.codes.length} 张）
          </Button>
        )}
      </Space>

      {loading ? (
        <SectionCard>
          <LoadingBlock />
        </SectionCard>
      ) : (
        <SectionCard flush>
          <Table
            columns={[
              {
                title: '兑换码',
                dataIndex: 'code',
                width: 200,
                render: (v: string) => <span className={styles.mono}>{v}</span>,
              },
              {
                title: '面值',
                dataIndex: 'credits',
                width: 110,
                render: (v: number) => `${formatNumber(v)} 积分`,
              },
              {
                title: '使用情况',
                dataIndex: 'used_count',
                width: 120,
                render: (v: number, r: OpsRedemptionCode) => `${v} / ${r.max_uses}`,
              },
              {
                title: '批次',
                dataIndex: 'batch_id',
                width: 200,
                render: (v: string) => (
                  <Typography.Text type="tertiary" size="small">
                    {v}
                  </Typography.Text>
                ),
              },
              {
                title: '过期时间',
                dataIndex: 'expires_at',
                width: 160,
                render: (v: string | null) => (v ? v.replace('T', ' ').slice(0, 16) : '永久'),
              },
              {
                title: '备注',
                dataIndex: 'remark',
                width: 160,
                ellipsis: true,
                render: (v: string | null) => v || '—',
              },
              {
                title: '操作',
                width: 100,
                render: (_: unknown, r: OpsRedemptionCode) => (
                  <Button size="small" theme="borderless" onClick={() => void copyCodes([r.code])}>
                    复制
                  </Button>
                ),
              },
            ]}
            dataSource={rows}
            rowKey="id"
            pagination={false}
            size="small"
            /* 7 列在窄视口会被压成竖排单字，开横向滚动保证列宽 */
            scroll={{ x: 960 }}
            empty={<Typography.Text type="tertiary">还没有兑换码</Typography.Text>}
          />
        </SectionCard>
      )}

      <Modal
        title="生成兑换码"
        visible={createOpen}
        onCancel={() => setCreateOpen(false)}
        onOk={() => void handleCreate()}
        okText="生成"
        cancelText="取消"
        confirmLoading={busy}
        footer={null}
        width={480}
      >
        <div className={styles.form}>
          <Field label="每张面值（积分）">
            <Input value={form.credits} onChange={(v) => setForm({ ...form, credits: v })} size="small" />
          </Field>
          <Field label="生成数量（1~1000）">
            <Input value={form.count} onChange={(v) => setForm({ ...form, count: v })} size="small" />
          </Field>
          <Field label="每张可用次数">
            <Input
              value={form.maxUses}
              onChange={(v) => setForm({ ...form, maxUses: v })}
              size="small"
            />
          </Field>
          <Field label="过期时间（留空 = 永久）">
            <Input
              value={form.expiresAt}
              onChange={(v) => setForm({ ...form, expiresAt: v })}
              size="small"
              placeholder="2026-12-31 或留空"
            />
          </Field>
          <Field label="备注">
            <Input
              value={form.remark}
              onChange={(v) => setForm({ ...form, remark: v })}
              size="small"
              placeholder="例如：双十一活动"
            />
          </Field>
          <div className={styles.rowActions}>
            <Button theme="solid" type="primary" loading={busy} onClick={() => void handleCreate()}>
              确认生成
            </Button>
            <Button theme="borderless" onClick={() => setCreateOpen(false)}>
              取消
            </Button>
          </div>
        </div>
      </Modal>
    </>
  )
}

// ==================== 复用组件 ====================

function StatCard({ label, value }: { label: string; value: string }) {
  return (
    <div className={styles.card}>
      <div className={styles.cardLabel}>{label}</div>
      <div className={styles.cardValue}>{value}</div>
    </div>
  )
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className={styles.field}>
      <span className={styles.fieldLabel}>{label}</span>
      {children}
    </div>
  )
}

function formatNumber(value: number): string {
  return value.toLocaleString('zh-CN')
}
