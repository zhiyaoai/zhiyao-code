/**
 * Zhiyao Code 设计令牌 —— **全产品唯一来源**。
 *
 * 三端（desktop / admin / web-mobile）的色组、字号、字重、圆角、间距、
 * 阴影、动效全部从这里取值，禁止在 CSS 里另写色值或尺寸。
 *
 * 设计依据：
 * 1. 颜色与圆角**直接复用 Semi Design 的调色板与刻度**，不另造一套。
 *    Semi 是字节内部中后台标准组件库，它的色组经过大规模验证，
 *    我们自建 IDE 组件与之并排时必须吃同一套值，否则肉眼可见地不齐。
 * 2. 尺寸（字号/间距/控件高度）也尽量对齐 Semi 的刻度；
 *    Semi 没有的（IDE 行高、面板圆角）单独补，并注明理由。
 *
 * 分层：
 *   原始色组（palette）→ 语义色（semantic）→ CSS 变量（cssVars）
 * 使用方只应引用 CSS 变量，不应直接引用 palette。
 */

// ============================================================
// 1. 色组：直接对齐 Semi 调色板（grey / blue / green / red / amber）
// ============================================================

/**
 * 中性色阶（对齐 Semi grey 的明度结构，注入品牌色相 H≈239）。
 *
 * 为什么带蓝：纯中性灰（R=G=B）在大量白底面板之间会显得发闷。
 * 参考图实测正文最深色是 rgb(49,53,58)、外壳 rgb(237,239,242)，
 * 都是 R < G < B 的冷调。这里按同一方向给整套灰阶注入品牌色相，
 * 与微盟 Klein Design「中性色融入品牌色色相」的官方做法一致。
 *
 * 染色幅度：每档 B 比 R 高 5~10，超过就变成「蓝色」而非「冷灰」。
 */
export const grey = {
  0: '250, 250, 252',
  1: '231, 233, 239',
  2: '199, 202, 212',
  3: '168, 171, 183',
  4: '138, 141, 153',
  5: '109, 112, 124',
  6: '87, 90, 102',
  7: '67, 70, 80',
  8: '49, 52, 60',
  9: '34, 37, 44',
} as const

/** 品牌色阶：用 Semi blue 的明度结构，替换成 Zhiyao Code 靛蓝 */
export const brandPalette = {
  0: '238, 242, 255',
  1: '224, 231, 255',
  2: '199, 210, 254',
  3: '165, 180, 252',
  4: '129, 140, 248',
  5: '99, 102, 241',
  6: '79, 70, 229',
  7: '67, 56, 202',
  8: '55, 48, 163',
  9: '49, 46, 129',
} as const

/** 语义色：取 Semi green/red/amber/blue 的 5 档（主色）与 0 档（浅底） */
export const statusPalette = {
  success: { base: '59, 179, 70', light: '236, 247, 236', dark: '48, 149, 59' },
  warning: { base: '240, 177, 20', light: '254, 251, 235', dark: '200, 138, 15' },
  danger: { base: '239, 68, 68', light: '254, 242, 242', dark: '220, 38, 38' },
  info: { base: '0, 100, 250', light: '234, 245, 255', dark: '0, 98, 214' },
} as const

// ============================================================
// 2. 字号 / 字重 / 行高：严格对齐 Semi 的刻度
// ============================================================

/**
 * 字号刻度。
 *
 * Semi 只有 12 / 14 / 16 / 20 这几档（$font-size-small / regular / header-6 / header-4），
 * 且都是编译期字面量（.semi-button{font-size:14px}），无法用 CSS 变量覆盖。
 * 因此：
 * - **UI 控件**用 sm / md，与 Semi 组件保持一致，并排时才不会一大一小
 * - **成段阅读内容**（对话正文、Markdown）用 body(13px)，
 *   这类内容不与控件混排，可以自由取更紧凑的值
 */
export const fontSize = {
  sm: '12px',
  md: '14px',
  /** 长文正文专用（对话/Markdown），不用于 UI 控件 */
  body: '13px',
  lg: '16px',
  xl: '20px',
  /** 展示级：仅营销页 / 落地页主标题，应用内界面禁用 */
  display: '32px',
} as const

/**
 * 字重。
 *
 * Semi 只提供 regular(400) 与 bold(600)；500 仅用于行内强调
 * （如当前选中项、表格里的关键数值），不用于标题。
 */
export const fontWeight = {
  regular: 400,
  medium: 500,
  semibold: 600,
} as const

/** 行高：紧凑（单行控件）/ 正文 / 长文（聊天、diff） */
export const lineHeight = {
  tight: 1.25,
  normal: 1.5,
  relaxed: 1.65,
} as const

