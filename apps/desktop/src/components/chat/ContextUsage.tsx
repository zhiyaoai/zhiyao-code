/**
 * 上下文使用率指示器（输入区右下角）。
 *
 * 形态（参考 Trae）：一个百分比数字 + 细圆环，点击弹出气泡。
 * 气泡内容：
 * 1. 总量：X / 128K，百分比进度条
 * 2. 占用明细：系统提示 / 对话历史 / 工具结果 / 图片
 * 3. 本轮读取的文件（按 token 排序）
 * 4. 最近一次压缩记录
 * 5. 操作：立即压缩 + 设置（三个旋钮）
 *
 * 为什么分子用真实 usage 而不是估算：上游返回的 prompt_tokens 是精确值，
 * 估算只在首轮回复前做兜底。累计 token 不能当分子——那是账单不是油箱。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import {
  IconChevronDownStroked,
  IconSettingStroked,
  Switch,
  Select,
} from '@/semi'

import {
  KEEP_TAIL_OPTIONS,
  TOOL_RESULT_MODE_DESC,
  TOOL_RESULT_MODE_LABELS,
  useCompressionStore,
} from '@/stores/useCompressionStore'
import { useChatStore, type UiMessage } from '@/stores/useChatStore'
import type { ToolResultMode } from '@zywork/agent-core'

import styles from './ContextUsage.module.css'

/** 气泡宽度（与 css 的 .popover width 保持一致，定位时要用） */
const POPOVER_WIDTH = 300

/**
 * 气泡关闭时给 selector 返回的空数组。
 *
 * 必须是模块级常量：每次渲染新建 [] 会让 zustand 的 Object.is 比较
 * 永远为 false，等于没优化。
 */
const EMPTY_MESSAGES: UiMessage[] = []

