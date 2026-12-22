/**
 * 审批偏好设置。
 *
 * 三档（对应 docs/01-PRD.md §4.1 命令审批）：
 * - manual：所有写操作都需确认（最安全，默认）
 * - auto：仅高危操作需确认（读操作与低风险命令放行）
 * - full：完全自动，不打断（适合信任场景）
 */

import { create } from 'zustand'
import { persist } from 'zustand/middleware'

import type { ApprovalMode } from '@zywork/agent-core'

interface ApprovalState {
  mode: ApprovalMode
  setMode: (mode: ApprovalMode) => void
}

export const APPROVAL_MODE_LABELS: Record<ApprovalMode, string> = {
  manual: '手动确认',
  auto: '自动放行',
  full: '完全自动',
}

export const APPROVAL_MODE_DESC: Record<ApprovalMode, string> = {
  manual: '所有写文件与命令执行都需你确认',
  auto: '读操作与低风险命令自动放行，高危操作需确认',
  full: '全部自动执行，不打断（请确保信任当前项目）',
}

export const useApprovalStore = create<ApprovalState>()(
  persist(
    (set) => ({
      // 默认 manual：安全优先
      mode: 'manual',
      setMode: (mode) => set({ mode }),
    }),
    { name: 'zywork:approval' },
  ),
)
