/**
 * Key 健康看板。
 *
 * 展示每个 Key 的熔断状态、调用成功率、冷却剩余时间。
 */

import { useCallback, useEffect, useState } from 'react'

import { EmptyBlock, LoadingBlock, Page, PageHeader, SectionCard } from '@/components/PageShell'
import {
  ApiError,
  fetchKeyHealth,
  fetchModels,
  resetKeyCooldown,
  type AdminModel,
  type KeyHealth,
} from '@/lib/apiClient'
import { Button, Table, Tag, Toast, Typography } from '@/semi'
import { useAuthStore } from '@/stores/useAuthStore'

import styles from './KeysPage.module.css'

export function KeysPage() {
  const token = useAuthStore((s) => s.token)

  const [items, setItems] = useState<KeyHealth[]>([])
  const [models, setModels] = useState<AdminModel[]>([])
  const [loading, setLoading] = useState(true)

  const load = useCallback(async () => {
    if (!token) return
    setLoading(true)
    try {
      const [health, modelList] = await Promise.all([fetchKeyHealth(token), fetchModels(token)])
      setItems(health)
      setModels(modelList)
    } catch (err) {
      Toast.error(err instanceof ApiError ? err.message : '加载失败')
    } finally {
      setLoading(false)
    }
  }, [token])

  useEffect(() => {
    void load()
  }, [load])

  const handleReset = async (keyId: number) => {
    if (!token) return
    try {
      await resetKeyCooldown(token, keyId)
      Toast.success('已解除熔断')
      await load()
    } catch (err) {
      Toast.error(err instanceof ApiError ? err.message : '操作失败')
    }
  }

  const modelName = (id: number) => models.find((m) => m.id === id)?.name ?? `模型 ${id}`

  const columns = [
    {
      title: '模型',
      dataIndex: 'model_config_id',
      render: (id: number) => modelName(id),
    },
    {
      title: 'Key',
      dataIndex: 'key_hint',
      render: (hint: string) => <span className={styles.mono}>••••••••{hint}</span>,
    },
    {
      title: '可用性',
      dataIndex: 'available',
      width: 110,
      render: (available: boolean, r: KeyHealth) =>
        available ? (
          <Tag size="small" color="green">
            正常
          </Tag>
        ) : (
          <Tag size="small" color="red">
            冷却 {Math.ceil(r.cooldown_remaining)}s
          </Tag>
        ),
    },
    {
      title: '成功率',
      dataIndex: 'success_rate',
      width: 100,
      render: (rate: number | null) =>
        rate === null ? (
          <span className={styles.muted}>—</span>
        ) : (
          <span className={rate >= 0.95 ? styles.good : rate >= 0.8 ? styles.warn : styles.bad}>
            {(rate * 100).toFixed(1)}%
          </span>
        ),
    },
    {
      title: '调用次数',
      dataIndex: 'total_calls',
      width: 100,
    },
    {
      title: '失败计数',
      dataIndex: 'fail_count',
      width: 100,
      render: (count: number) =>
        count > 0 ? (
          <Tag size="small" color="orange">
            {count}
          </Tag>
        ) : (
          <span className={styles.muted}>0</span>
        ),
    },
    {
      title: '操作',
      width: 110,
      render: (_: unknown, r: KeyHealth) => (
        <Button size="small" theme="borderless" onClick={() => void handleReset(r.id)}>
          解除熔断
        </Button>
      ),
    },
  ]

  return (
    <Page>
      <PageHeader
        title="Key 健康"
        description="调用成功率、熔断状态与冷却时间"
        extra={
          <Button size="small" onClick={() => void load()}>
            刷新
          </Button>
        }
      />

      <SectionCard flush>
        {loading ? (
          <LoadingBlock />
        ) : items.length === 0 ? (
          <EmptyBlock title="还没有配置 Key" description="在模型配置页为模型添加 API Key" />
        ) : (
          <Table
            columns={columns}
            dataSource={items}
            rowKey="id"
            pagination={false}
            size="small"
          />
        )}
      </SectionCard>

      <Typography.Text type="tertiary" size="small">
        说明：连续 4xx 错误 3 次触发熔断，冷却时间按 60s → 120s → 300s 递进。
        5xx 与超时不熔断（视为上游临时故障）。
      </Typography.Text>
    </Page>
  )
}
