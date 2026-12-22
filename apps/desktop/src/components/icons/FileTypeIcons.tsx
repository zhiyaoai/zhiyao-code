/**
 * 文件类型图标（带品牌色，参考图 3 的 VS Code 风格）。
 *
 * **为什么单独一个文件而不是并入 LinearIcons**：
 * 这里的图标是**彩色**的（每种语言一个官方品牌色），
 * 而 LinearIcons 的约定是「只用 currentColor，颜色由外层 CSS 决定」。
 * 混在一起会破坏那条约定，也让「线性图标」这个名字失真。
 *
 * **设计口径**：
 * - 形状统一：圆角文件轮廓 + 右下角折角（24 画布，与全局图标同尺寸）
 * - 颜色统一：每种语言只用一个品牌色，描边与填充同色
 * - 未知类型回落到中性灰的通用文件图标，不显示问号之类的噪音
 *
 * 参考图 3 里 json 是黄色花括号、md 是灰色、ts 是蓝色 TS 字样，
 * 这里保留同样的「一眼可辨」目标，但统一成同一套几何形状——
 * 直接照搬各语言官方 logo 会让侧栏变成「品牌墙」，反而更乱。
 */

import type { CSSProperties } from 'react'

type IconSize = 'small' | 'default' | 'large' | 'extra-large'

const SIZE_MAP: Record<IconSize, string> = {
  small: '16px',
  default: '20px',
  large: '24px',
  'extra-large': '32px',
}

export interface FileIconProps {
  size?: IconSize | undefined
  className?: string | undefined
  style?: CSSProperties | undefined
}

/**
 * 品牌色表。
 *
 * 只收录侧栏里高频出现、且颜色有强辨识度的类型。
 * 颜色取自各语言官方主色（TS 蓝、JS 黄、JSON 黄、MD 灰蓝…），
 * 但统一降低饱和度，避免在浅色侧栏里过艳。
 */
const COLORS = {
  ts: '#3178c6',
  js: '#c9a227',
  tsx: '#3178c6',
  json: '#c9a227',
  md: '#519aba',
  css: '#42a5f5',
  html: '#e44d26',
  image: '#a074c4',
  git: '#e05252',
  lock: '#8b8b8b',
  config: '#8b8b8b',
  text: '#8b8b8b',
  shell: '#89e051',
  pdf: '#e05252',
  dir: '#8b8b8b',
} as const

type FileKind = keyof typeof COLORS

/**
 * 扩展名 → 类型。
 *
 * 按扩展名而不是 MIME：文件树拿到的是路径字符串，没有 MIME。
 * 特殊文件名（package.json / .gitignore）单独判断，见 kindOf。
 */
const EXT_MAP: Record<string, FileKind> = {
  ts: 'ts',
  mts: 'ts',
  cts: 'ts',
  tsx: 'tsx',
  js: 'js',
  mjs: 'js',
  cjs: 'js',
  jsx: 'js',
  json: 'json',
  jsonc: 'json',
  md: 'md',
  mdx: 'md',
  css: 'css',
  scss: 'css',
  sass: 'css',
  less: 'css',
  html: 'html',
  htm: 'html',
  vue: 'html',
  png: 'image',
  jpg: 'image',
  jpeg: 'image',
  gif: 'image',
  webp: 'image',
  svg: 'image',
  ico: 'image',
  sh: 'shell',
  bash: 'shell',
  zsh: 'shell',
  ps1: 'shell',
  bat: 'shell',
  yml: 'config',
  yaml: 'config',
  toml: 'config',
  ini: 'config',
  env: 'config',
  lock: 'lock',
  pdf: 'pdf',
  txt: 'text',
  log: 'text',
}

/** 按文件名 + 扩展名判定类型 */
function kindOf(name: string): FileKind {
  const lower = name.toLowerCase()

  // 特殊文件名优先（它们没有常规扩展名，或扩展名会误导）
  if (lower === 'package.json' || lower === 'tsconfig.json') return 'config'
  if (lower.startsWith('.gitignore') || lower === '.gitattributes' || lower === '.dockerignore') {
    return 'git'
  }
  if (lower === 'pnpm-lock.yaml' || lower === 'package-lock.json' || lower === 'yarn.lock') {
    return 'lock'
  }
  if (lower.startsWith('dockerfile') || lower === '.env' || lower.startsWith('.env.')) {
    return 'config'
  }

  const ext = lower.includes('.') ? lower.slice(lower.lastIndexOf('.') + 1) : ''
  return EXT_MAP[ext] ?? 'text'
}

/**
 * 文件图标外壳：统一的圆角文件形状 + 右下折角。
 *
 * 折角用一条路径画出来而不是两个图形叠加：
 * 叠加会在折角处出现描边重叠的深色线，小尺寸下尤其明显。
 */
function Shell({
  size = 'small',
  className,
  style,
  color,
  children,
}: FileIconProps & { color: string; children?: React.ReactNode }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={SIZE_MAP[size]}
      height={SIZE_MAP[size]}
      fill="none"
      stroke={color}
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      style={style}
      focusable={false}
      aria-hidden
      role="img"
    >
      {/* 文件轮廓：左上到右下，右上角缺一个折角 */}
      <path d="M13.5 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8.5L13.5 3Z" />
      {/* 折角 */}
      <path d="M13.5 3v5.5H19" />
      {children}
    </svg>
  )
}

/** 通用文件（未知类型 / 纯文本）：中性灰，不画内部内容 */
export function IconFileType({ size, className, style }: FileIconProps) {
  return <Shell size={size} className={className} style={style} color={COLORS.text} />
}

