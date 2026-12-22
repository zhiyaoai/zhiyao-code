/**
 * 审计日志页。
 *
 * 敏感操作留痕：改配置、删 Key、改成员等。
 */

import { useCallback, useEffect, useState } from 'react'

import { EmptyBlock, LoadingBlock, Page, PageHeader, SectionCard } from '@/components/PageShell'
import { ApiError, fetchAuditLogs, type AuditLogItem } from '@/lib/apiClient'
import { Button, Table, Tag, Toast } from '@/semi'
import { useAuthStore } from '@/stores/useAuthStore'

import styles from './AuditPage.module.css'

export function AuditPage() {
  const token = useAuthStore((s) => s.token)

  const [items, setItems] = useState<AuditLogItem[]>([])
  const [loading, setLoading] = useState(true)

  const load = useCallback(async () => {
    if (!token) return
    setLoading(true)
    try {
      setItems(await fetchAuditLogs(token, 200))
    } catch (err) {
      Toast.error(err instanceof ApiError ? err.message : '加载失败')
    } finally {
      setLoading(false)
    }
  }, [token])

  useEffect(() => {
    void load()
  }, [load])

  const columns = [
    {
      title: '时间',
      dataIndex: 'created_at',
      width: 170,
      render: (v: string) => (
        <span className={styles.mono}>{v.replace('T', ' ').slice(0, 19)}</span>
      ),
    },
    {
      title: '操作',
      dataIndex: 'action_label',
      render: (label: string) => <Tag size="small">{label}</Tag>,
    },
    {
      title: '对象',
      width: 200,
      render: (_: unknown, r: AuditLogItem) =>
        r.target_type ? (
          <span className={styles.mono}>
            {r.target_type}
            {r.target_id ? `#${r.target_id}` : ''}
          </span>
        ) : (
          <span className={styles.muted}>—</span>
        ),
    },
    {
      title: '操作人',
      dataIndex: 'user_id',
      width: 100,
      render: (id: number | null) => (id ? `#${id}` : '—'),
    },
    {
      title: '结果',
      dataIndex: 'result',
      width: 90,
      render: (result: string) => (
        <Tag size="small" color={result === 'success' ? 'green' : 'red'}>
          {result === 'success' ? '成功' : '失败'}
        </Tag>
      ),
    },
    {
      title: 'IP',
      dataIndex: 'ip',
      width: 140,
      render: (ip: string | null) => <span className={styles.mono}>{ip ?? '—'}</span>,
    },
  ]

  return (
    <Page>
      <PageHeader
        title="审计日志"
        description="记录所有敏感操作的执行人、时间与结果"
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
          <EmptyBlock title="暂无审计记录" description="执行敏感操作后会自动记录" />
        ) : (
          <Table
            columns={columns}
            dataSource={items}
            rowKey="id"
            pagination={{ pageSize: 20 }}
            size="small"
          />
        )}
      </SectionCard>
    </Page>
  )
}
