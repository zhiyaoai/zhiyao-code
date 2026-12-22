/**
 * 自绘线性图标。
 *
 * 为什么需要自绘：Semi 的部分图标只有实心版（IconGit / IconFile /
 * IconPuzzle / IconInfoCircle / IconExport），而整个桌面端约定只用
 * 线性图标。混用会出现「有的图标是实心块、有的是一根线」的割裂感。
 *
 * 统一规格（与 Semi 的 *Stroked 变体对齐，保证并排时不突兀）：
 * - 24×24 画布，内容留 2px 内边距
 * - stroke-width 1.5，linecap / linejoin 均为 round
 * - 只用 currentColor，颜色由外层 CSS 决定
 *
 * 组件签名与 Semi 图标一致（size / style / className），
 * 因此可以和无缝替换，调用方不需要改用法。
 */

import type { CSSProperties } from 'react'

/** 与 Semi 图标一致的尺寸档位 */
type IconSize = 'extra-small' | 'small' | 'default' | 'large' | 'extra-large'

export interface LinearIconProps {
  size?: IconSize
  className?: string | undefined
  style?: CSSProperties | undefined
}

/** Semi 的 size 是字面量映射，这里保持一致，避免与周围图标不同高 */
const SIZE_MAP: Record<IconSize, string> = {
  'extra-small': '12px',
  small: '16px',
  default: '20px',
  large: '24px',
  'extra-large': '32px',
}

/** 所有自绘图标的公共外壳 */
function Svg({ size = 'default', className, style, children }: LinearIconProps & { children: React.ReactNode }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={SIZE_MAP[size]}
      height={SIZE_MAP[size]}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      style={style}
      focusable={false}
      aria-hidden
      role="img"
    >
      {children}
    </svg>
  )
}

/** Git 分支：三个节点 + 两条连线 */
export function IconGitLinear(props: LinearIconProps) {
  return (
    <Svg {...props}>
      <circle cx="6" cy="5" r="2.2" />
      <circle cx="6" cy="19" r="2.2" />
      <circle cx="18" cy="9" r="2.2" />
      <path d="M6 7.2v9.6" />
      <path d="M6 11.5h6.5a3.5 3.5 0 0 0 3.5-3.5V9" />
    </Svg>
  )
}

/** 文件：带折角的文档轮廓 + 三条内容线 */
export function IconFileLinear(props: LinearIconProps) {
  return (
    <Svg {...props}>
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
      <path d="M14 3v5h5" />
      <path d="M8.5 13h7" />
      <path d="M8.5 16.5h5" />
    </Svg>
  )
}

/** 拼图块：MCP / 扩展的统一隐喻 */
export function IconPuzzleLinear(props: LinearIconProps) {
  return (
    <Svg {...props}>
      <path d="M10 3.5a2 2 0 0 1 4 0c0 .8-.5 1.2-.5 1.8 0 .5.4.7.9.7H18a1.5 1.5 0 0 1 1.5 1.5v3.1c0 .5.2.9.7.9.6 0 1-.5 1.8-.5a2 2 0 0 1 0 4c-.8 0-1.2-.5-1.8-.5-.5 0-.7.4-.7.9V19a1.5 1.5 0 0 1-1.5 1.5h-3.6c-.5 0-.9.2-.9.7 0 .6.5 1 .5 1.8a2 2 0 0 1-4 0c0-.8.5-1.2.5-1.8 0-.5-.4-.7-.9-.7H6A1.5 1.5 0 0 1 4.5 19v-3.1c0-.5.2-.9.7-.9.6 0 1 .5 1.8.5a2 2 0 0 0 0-4c-.8 0-1.2.5-1.8.5-.5 0-.7-.4-.7-.9V8a1.5 1.5 0 0 1 1.5-1.5h3.6c.5 0 .9-.2.9-.7 0-.6-.5-1-.5-1.8Z" />
    </Svg>
  )
}

/** 信息：圆 + 竖点 + 竖线 */
export function IconInfoLinear(props: LinearIconProps) {
  return (
    <Svg {...props}>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 11v5.5" />
      <path d="M12 7.6v.1" />
    </Svg>
  )
}

/** 导出：向上箭头 + 底部托盘（语义是「把会话导出到外部」） */
export function IconExportLinear(props: LinearIconProps) {
  return (
    <Svg {...props}>
      <path d="M12 15.5V3.5" />
      <path d="m7.5 8 4.5-4.5L16.5 8" />
      <path d="M4.5 14v5A1.5 1.5 0 0 0 6 20.5h12a1.5 1.5 0 0 0 1.5-1.5v-5" />
    </Svg>
  )
}

