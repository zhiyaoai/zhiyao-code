/**
 * 上下文压缩偏好。
 *
 * 三个旋钮（对应「立即压缩」气泡里的设置面板）：
 * - keepTail：保留最近多少条消息的全量原文
 * - toolResults：工具结果的处理方式
 * - keepImages：是否保留图片附件
 *
 * 任务骨架（系统提示、首条 user 目标、todo 清单、文件变更清单）**始终保留**，
 * 不做成开关——它们丢了 AI 就不知道要做什么、做到哪，必然重做一遍。
 *
 * 自动压缩（超窗）与手动压缩（用户点「立即压缩」）共用这套设置。
 */

import { create } from 'zustand'
import { persist } from 'zustand/middleware'

import type { CompressionPrefs, ToolResultMode } from '@zhiyao/agent-core'

interface CompressionState extends CompressionPrefs {
  /** 保留最近多少条消息（约 3~4 轮 ReAct） */
  keepTail: number
  /** 工具结果处理方式 */
  toolResults: ToolResultMode
  /** 是否保留图片 */
  keepImages: boolean
  setKeepTail: (n: number) => void
  setToolResults: (mode: ToolResultMode) => void
  setKeepImages: (keep: boolean) => void
}

export const TOOL_RESULT_MODE_LABELS: Record<ToolResultMode, string> = {
  'keep-recent': '保留最近的',
  'summary-only': '只留一行摘要',
  'drop-all': '全部清除',
}

export const TOOL_RESULT_MODE_DESC: Record<ToolResultMode, string> = {
  'keep-recent': '工具输出原文保留，只丢弃更早的对话（最保守）',
  'summary-only': '每条工具结果压成一行「N 行 / N 字符」，正文不进上下文',
  'drop-all': '工具结果正文全部清除，最省空间（可能影响 AI 回忆细节）',
}

/** keepTail 的可选档位（条数太少会让 AI 失忆，太多又压不下来） */
export const KEEP_TAIL_OPTIONS = [6, 8, 12, 16, 20] as const

export const useCompressionStore = create<CompressionState>()(
  persist(
    (set) => ({
      // 默认值对齐旧版验证过的 TAIL_KEEP = 12（约 3~4 轮 ReAct）
      keepTail: 12,
      toolResults: 'keep-recent',
      keepImages: true,
      setKeepTail: (n) => set({ keepTail: n }),
      setToolResults: (mode) => set({ toolResults: mode }),
      setKeepImages: (keep) => set({ keepImages: keep }),
    }),
    {
      name: 'zhiyao:compression',
      // 只持久化三个旋钮，不持久化 setter
      partialize: (s) => ({
        keepTail: s.keepTail,
        toolResults: s.toolResults,
        keepImages: s.keepImages,
      }),
    },
  ),
)
