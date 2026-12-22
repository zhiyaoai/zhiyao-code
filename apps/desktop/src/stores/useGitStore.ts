/**
 * Git 状态（项目级，供状态栏与活动栏徽标共用）。
 *
 * 为什么单独抽 store：状态栏和活动栏都需要「分支 / 变更文件数」，
 * 各自 useEffect 轮询会打两次 IPC，且两处数字可能不同步。
 * 这里做单点拉取 + 单点缓存，两个消费方订阅同一份状态。
 *
 * 刷新时机：项目切换、窗口重新聚焦（覆盖「外部工具或 AI 改了文件」）。
 */

import { create } from 'zustand'

import type { GitStatusResult } from '../../shared/ipc.js'

interface GitState {
  status: GitStatusResult | null
  /** 正在拉取（避免并发重复请求） */
  loading: boolean
  refresh: (root: string | null) => Promise<void>
}

/** 并发保护：同一时刻只跑一个请求 */
let inflight: Promise<void> | null = null

export const useGitStore = create<GitState>()((set) => ({
  status: null,
  loading: false,

  refresh: async (root) => {
    const api = window.desktopAPI?.git
    if (!api || !root) {
      set({ status: null, loading: false })
      return
    }
    if (inflight) return inflight

    set({ loading: true })
    inflight = (async () => {
      try {
        const result = await api.status({ root })
        set({ status: result.ok ? result.data : null })
      } finally {
        set({ loading: false })
        inflight = null
      }
    })()
    return inflight
  },
}))
