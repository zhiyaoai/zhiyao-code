/**
 * 会话历史面板。
 *
 * 数据来源：**本地存储为主**，服务端会话列表用于补齐标题。
 *
 * 为什么以本地为准：
 * - 消息内容只在本地（服务端不存）
 * - BYOK（自定义模型直连）会话根本不经过服务端，只存在于本地
 * 服务端列表只提供「平台模型会话的标题与轮次」，本地缺标题时用它补。
 */

import { useCallback, useEffect, useState } from 'react'

import { Empty, IconHistory, IconRefresh, Spin, Typography } from '@/semi'
import { ApiError, fetchConversations } from '@/lib/apiClient'
import { useAuthStore } from '@/stores/useAuthStore'
import { useChatStore } from '@/stores/useChatStore'

import styles from './ConversationList.module.css'

/** 列表项：统一本地与服务端的形态 */
interface ListItem {
  key: string
  title: string
  /** 轮次或消息数，用于展示 */
  count: number
  /** 时间戳（毫秒） */
  time: number
}

/** 相对时间：今天显示时分，更早显示月日 */
function formatTime(time: number): string {
  if (!time) return ''
  const date = new Date(time)
  if (Number.isNaN(date.getTime())) return ''

  const now = new Date()
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()

  if (sameDay) {
    return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
  }
  return `${date.getMonth() + 1}/${date.getDate()}`
}

export function ConversationList({ onClose }: { onClose: () => void }) {
  const token = useAuthStore((s) => s.token)
  const currentKey = useChatStore((s) => s.conversationKey)
  const running = useChatStore((s) => s.running)
  const loadConversation = useChatStore((s) => s.loadConversation)

  const [items, setItems] = useState<ListItem[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      // 本地会话（含 BYOK）是主体
      const api = window.desktopAPI?.chatStore
      const localRes = api ? await api.list() : null
      const local = localRes?.ok ? localRes.data : []

      // 服务端列表仅用于补齐标题（本地 title 为空时）
      let serverTitles = new Map<string, string>()
      let serverCounts = new Map<string, number>()
      if (token) {
        try {
          const list = await fetchConversations(token)
          serverTitles = new Map(list.map((c) => [`s_${c.id}`, c.title]))
          serverCounts = new Map(list.map((c) => [`s_${c.id}`, c.message_count]))
        } catch (err) {
          // 服务端不可用不影响本地会话展示
          if (!(err instanceof ApiError)) throw err
        }
      }

      const merged: ListItem[] = local.map((c) => ({
        key: c.key,
        title: c.title || serverTitles.get(c.key) || '未命名会话',
        count: serverCounts.get(c.key) ?? Math.ceil(c.messageCount / 2),
        time: c.updatedAt,
      }))

      setItems(merged.sort((a, b) => b.time - a.time))
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '加载会话失败')
    } finally {
      setLoading(false)
    }
  }, [token])

  useEffect(() => {
    void load()
  }, [load])

  const handlePick = async (key: string) => {
    await loadConversation(key)
    onClose()
  }

  return (
    <div className={styles.panel}>
      <div className={styles.header}>
        <span className={styles.title}>
          <IconHistory size="small" />
          历史会话
        </span>
        <button
          type="button"
          className={styles.iconButton}
          title="刷新"
          aria-label="刷新"
          onClick={() => void load()}
          disabled={loading}
        >
          <IconRefresh size="small" />
        </button>
      </div>

      <div className={styles.body}>
        {loading && (
          <div className={styles.center}>
            <Spin size="small" />
          </div>
        )}

        {!loading && error && <div className={styles.error}>{error}</div>}

        {!loading && !error && items.length === 0 && (
          <div className={styles.center}>
            <Empty title="还没有历史会话" description="发送第一条消息后会自动保存" />
          </div>
        )}

        {!loading &&
          !error &&
          items.map((item) => (
            <button
              key={item.key}
              type="button"
              className={`${styles.item} ${item.key === currentKey ? styles.itemActive : ''}`}
              onClick={() => void handlePick(item.key)}
              disabled={running}
              title={running ? 'AI 执行中，暂不能切换会话' : item.title}
            >
              <span className={styles.itemTitle}>{item.title}</span>
              <span className={styles.itemMeta}>
                {item.count} 轮 · {formatTime(item.time)}
              </span>
            </button>
          ))}
      </div>

      {running && (
        <div className={styles.footer}>
          <Typography.Text size="small" type="tertiary">
            执行中无法切换会话
          </Typography.Text>
        </div>
      )}
    </div>
  )
}
