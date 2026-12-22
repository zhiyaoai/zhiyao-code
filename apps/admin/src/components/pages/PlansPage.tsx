/**
 * 订阅套餐页（用户视角的购买页）。
 *
 * 与「平台运营 → 套餐管理」的分工：
 * - 那一页是**运营**的表格 CRUD（编码/价格/积分/上下架），低频配置
 * - 本页是**用户**的购买页：当前套餐、订阅卡、支付区，是 C 端转化路径的终点
 *
 * 为什么单独成页而不是留在个人中心的弹窗里：
 * 1. 弹窗宽度 720px 塞 4 张卡会挤成一列，参考图是横向 4 列
 * 2. 购买是需要「看清权益再决定」的动作，弹窗无法承载对比
 * 3. 支付区（金额 + 渠道 + 协议）在弹窗里会被折叠到看不见
 *
 * 布局对齐参考图：
 *   当前套餐（一条横幅）
 *   → 订阅计划（4 张卡，横排，可选中）
 *   → 支付区（选中卡后出现）
 *
 * **支付区的能力边界**：后端 `build_pay_params` 目前返回的是
 * 签名骨架（`prepay_payload` / `biz_content`），还没有真正调用
 * 统一下单接口拿 `code_url`，所以渲染不出二维码。这里按实情处理：
 * - 沙箱模式：给出「模拟支付成功」按钮，走 `/sandbox-pay`
 * - 真实渠道：明确提示「需服务端完成下单」，不假装有二维码
 */

import { useCallback, useEffect, useState } from 'react'

import { LoadingBlock, Page, PageHeader, SectionCard } from '@/components/PageShell'
import {
  ApiError,
  createOrder,
  fetchAccountOverview,
  fetchPlans,
  sandboxPay,
  type AccountOverview,
  type ClientPlan,
} from '@/lib/apiClient'
import { Button, Tag, Toast, Typography } from '@/semi'
import { useAuthStore } from '@/stores/useAuthStore'

import styles from './PlansPage.module.css'

/** 计费周期 → 中文单位 */
function periodUnit(period: string): string {
  if (period === 'year') return '年'
  if (period === 'once') return '次'
  return '月'
}

/** 分 → 元，整数不显示小数（¥49 而不是 ¥49.00） */
function yuan(cents: number): string {
  const value = cents / 100
  return Number.isInteger(value) ? String(value) : value.toFixed(2)
}