/**
 * Agent：机器人面孔。
 *
 * 用于 AI 助手空态的标识位。Semi 没有对应的线性图标，
 * 且空态需要一个「产品身份」符号，不能借用通用的信息/聊天图标。
 * 结构与 Semi 线性图标一致（24 画布、1.5 描边、圆角端点），
 * 因此放在品牌色方块里放大后依然锐利。
 */
export function IconAgentLinear(props: LinearIconProps) {
  return (
    <Svg {...props}>
      {/* 天线 */}
      <path d="M12 6.5V4" />
      {/* 头部：圆角矩形 */}
      <rect x="4" y="6.5" width="16" height="12.5" rx="3" />
      {/* 双眼 */}
      <path d="M9 11.5v1.5" />
      <path d="M15 11.5v1.5" />
      {/* 嘴 */}
      <path d="M9.5 15.5c.7.6 1.5.9 2.5.9s1.8-.3 2.5-.9" />
    </Svg>
  )
}

/**
 * 对勾：细线版，用于「步骤已完成」状态。
 *
 * 为什么不用 Semi 的 IconTick：那是**实心填充**路径，笔画宽度约 3px
 * （24 画布上），并排放在 12px 的 tertiary 文字旁边时，
 * 图标的视觉重量远超 400 字重的文字，整行看起来「图标压着字」（用户反馈）。
 * 这里用 1.5 描边的两段折线，与 Semi 的 *Stroked 系列及全局字重一致。
 */
export function IconTickLinear(props: LinearIconProps) {
  return (
    <Svg {...props}>
      <path d="m5 12.5 4.5 4.5L19 7.5" />
    </Svg>
  )
}

/* ==================== 补充：Semi 缺失的线性图标 ====================
 *
 * 这些图标的共同点：Semi 要么完全没有，要么只有实心版且没有 Stroked 变体。
 * 规格与上方一致（24 画布 / 1.5 描边 / round 端点），
 * 保证与 Semi 的 *Stroked 图标并排时笔画重量一致。
 */

/** 星芒：积分 / 权益（Semi 无此图标） */
export function IconSparklesLinear(props: LinearIconProps) {
  return (
    <Svg {...props}>
      <path d="M12 3.5 13.9 9l5.6 2-5.6 2-1.9 5.5L10.1 13 4.5 11l5.6-2L12 3.5Z" />
      <path d="M19 16.5v3" />
      <path d="M17.5 18h3" />
    </Svg>
  )
}

/**
 * 分栏：左栏 + 右栏（对应「左侧边栏」）。
 *
 * 参考图 1 的三个按钮是「窗口分格示意」：外框 + 其中一格填充，
 * 用同一套外框保证三个图标尺寸完全一致（这是它们并排的前提）。
 */
export function IconPanelLeftLinear(props: LinearIconProps) {
  return (
    <Svg {...props}>
      <rect x="3" y="4.5" width="18" height="15" rx="2" />
      <path d="M9 4.5v15" />
    </Svg>
  )
}

/** 分栏：上栏 + 下栏（对应「终端面板」） */
export function IconPanelBottomLinear(props: LinearIconProps) {
  return (
    <Svg {...props}>
      <rect x="3" y="4.5" width="18" height="15" rx="2" />
      <path d="M3 14h18" />
    </Svg>
  )
}

/** 分栏：左栏 + 右栏（对应「右侧 AI 面板」，竖线偏右） */
export function IconPanelRightLinear(props: LinearIconProps) {
  return (
    <Svg {...props}>
      <rect x="3" y="4.5" width="18" height="15" rx="2" />
      <path d="M15 4.5v15" />
    </Svg>
  )
}

/** 终端：命令行窗口（Semi 的 IconTerminal 是实心版，无 Stroked） */
export function IconTerminalLinear(props: LinearIconProps) {
  return (
    <Svg {...props}>
      <rect x="3" y="4.5" width="18" height="15" rx="2" />
      <path d="m7.5 9.5 2.5 2.5-2.5 2.5" />
      <path d="M12.5 14.5h4" />
    </Svg>
  )
}

/** 运行：三角形播放键（Semi 的 IconPlay 是实心版，无 Stroked） */
export function IconPlayLinear(props: LinearIconProps) {
  return (
    <Svg {...props}>
      <path d="M8 5.5v13l10-6.5-10-6.5Z" />
    </Svg>
  )
}

/** 跳转：右上斜箭头（Semi 的 IconArrowUpRight 是实心版，无 Stroked） */
export function IconArrowUpRightLinear(props: LinearIconProps) {
  return (
    <Svg {...props}>
      <path d="M7 17 17 7" />
      <path d="M9 7h8v8" />
    </Svg>
  )
}
