/**
 * Checkpoint 快照。
 *
 * 目的：AI 批量修改代码后，用户可一键回滚到修改前的状态。
 *
 * 设计取舍：
 * - 快照存内存（Map），不做磁盘持久化 —— 一次会话内的回滚足够，
 *   持久化会让「回滚」语义变模糊（重启后该回滚到哪个版本？）
 * - 每个 checkpoint 记录被修改文件的旧内容，回滚时整体恢复
 * - 上限 50 个，超出丢弃最旧的，避免内存无限增长
 */

import { create } from 'zustand'

/** 单个文件的旧内容 */
export interface FileSnapshot {
  path: string
  /** 修改前的内容；null 表示文件原本不存在（新建） */
  content: string | null
}

/** 一次 checkpoint */
export interface Checkpoint {
  id: string
  /** 展示名，如「AI 修改 3 个文件」 */
  label: string
  createdAt: number
  files: FileSnapshot[]
}

/** 最多保留的 checkpoint 数量 */
const MAX_CHECKPOINTS = 50

interface CheckpointState {
  checkpoints: Checkpoint[]
  /** 当前正在查看 diff 的 checkpoint（null 表示不在审阅态） */
  reviewingId: string | null

  /** 创建快照，返回 id */
  create: (label: string, files: FileSnapshot[]) => string
  /** 获取快照 */
  get: (id: string) => Checkpoint | undefined
  /** 丢弃快照（回滚完成后调用） */
  discard: (id: string) => void
  /** 开始审阅 */
  startReview: (id: string) => void
  /** 结束审阅 */
  endReview: () => void
  /** 清空全部 */
  clear: () => void
}

let seq = 0

export const useCheckpointStore = create<CheckpointState>()((set, get) => ({
  checkpoints: [],
  reviewingId: null,

  create: (label, files) => {
    const id = `ckpt-${Date.now()}-${seq++}`
    const checkpoint: Checkpoint = {
      id,
      label,
      createdAt: Date.now(),
      files,
    }

    set((state) => {
      const next = [...state.checkpoints, checkpoint]
      // 超出上限时丢弃最旧的
      return {
        checkpoints: next.length > MAX_CHECKPOINTS ? next.slice(-MAX_CHECKPOINTS) : next,
      }
    })

    return id
  },

  get: (id) => get().checkpoints.find((c) => c.id === id),

  discard: (id) =>
    set((state) => ({
      checkpoints: state.checkpoints.filter((c) => c.id !== id),
      reviewingId: state.reviewingId === id ? null : state.reviewingId,
    })),

  startReview: (id) => set({ reviewingId: id }),

  endReview: () => set({ reviewingId: null }),

  clear: () => set({ checkpoints: [], reviewingId: null }),
}))