/** TypeScript：文件内一个 TS 字样 */
export function IconFileTs({ size, className, style }: FileIconProps) {
  return (
    <Shell size={size} className={className} style={style} color={COLORS.ts}>
      <path d="M8.5 12.5h4" />
      <path d="M10.5 12.5v5" />
      <path d="M17.5 13.2c-.4-.4-1-.6-1.6-.6-1 0-1.7.5-1.7 1.3 0 1.7 3.3 1 3.3 2.6 0 .8-.8 1.3-1.8 1.3-.7 0-1.3-.2-1.7-.6" />
    </Shell>
  )
}

/** JavaScript：文件内一个 JS 字样 */
export function IconFileJs({ size, className, style }: FileIconProps) {
  return (
    <Shell size={size} className={className} style={style} color={COLORS.js}>
      <path d="M10.5 12.5v3.8c0 .8-.5 1.3-1.3 1.3-.6 0-1.1-.3-1.3-.8" />
      <path d="M17.5 13.2c-.4-.4-1-.6-1.6-.6-1 0-1.7.5-1.7 1.3 0 1.7 3.3 1 3.3 2.6 0 .8-.8 1.3-1.8 1.3-.7 0-1.3-.2-1.7-.6" />
    </Shell>
  )
}

/** JSON：文件内一对花括号 */
export function IconFileJson({ size, className, style }: FileIconProps) {
  return (
    <Shell size={size} className={className} style={style} color={COLORS.json}>
      <path d="M10 12.5c-1.2 0-1.2 2.5-2.5 2.5 1.3 0 1.3 2.5 2.5 2.5" />
      <path d="M14 12.5c1.2 0 1.2 2.5 2.5 2.5-1.3 0-1.3 2.5-2.5 2.5" />
    </Shell>
  )
}

/** Markdown：文件内一个 M 折线 */
export function IconFileMd({ size, className, style }: FileIconProps) {
  return (
    <Shell size={size} className={className} style={style} color={COLORS.md}>
      <path d="M8 17.5v-5l2 2.5 2-2.5v5" />
      <path d="M15.5 12.5v5" />
      <path d="M14 16l1.5 1.5L17 16" />
    </Shell>
  )
}

/** CSS：文件内一个 # 号 */
export function IconFileCss({ size, className, style }: FileIconProps) {
  return (
    <Shell size={size} className={className} style={style} color={COLORS.css}>
      <path d="M11 12.5 10 17.5" />
      <path d="M15 12.5 14 17.5" />
      <path d="M9 14h6.5" />
      <path d="M8.5 16h6.5" />
    </Shell>
  )
}

/** HTML：文件内一对尖括号 */
export function IconFileHtml({ size, className, style }: FileIconProps) {
  return (
    <Shell size={size} className={className} style={style} color={COLORS.html}>
      <path d="m10.5 13-2 2.5 2 2.5" />
      <path d="m14.5 13 2 2.5-2 2.5" />
    </Shell>
  )
}

/** 图片：文件内一座小山 + 太阳 */
export function IconFileImage({ size, className, style }: FileIconProps) {
  return (
    <Shell size={size} className={className} style={style} color={COLORS.image}>
      <circle cx="11" cy="13.5" r="1" />
      <path d="m8.5 18 2.5-2.5 1.5 1.5 2-2 2 3" />
    </Shell>
  )
}

/** Git 相关（.gitignore 等）：文件内一个分支节点 */
export function IconFileGit({ size, className, style }: FileIconProps) {
  return (
    <Shell size={size} className={className} style={style} color={COLORS.git}>
      <circle cx="11" cy="13" r="1.2" />
      <circle cx="11" cy="18" r="1.2" />
      <path d="M11 14.2v2.6" />
      <path d="M11 13c0-1.5 1.2-2 2.5-2H15" />
    </Shell>
  )
}

/** 锁文件：文件内一个锁扣 */
export function IconFileLock({ size, className, style }: FileIconProps) {
  return (
    <Shell size={size} className={className} style={style} color={COLORS.lock}>
      <rect x="9.5" y="14.5" width="5" height="3.5" rx="1" />
      <path d="M10.8 14.5v-1.2a1.2 1.2 0 0 1 2.4 0v1.2" />
    </Shell>
  )
}

/** 配置文件：文件内一个齿轮 */
export function IconFileConfig({ size, className, style }: FileIconProps) {
  return (
    <Shell size={size} className={className} style={style} color={COLORS.config}>
      <circle cx="12" cy="16" r="1.6" />
      <path d="M12 12.6v.8" />
      <path d="M12 18.6v.8" />
      <path d="M9.4 13.7l.6.4" />
      <path d="M14 17.9l.6.4" />
      <path d="M9.4 18.3l.6-.4" />
      <path d="M14 14.1l.6-.4" />
    </Shell>
  )
}

/** 脚本：文件内一个 >_ 提示符 */
export function IconFileShell({ size, className, style }: FileIconProps) {
  return (
    <Shell size={size} className={className} style={style} color={COLORS.shell}>
      <path d="m9.5 14 1.8 2-1.8 2" />
      <path d="M13 18h2.5" />
    </Shell>
  )
}

/** 按文件名取对应图标组件 */
export function fileIconOf(name: string): (props: FileIconProps) => JSX.Element {
  switch (kindOf(name)) {
    case 'ts':
    case 'tsx':
      return IconFileTs
    case 'js':
      return IconFileJs
    case 'json':
      return IconFileJson
    case 'md':
      return IconFileMd
    case 'css':
      return IconFileCss
    case 'html':
      return IconFileHtml
    case 'image':
      return IconFileImage
    case 'git':
      return IconFileGit
    case 'lock':
      return IconFileLock
    case 'config':
      return IconFileConfig
    case 'shell':
      return IconFileShell
    default:
      return IconFileType
  }
}
