/**
 * 管理端页面骨架组件。
 *
 * **为什么要有这个文件**：
 * 之前 8 个页面各自在 CSS Module 里写了一遍 `.pageHeader / .pageTitle /
 * .pageDesc / .panel / .panelHeader / .panelTitle / .center`，统计下来
 * `.page` 重复 13 份、`.pageHeader` 重复 8 份、`.panel` 重复 8 份。
 * 同一个视觉决策散在 8 个文件里，改一次间距要改 8 处，且必然漂移
 * （实测就有 padding 16/20/24 三种、panel 有带边框与不带边框两种）。
 *
 * 现在统一走这里的三个组件：
 * - `PageHeader`：页面标题 + 描述 + 右侧操作区
 * - `SectionCard`：区块容器，直接用 Semi Card（背景、圆角、描边都归 Semi 管）
 * - `LoadingBlock` / `EmptyBlock`：加载态与空态（各页原本也是复制粘贴）
 *
 * 样式全部由 Semi 组件自身 + global.css 的 `--semi-*` 覆盖承担，
 * 这里只留布局（flex/grid/间距），符合 docs/06-前端规范.md §2.4 的边界。
 */

import { Card, Empty, Spin } from '@/semi'

import styles from './PageShell.module.css'

/**
 * 页面根容器。
 *
 * 统一「内边距 + 纵向间距 + 最大宽度」三件事。之前这 13 份 `.page`
 * 里出现了 16/20/24 三种内边距、带/不带 max-width 两种形态，
 * 页面之间切换时内容会横向跳动。
 *
 * 不设 `height: 100%` + `overflow: auto`：外层 `.main` 已经是滚动容器，
 * 这里再套一层会把高度锁死在视口内，表格下半截被裁掉
 * （OpsPage 的注释里记录过这个坑）。按内容自然撑高即可。
 */
export function Page({
  children,
  maxWidth,
}: {
  children: React.ReactNode
  /** 表单类窄页面用（如系统设置），列表页留空 */
  maxWidth?: number
}) {
  return (
    <div className={styles.page} style={maxWidth ? { maxWidth } : undefined}>
      {children}
    </div>
  )
}

/**
 * 页面标题区。
 *
 * **为什么不用 Semi 的 `Typography.Title`**：
 * Title 会带上 `.semi-typography-h4.semi-typography`（特异性 0,2,0），
 * 而 CSS Module 的 `.pageTitle` 只有 0,1,0，压不过它——
 * 实测传 heading={4} 后渲染成 20px/600，把页面标题顶得比区块标题
 * （14px）大两档，层级完全颠倒。
 *
 * 要么在 global.css 里用 `body .semi-typography-h4` 覆盖（等于为了一处
 * 标题去改全局 Semi 刻度），要么直接用一个普通 h1 + 自己的类。
 * 后者更干净：页面标题只有一处，不需要 Semi 的 ellipsis / copyable 能力，
 * 语义标签 h1 也保住了。
 */
export function PageHeader({
  title,
  description,
  extra,
}: {
  title: string
  description?: string
  /** 右侧操作区（按钮、搜索框等） */
  extra?: React.ReactNode
}) {
  return (
    <div className={styles.pageHeader}>
      <div className={styles.pageHeaderText}>
        <h1 className={styles.pageTitle}>{title}</h1>
        {description && <p className={styles.pageDesc}>{description}</p>}
      </div>
      {extra && <div className={styles.pageHeaderExtra}>{extra}</div>}
    </div>
  )
}

/**
 * 区块容器。
 *
 * 直接用 Semi Card：
 * - 背景 `--semi-color-bg-1`、圆角 `--semi-border-radius-medium`、
 *   描边 `--semi-color-border` 全部由 Semi 主题提供，暗色自动跟随
 * - `title` 与 `headerExtraContent` 就是 Semi 官方的「标题 + 右侧操作」形态
 *
 * `flush` 用于「卡片里直接放表格」：把 body 的 padding 去掉，
 * 让表格自己贴边（表格自带单元格内边距，再套一层 padding 会双重留白）。
 */
export function SectionCard({
  title,
  extra,
  flush,
  children,
}: {
  title?: string
  extra?: React.ReactNode
  /** 内容贴边（表格类内容用） */
  flush?: boolean
  children: React.ReactNode
}) {
  return (
    <Card
      title={title}
      headerExtraContent={extra}
      bordered
      className={styles.sectionCard}
      bodyStyle={flush ? { padding: 0 } : undefined}
    >
      {children}
    </Card>
  )
}

/** 加载态：撑满可用高度并居中，避免布局在加载完成的瞬间跳动 */
export function LoadingBlock({ minHeight = 200 }: { minHeight?: number }) {
  return (
    <div className={styles.centerBlock} style={{ minHeight }}>
      <Spin />
    </div>
  )
}

/** 空态：统一走 Semi Empty，文案由调用方给 */
export function EmptyBlock({
  title,
  description,
  minHeight = 200,
}: {
  title: string
  description?: string
  minHeight?: number
}) {
  return (
    <div className={styles.centerBlock} style={{ minHeight }}>
      <Empty title={title} description={description} />
    </div>
  )
}