export function PlansPage() {
  const token = useAuthStore((s) => s.token)

  const [plans, setPlans] = useState<ClientPlan[]>([])
  const [overview, setOverview] = useState<AccountOverview | null>(null)
  const [loading, setLoading] = useState(true)

  /** 当前选中的套餐 id；默认选第一个付费套餐 */
  const [selectedId, setSelectedId] = useState<number | null>(null)
  const [paying, setPaying] = useState(false)
  /** 下单后拿到的支付参数（用于区分沙箱 / 真实渠道） */
  const [pending, setPending] = useState<{
    orderNo: string
    provider: string
    amountCents: number
  } | null>(null)

  const load = useCallback(async () => {
    if (!token) return
    setLoading(true)
    try {
      const [planList, ov] = await Promise.all([fetchPlans(), fetchAccountOverview(token)])
      setPlans(planList)
      setOverview(ov)
      // 默认选中第一个付费套餐；全是免费套餐时不选
      const firstPaid = planList.find((p) => p.price_cents > 0)
      setSelectedId((prev) => prev ?? firstPaid?.id ?? null)
    } catch (err) {
      Toast.error(err instanceof ApiError ? err.message : '加载套餐失败')
    } finally {
      setLoading(false)
    }
  }, [token])

  useEffect(() => {
    void load()
  }, [load])

  const selected = plans.find((p) => p.id === selectedId) ?? null
  const currentPlanId = overview?.subscription?.plan_id ?? null

  const handlePay = async () => {
    if (!token || !selected) return
    setPaying(true)
    try {
      const result = await createOrder(token, selected.id)
      setPending({
        orderNo: result.order.order_no,
        provider: result.pay.provider,
        amountCents: result.pay.amount_cents,
      })

      /*
       * 沙箱渠道直接模拟支付成功——这是后端既有的行为约定
       * （未配置真实渠道时 build_pay_params 返回 provider='sandbox'）。
       * 真实渠道则停在支付区，由用户去渠道完成付款。
       */
      if (result.pay.provider === 'sandbox') {
        await sandboxPay(token, result.order.order_no)
        Toast.success('沙箱支付成功，积分已到账')
        setPending(null)
        await load()
      }
    } catch (err) {
      Toast.error(err instanceof ApiError ? err.message : '下单失败')
    } finally {
      setPaying(false)
    }
  }

  if (loading) {
    return (
      <Page>
        <LoadingBlock minHeight={320} />
      </Page>
    )
  }

  return (
    <Page>
      <PageHeader title="订阅套餐" description="选择适合你的积分额度，随时可升级" />

      {/* ---------- 当前套餐 ---------- */}
      <SectionCard title="当前套餐">
        <div className={styles.currentRow}>
          <div className={styles.currentMain}>
            <span className={styles.currentName}>
              {overview?.subscription?.plan_name ?? '免费'}
            </span>
            <Typography.Text type="secondary" size="small">
              {overview?.subscription
                ? `有效期至 ${overview.subscription.period_end.slice(0, 10)}${
                    overview.subscription.cancel_at_period_end ? '（到期不续订）' : ''
                  }`
                : '当前使用免费额度，升级后立即获得更多积分'}
            </Typography.Text>
          </div>
          <div className={styles.currentBalance}>
            <span className={styles.balanceLabel}>积分余额</span>
            <span className={styles.balanceValue}>
              {(overview?.balance ?? 0).toLocaleString('zh-CN')}
            </span>
          </div>
        </div>
      </SectionCard>

      {/* ---------- 订阅计划 ---------- */}
      <SectionCard title="订阅计划">
        <div className={styles.planGrid}>
          {plans.map((plan) => {
            const isCurrent = plan.id === currentPlanId
            const isSelected = plan.id === selectedId
            const badge = plan.features.badge
            const original = plan.features.original_price_cents

            return (
              <button
                key={plan.id}
                type="button"
                className={`${styles.planCard} ${isSelected ? styles.planCardActive : ''}`}
                aria-pressed={isSelected}
                onClick={() => {
                  setSelectedId(plan.id)
                  // 换套餐时清掉上一单的支付态，避免金额与选中项不一致
                  setPending(null)
                }}
              >
                <div className={styles.planHead}>
                  <span className={styles.planName}>{plan.name}</span>
                  {badge && (
                    <Tag size="small" color="green" className={styles.planBadge}>
                      {badge}
                    </Tag>
                  )}
                </div>

                <div className={styles.planPriceRow}>
                  <span className={styles.planPrice}>
                    <span className={styles.planCurrency}>¥</span>
                    {yuan(plan.price_cents)}
                  </span>
                  <span className={styles.planPeriod}>
                    /{periodUnit(plan.period)}
                  </span>
                  {/* 划线原价：只有配了且高于现价时才展示 */}
                  {original > plan.price_cents && (
                    <span className={styles.planOriginal}>¥{yuan(original)}</span>
                  )}
                </div>

                {/*
                  权益清单。旧套餐没有 highlights（历史数据只有 desc），
                  此时降级为显示 desc + 积分额度，不显示空列表。
                */}
                <ul className={styles.planHighlights}>
                  {plan.features.highlights.length > 0 ? (
                    plan.features.highlights.map((item) => (
                      <li
                        key={item.text}
                        className={`${styles.planHighlight} ${
                          item.emphasis ? styles.planHighlightEmphasis : ''
                        }`}
                      >
                        <span className={styles.highlightDot} aria-hidden="true" />
                        {item.text}
                      </li>
                    ))
                  ) : (
                    <>
                      <li className={`${styles.planHighlight} ${styles.planHighlightEmphasis}`}>
                        <span className={styles.highlightDot} aria-hidden="true" />
                        {plan.quota_credits.toLocaleString('zh-CN')} 积分
                      </li>
                      {plan.features.desc && (
                        <li className={styles.planHighlight}>
                          <span className={styles.highlightDot} aria-hidden="true" />
                          {plan.features.desc}
                        </li>
                      )}
                    </>
                  )}
                </ul>

                <div className={styles.planAction}>
                  {isCurrent ? (
                    <Tag size="small" color="blue">
                      当前套餐
                    </Tag>
                  ) : (
                    <span className={styles.planSelectHint}>
                      {isSelected ? '已选择' : '点击选择'}
                    </span>
                  )}
                </div>
              </button>
            )
          })}
        </div>
      </SectionCard>

      {/* ---------- 支付区：选中且不是当前套餐时出现 ---------- */}
      {selected && selected.id !== currentPlanId && (
        <SectionCard title="确认支付">
          <div className={styles.payRow}>
            <div className={styles.paySummary}>
              <span className={styles.payPlanName}>{selected.name}</span>
              <span className={styles.payAmount}>
                ¥{yuan(selected.price_cents)}
                <span className={styles.payPeriod}>/{periodUnit(selected.period)}</span>
              </span>
              <Typography.Text type="secondary" size="small">
                支付成功后立即到账 {selected.quota_credits.toLocaleString('zh-CN')} 积分
              </Typography.Text>
            </div>

            <div className={styles.payAction}>
              {pending ? (
                /*
                 * 真实渠道：后端只返回签名骨架，还没有 code_url，
                 * 所以这里如实说明「需服务端完成下单」，不画假二维码。
                 */
                <div className={styles.payPending}>
                  <Typography.Text type="warning" size="small">
                    订单 {pending.orderNo} 已创建（{pending.provider}）。
                    当前服务端尚未对接统一下单接口，无法生成支付二维码。
                  </Typography.Text>
                  <Button size="small" onClick={() => setPending(null)}>
                    重新选择
                  </Button>
                </div>
              ) : (
                <Button
                  theme="solid"
                  type="primary"
                  loading={paying}
                  onClick={() => void handlePay()}
                >
                  立即支付
                </Button>
              )}
            </div>
          </div>

          <Typography.Text type="tertiary" size="small" className={styles.payNotice}>
            未配置真实支付渠道时走沙箱通道：点击支付会直接模拟成功，不产生真实扣款。
          </Typography.Text>
        </SectionCard>
      )}
    </Page>
  )
}