/** 字体族：只写系统字体，不写未打包的 Inter（写了也只会静默回退） */
export const fontFamily = {
  /*
   * 顺序与 base.css 的 --zy-font-sans 保持一致：
   * Segoe UI Variable Text 放最前（Win11 可变字重，小字号笔画更均匀），
   * macOS 没有该字体，自动跳过命中 -apple-system。
   */
  sans: `'Segoe UI Variable Text', 'Segoe UI', system-ui, -apple-system, 'Microsoft YaHei UI', 'Microsoft YaHei', 'PingFang SC', sans-serif`,
  mono: `'Cascadia Code', 'JetBrains Mono', 'SF Mono', Menlo, Consolas, monospace`,
} as const

// ============================================================
// 3. 间距：对齐 Semi 的 $spacing-*（2/4/8/12/16/20/24/32/40）
// ============================================================

/**
 * 间距刻度。
 *
 * Semi 把这些写成 SCSS 变量、编译成字面值，自建组件无法 var() 引用，
 * 因此在 CSS 变量层复刻同一套刻度，保证自建与 Semi 组件间距节奏一致。
 *
 * 另补 6 / 10 两档：不是自造脏值——Semi 自己的 tabs.css 用了 4 处 6px、
 * chat.css 用了 5 处 10px，用于在两个标准档之间做半档微调。
 */
export const spacing = {
  0: '0',
  '2xs': '2px',
  xs: '4px',
  'h-xs': '6px',
  sm: '8px',
  'h-sm': '10px',
  md: '12px',
  lg: '16px',
  xl: '20px',
  '2xl': '24px',
  '3xl': '32px',
  '4xl': '40px',
} as const

// ============================================================
// 4. 圆角：直接复用 Semi 的三档
// ============================================================

/**
 * 圆角刻度。
 *
 * 值全部来自 Semi：small=3（按钮/tag/tab）、medium=6（下拉/列表）、large=12（弹窗）。
 * IDE 面板用 4px —— 这个值 Semi 没有，是实测 Trae 得出的：
 * 面板面积大，用 6px 会显圆润、不专业，4px 是「看得出圆角但不抢戏」的下限。
 */
export const radius = {
  xs: '3px',
  sm: '4px',
  md: '6px',
  lg: '12px',
  full: '9999px',
} as const

// ============================================================
// 5. 尺寸：控件高度 / 图标 / IDE 行高
// ============================================================

/** 控件高度：对齐 Semi 的 $height-control-* */
export const controlHeight = {
  sm: '24px',
  md: '32px',
  lg: '40px',
} as const

/** 图标尺寸：对齐 Semi 的 $width-icon-*（Semi 图标是字体实现，靠 font-size 控制） */
export const iconSize = {
  '2xs': '8px',
  xs: '12px',
  sm: '16px',
  md: '20px',
  lg: '24px',
} as const

/**
 * IDE 专属尺寸（Semi 没有对应刻度，它面向中后台，列表行不会这么紧）。
 *
 * **必须与 base.css 的 --zy-* 逐项一致**：这两份是同一套值的两个运行时表达
 * （CSS 给样式、TS 给 JS 消费），任一改动都要成对同步。
 */
export const ideSize = {
  /** 文件树行高 */
  rowTree: '22px',
  /** 状态栏条目高度 */
  rowStatus: '18px',
  /** 活动栏宽度：与标题栏高度相等（38px），形成左上角完整方形转角 */
  activityBarWidth: '38px',
  /** 标题栏高度：容纳 logo + 菜单 + 头像不拥挤 */
  titleBarHeight: '38px',
  /** 状态栏高度：实测 Trae 18px，取 22 容纳 12px 字号不憋 */
  statusBarHeight: '22px',
  /** 面板间隙（卡片之间透出外壳色的宽度） */
  layoutGap: '4px',
  /** 面板与窗口边缘的内边距 */
  layoutInset: '4px',
  /** 面板圆角（实测 Trae 4px） */
  panelRadius: '4px',
} as const

// ============================================================
// 6. 动效
// ============================================================

/**
 * 动效刻度。
 *
 * Semi 的主题默认把全部时长置 0（animation.scss），
 * 官方注释里给出的刻度是 50/100/200/500ms，这里启用同一套。
 */
export const motion = {
  durationFastest: '50ms',
  durationFaster: '100ms',
  durationFast: '200ms',
  durationNormal: '500ms',
  easeStandard: 'cubic-bezier(0.62, 0.05, 0.36, 0.95)',
  easeOut: 'ease-out',
} as const

// ============================================================
// 7. 阴影（按明暗分档，因为浅色与暗色的层次需求相反）
// ============================================================

/**
 * 阴影。
 *
 * 浅色：Semi 的 --semi-shadow-elevated 太轻，在浅灰外壳上看不出「浮起来」，
 *       这里给 1px 贴边 + 大范围柔光，既有边界感又不脏。
 * 暗色：阴影需要更重才看得出来（深底上浅阴影几乎不可见）。
 */