/** 格式化 token 数：1200 → 1.2K，1200000 → 1.2M */
function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`
  return String(n)
}

/** 粗略估算一段文本的 token（中文 1 字 ≈ 1 token，英文 4 字符 ≈ 1 token） */
function roughTokens(text: string): number {
  if (!text) return 0
  const cjk = (text.match(/[\u4e00-\u9fa5]/g) ?? []).length
  return cjk + Math.ceil((text.length - cjk) / 4)
}

/** 一条消息的 token 估算（与 runtime 口径一致） */
function messageTokens(m: UiMessage): number {
  return roughTokens(m.content) + roughTokens(m.thinking ?? '')
}

/** 从消息里提取本轮读取过的文件及各自占用 */
function collectReadFiles(messages: UiMessage[]): Array<{ path: string; tokens: number }> {
  const map = new Map<string, number>()
  for (const m of messages) {
    for (const t of m.tools ?? []) {
      if (t.name !== 'read_file' && t.name !== 'read_image') continue
      let path = ''
      try {
        const parsed = JSON.parse(t.args) as { path?: string }
        path = parsed.path ?? ''
      } catch {
        continue
      }
      if (!path) continue
      const tokens = roughTokens(t.output ?? '')
      map.set(path, (map.get(path) ?? 0) + tokens)
    }
  }
  return [...map.entries()]
    .map(([path, tokens]) => ({ path, tokens }))
    .sort((a, b) => b.tokens - a.tokens)
}

/**
 * 占用明细分类。
 *
 * 用消息角色做粗分——精确到「系统提示 vs 工具 schema」需要 runtime
 * 上报分项，那是后续迭代的事；当前粒度足以回答「上下文被什么占着」。
 */
function breakdown(messages: UiMessage[], totalTokens: number) {
  let history = 0
  let tools = 0
  let images = 0
  for (const m of messages) {
    if (m.images?.length) images += m.images.length * 800
    if (m.role === 'user') history += messageTokens(m)
    else if (m.role === 'assistant') history += messageTokens(m)
  }
  for (const m of messages) {
    for (const t of m.tools ?? []) tools += roughTokens(t.output ?? '')
  }
  // 系统提示与工具 schema 无法从消息里看到，用「总量 - 已算出的部分」反推
  const known = history + tools + images
  const system = Math.max(0, totalTokens - known)
  return { system, history, tools, images }
}

export function ContextUsageIndicator() {
  const [open, setOpen] = useState(false)
  const [showSettings, setShowSettings] = useState(false)
  /** 气泡的 fixed 坐标（相对视口） */
  const [pos, setPos] = useState<{ left: number; bottom: number } | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const popoverRef = useRef<HTMLDivElement>(null)

  const contextUsage = useChatStore((s) => s.contextUsage)
  /*
   * messages 只在气泡打开时才订阅。
   *
   * zustand 的 selector 返回值用 Object.is 比较：关闭时恒返回同一个
   * EMPTY_MESSAGES 常量，流式输出每 delta 换掉 messages 数组引用也不会
   * 触发本组件重渲染。打开后返回真实数组，明细才有数据可算。
   */
  const messages = useChatStore((s) => (open ? s.messages : EMPTY_MESSAGES))
  const lastCompression = useChatStore((s) => s.lastCompression)
  const compactContext = useChatStore((s) => s.compactContext)

  /*
   * 计算气泡位置：贴触发器上沿、右对齐。
   *
   * 为什么不用 absolute：指示器在 .messages 滚动容器内，容器
   * overflow-y: auto 会把向上溢出的绝对定位元素裁掉（规范 §8.14）。
   */
  const placePopover = useCallback(() => {
    const el = triggerRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    setPos({
      left: rect.right - POPOVER_WIDTH,
      bottom: window.innerHeight - rect.top + 8,
    })
  }, [])

  const toggle = () => {
    if (open) {
      setOpen(false)
      setShowSettings(false)
      return
    }
    placePopover()
    setOpen(true)
  }

  // 点击外部关闭
  useEffect(() => {
    if (!open) return
    const onClick = (e: MouseEvent) => {
      const target = e.target as Node
      if (
        rootRef.current?.contains(target) ||
        popoverRef.current?.contains(target)
      ) {
        return
      }
      setOpen(false)
      setShowSettings(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false)
        setShowSettings(false)
      }
    }
    document.addEventListener('mousedown', onClick)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onClick)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  // 滚动 / 缩放时重新定位，避免气泡与触发器错位
  useEffect(() => {
    if (!open) return
    const reposition = () => placePopover()
    window.addEventListener('scroll', reposition, true)
    window.addEventListener('resize', reposition)
    return () => {
      window.removeEventListener('scroll', reposition, true)
      window.removeEventListener('resize', reposition)
    }
  }, [open, placePopover])

  const { tokens, window: win, source } = contextUsage
  const pct = win > 0 ? Math.min(100, Math.round((tokens / win) * 100)) : 0
  const level = pct >= 80 ? 'danger' : pct >= 50 ? 'warn' : 'normal'

  /*
   * 明细统计只在气泡打开时计算。
   *
   * 代价不小：breakdown 要遍历所有消息的所有工具结果并跑中文正则，
   * collectReadFiles 还要 JSON.parse 每个工具调用的 args。
   * 流式输出时本组件会跟着父组件重渲染（messages 引用每 delta 变一次），
   * 若每次都算，长会话下就是每秒几十次全量遍历——这是卡顿的第二个来源。
   *
   * 关闭时直接跳过，打开后按 messages 引用缓存。
   */
  const { parts, files } = useMemo(() => {
    if (!open) {
      return {
        parts: { system: 0, history: 0, tools: 0, images: 0 },
        files: [] as Array<{ path: string; tokens: number }>,
      }
    }
    return { parts: breakdown(messages, tokens), files: collectReadFiles(messages) }
  }, [open, messages, tokens])

  return (
    <div className={styles.root} ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        className={`${styles.trigger} ${styles[level]}`}
        title={`上下文占用 ${fmtTokens(tokens)} / ${fmtTokens(win)}（${pct}%）`}
        aria-label="上下文使用率"
        aria-expanded={open}
        onClick={toggle}
      >
        <span
          className={styles.ring}
          style={{
            background: `conic-gradient(var(--ring-color) ${pct * 3.6}deg, var(--ring-track) 0)`,
          }}
        >
          <span className={styles.ringInner} />
        </span>
        <span className={styles.pct}>{pct}%</span>
      </button>
      {open && pos && (
        <div
          ref={popoverRef}
          className={styles.popover}
          role="dialog"
          aria-label="上下文详情"
          style={{ left: pos.left, bottom: pos.bottom }}
        >
          <div className={styles.head}>
            <span className={styles.headTitle}>上下文使用率</span>
            <span className={styles.headMeta}>
              {fmtTokens(tokens)} / {fmtTokens(win)}
            </span>
          </div>

          <div className={styles.barTrack}>
            <div
              className={`${styles.barFill} ${styles[level]}`}
              style={{ width: `${pct}%` }}
            />
          </div>
          {source === 'estimate' && (
            <div className={styles.hint}>当前为首轮估算值，对话一轮后切换为精确值</div>
          )}

          <div className={styles.section}>
            <div className={styles.sectionTitle}>占用明细</div>
            <Row label="系统提示 + 工具定义" value={fmtTokens(parts.system)} />
            <Row label="对话历史" value={fmtTokens(parts.history)} />
            <Row label="工具结果" value={fmtTokens(parts.tools)} />
            <Row label="图片" value={fmtTokens(parts.images)} />
          </div>

          {files.length > 0 && (
            <div className={styles.section}>
              <div className={styles.sectionTitle}>本轮读取的文件</div>
              {files.slice(0, 6).map((f) => (
                <Row key={f.path} label={f.path} value={fmtTokens(f.tokens)} mono />
              ))}
              {files.length > 6 && (
                <div className={styles.more}>还有 {files.length - 6} 个文件…</div>
              )}
            </div>
          )}

          <div className={styles.section}>
            <div className={styles.sectionTitle}>压缩记录</div>
            {lastCompression ? (
              <div className={styles.compressInfo}>
                {lastCompression.reason === 'auto' ? '自动压缩' : '手动压缩'}：
                丢弃 {lastCompression.droppedCount} 条，{' '}
                {fmtTokens(lastCompression.beforeTokens)} →{' '}
                {fmtTokens(lastCompression.afterTokens)}
              </div>
            ) : (
              <div className={styles.compressInfo}>未触发压缩</div>
            )}
          </div>

          {showSettings && <CompressionSettings />}

          <div className={styles.actions}>
            <button
              type="button"
              className={styles.primaryBtn}
              onClick={() => {
                compactContext()
                setOpen(false)
              }}
            >
              立即压缩
            </button>
            <button
              type="button"
              className={styles.iconBtn}
              title="压缩设置"
              aria-label="压缩设置"
              aria-expanded={showSettings}
              onClick={() => setShowSettings((v) => !v)}
            >
              <IconSettingStroked size="small" />
              <IconChevronDownStroked
                size="extra-small"
                className={showSettings ? styles.chevronOpen : undefined}
              />
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

/** 明细行：左标签右数值 */
function Row({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className={styles.row}>
      <span className={styles.rowLabel} title={label}>
        {label}
      </span>
      <span className={`${styles.rowValue} ${mono ? styles.mono : ''}`}>{value}</span>
    </div>
  )
}

/** 压缩设置：三个旋钮 */
function CompressionSettings() {
  const { keepTail, toolResults, keepImages, setKeepTail, setToolResults, setKeepImages } =
    useCompressionStore()

  return (
    <div className={styles.settings}>
      <div className={styles.sectionTitle}>压缩保留设置</div>

      <div className={styles.settingRow}>
        <span className={styles.settingLabel}>保留最近对话</span>
        <Select<string>
          size="small"
          value={String(keepTail)}
          onChange={(v) => {
            const raw = Array.isArray(v) ? v[0] : v
            const n = Number(raw)
            if (Number.isFinite(n)) setKeepTail(n)
          }}
          optionList={KEEP_TAIL_OPTIONS.map((n) => ({ value: String(n), label: `${n} 条` }))}
          style={{ width: 96 }}
        />
      </div>

      <div className={styles.settingRow}>
        <span className={styles.settingLabel}>工具结果</span>
        <Select<string>
          size="small"
          value={toolResults}
          onChange={(v) => {
            const mode = (Array.isArray(v) ? v[0] : v) as ToolResultMode
            if (mode) setToolResults(mode)
          }}
          optionList={(
            Object.keys(TOOL_RESULT_MODE_LABELS) as ToolResultMode[]
          ).map((k) => ({ value: k, label: TOOL_RESULT_MODE_LABELS[k] }))}
          style={{ width: 128 }}
        />
      </div>
      <div className={styles.settingDesc}>{TOOL_RESULT_MODE_DESC[toolResults]}</div>

      <div className={styles.settingRow}>
        <span className={styles.settingLabel}>保留图片</span>
        <Switch
          size="small"
          checked={keepImages}
          onChange={(v) => setKeepImages(Boolean(v))}
        />
      </div>

      <div className={styles.settingsNote}>
        任务目标、待办清单、文件变更记录始终保留
      </div>
    </div>
  )
}