export const shadow = {
  light: {
    popup: `0 0 0 1px rgba(${grey[9]}, 0.04), 0 2px 8px rgba(${grey[9]}, 0.06)`,
    overlay: `0 0 0 1px rgba(${grey[9]}, 0.04), 0 4px 14px rgba(${grey[9]}, 0.08)`,
  },
  dark: {
    popup: '0 12px 32px rgba(0, 0, 0, 0.45)',
    overlay: '0 20px 48px rgba(0, 0, 0, 0.55)',
  },
} as const

// ============================================================
// 8. 背景分层（浅色/暗色两档，两套映射方向相反）
// ============================================================

/**
 * 背景分层。
 *
 * 注意两套主题下 frame/panel 与 Semi bg-0/bg-1 的映射是**相反**的：
 * - 暗色：bg-0 最深（外壳）、bg-1 亮一档（内容）
 * - 浅色：Semi 的 bg-0~bg-4 全是白色（官方分层靠阴影，不适合 IDE），
 *   所以浅色下 panel=白、frame=grey-1 与白的 7:3 混合（≈#EDEFF0，实测对齐 Trae）
 */
export const surfaces = {
  light: {
    /** 外壳：标题栏 / 活动栏 / 状态栏 / 卡片间隙（参考图实测 #edeff2） */
    frame: `color-mix(in srgb, rgba(${grey[1]}, 1) 70%, rgba(255, 255, 255, 1))`,
    /** 内容面板 */
    panel: 'rgba(255, 255, 255, 1)',
    /** 嵌入式底色（代码块 / diff） */
    base: 'rgba(255, 255, 255, 1)',
    /** 浮层 */
    overlay: 'rgba(255, 255, 255, 1)',
    /**
     * 极淡区域底色（当前行高亮、只读块、气泡、输入框）。
     *
     * **必须实色**：这些区域永远叠在白面板上，背景固定。
     * 用半透明会按 alpha 稀释色相——基准色 B-R=10，0.045 透明度后
     * 只剩 0.45，蓝味肉眼不可见。实色保留完整 B-R=5，与外壳一致。
     */
    subtle: '#f4f5f9',
  },
  dark: {
    frame: 'rgba(22, 22, 26, 1)',
    panel: 'rgba(35, 36, 41, 1)',
    base: 'rgba(22, 22, 26, 1)',
    overlay: 'rgba(53, 54, 60, 1)',
    subtle: 'color-mix(in srgb, rgba(255, 255, 255, 1) 4%, transparent)',
  },
} as const

// ============================================================
// 9. CSS 变量导出
// ============================================================

/**
 * 品牌色注入表（写入 body.style）。
 *
 * **这是品牌色的唯一来源。** 各端 global.css 里的同名变量只作为
 * 首屏兜底（JS 加载前），实际生效值由 applyBrandTokens 注入，
 * 避免三端各写一份色值漂移。
 *
 * 键名对齐 Semi 的 token 命名，这样 Semi 组件与自建组件吃同一个值。
 */
export const cssBrandTokens: Record<string, string> = {
  '--semi-color-primary': `rgba(${brandPalette[5]}, 1)`,
  '--semi-color-primary-hover': `rgba(${brandPalette[4]}, 1)`,
  '--semi-color-primary-active': `rgba(${brandPalette[6]}, 1)`,
  '--semi-color-primary-disabled': `color-mix(in srgb, rgba(${brandPalette[5]}, 1) 35%, transparent)`,
  '--semi-color-primary-light-default': `color-mix(in srgb, rgba(${brandPalette[5]}, 1) 20%, transparent)`,
  '--semi-color-primary-light-hover': `color-mix(in srgb, rgba(${brandPalette[5]}, 1) 30%, transparent)`,
  '--semi-color-primary-light-active': `color-mix(in srgb, rgba(${brandPalette[5]}, 1) 40%, transparent)`,
  '--semi-color-focus-border': `rgba(${brandPalette[5]}, 1)`,

  '--semi-color-success': `rgba(${statusPalette.success.base}, 1)`,
  '--semi-color-warning': `rgba(${statusPalette.warning.base}, 1)`,
  '--semi-color-danger': `rgba(${statusPalette.danger.base}, 1)`,
  '--semi-color-info': `rgba(${statusPalette.info.base}, 1)`,
}

/**
 * 品牌色阶导出（供需要色阶的场景，如数据可视化、状态标签）
 */
export const cssBrandPalette: Record<string, string> = Object.fromEntries(
  Object.entries(brandPalette).map(([k, v]) => [`--brand-${k}`, `rgba(${v}, 1)`]),
)

/**
 * 把品牌令牌写入 body，需在应用挂载前调用。
 *
 * 为什么是 body 而不是 :root：
 * Semi 2.x 的主题令牌全部声明在 `body` 与 `body[theme-mode="dark"]` 上
 * （见 @douyinfe/semi-theme-default/scss/global.scss），
 * 写到 :root 会被 body 上的同名声明覆盖，等于没生效。
 */
export function applyBrandTokens(target: HTMLElement = document.body): void {
  for (const [name, value] of Object.entries({ ...cssBrandTokens, ...cssBrandPalette })) {
    target.style.setProperty(name, value)
  }
}
