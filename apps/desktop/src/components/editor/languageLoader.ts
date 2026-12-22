/**
 * 语言包按需加载。
 *
 * 为什么动态 import：17 个语言包全静态引入会让首屏包体翻倍。
 * 只在打开对应类型文件时才加载，未识别类型退化为纯文本。
 */

import type { Extension } from '@codemirror/state'

/** 扩展名 → 加载器 */
const LOADERS: Record<string, () => Promise<Extension>> = {
  js: () => import('@codemirror/lang-javascript').then((m) => m.javascript()),
  jsx: () => import('@codemirror/lang-javascript').then((m) => m.javascript({ jsx: true })),
  mjs: () => import('@codemirror/lang-javascript').then((m) => m.javascript()),
  cjs: () => import('@codemirror/lang-javascript').then((m) => m.javascript()),
  ts: () =>
    import('@codemirror/lang-javascript').then((m) => m.javascript({ typescript: true })),
  tsx: () =>
    import('@codemirror/lang-javascript').then((m) =>
      m.javascript({ typescript: true, jsx: true }),
    ),
  py: () => import('@codemirror/lang-python').then((m) => m.python()),
  html: () => import('@codemirror/lang-html').then((m) => m.html()),
  htm: () => import('@codemirror/lang-html').then((m) => m.html()),
  vue: () => import('@codemirror/lang-html').then((m) => m.html()),
  css: () => import('@codemirror/lang-css').then((m) => m.css()),
  scss: () => import('@codemirror/lang-css').then((m) => m.css()),
  less: () => import('@codemirror/lang-css').then((m) => m.css()),
  json: () => import('@codemirror/lang-json').then((m) => m.json()),
  md: () => import('@codemirror/lang-markdown').then((m) => m.markdown()),
  markdown: () => import('@codemirror/lang-markdown').then((m) => m.markdown()),
  rs: () => import('@codemirror/lang-rust').then((m) => m.rust()),
  java: () => import('@codemirror/lang-java').then((m) => m.java()),
  c: () => import('@codemirror/lang-cpp').then((m) => m.cpp()),
  h: () => import('@codemirror/lang-cpp').then((m) => m.cpp()),
  cpp: () => import('@codemirror/lang-cpp').then((m) => m.cpp()),
  cc: () => import('@codemirror/lang-cpp').then((m) => m.cpp()),
  hpp: () => import('@codemirror/lang-cpp').then((m) => m.cpp()),
  php: () => import('@codemirror/lang-php').then((m) => m.php()),
  sql: () => import('@codemirror/lang-sql').then((m) => m.sql()),
  xml: () => import('@codemirror/lang-xml').then((m) => m.xml()),
  yaml: () => import('@codemirror/lang-yaml').then((m) => m.yaml()),
  yml: () => import('@codemirror/lang-yaml').then((m) => m.yaml()),
}

/** 缓存已加载的语言扩展，避免重复加载 */
const cache = new Map<string, Extension>()

/**
 * 根据文件路径返回语言扩展。
 *
 * 未识别的扩展名返回空扩展（纯文本编辑，不报错）。
 */
export async function languageForPath(path: string): Promise<Extension> {
  const ext = path.split('.').pop()?.toLowerCase() ?? ''
  const loader = LOADERS[ext]
  if (!loader) return []

  const cached = cache.get(ext)
  if (cached) return cached

  try {
    const loaded = await loader()
    cache.set(ext, loaded)
    return loaded
  } catch {
    // 加载失败不影响编辑，退化为纯文本
    return []
  }
}

/** 支持的语言数量（用于界面提示） */
export const SUPPORTED_LANGUAGE_COUNT = Object.keys(LOADERS).length

/** 扩展名 → 状态栏语言模式显示名（与 LOADERS 同一套键，避免两处漂移） */
const LABELS: Record<string, string> = {
  js: 'JavaScript',
  jsx: 'JavaScript JSX',
  mjs: 'JavaScript',
  cjs: 'JavaScript',
  ts: 'TypeScript',
  tsx: 'TypeScript JSX',
  py: 'Python',
  html: 'HTML',
  htm: 'HTML',
  vue: 'Vue',
  css: 'CSS',
  scss: 'SCSS',
  less: 'Less',
  json: 'JSON',
  md: 'Markdown',
  markdown: 'Markdown',
  rs: 'Rust',
  java: 'Java',
  c: 'C',
  h: 'C/C++',
  cpp: 'C++',
  cc: 'C++',
  hpp: 'C++',
  php: 'PHP',
  sql: 'SQL',
  xml: 'XML',
  yaml: 'YAML',
  yml: 'YAML',
}

/** 文件路径 → 语言模式名；未识别扩展名返回「纯文本」 */
export function languageLabelForPath(path: string): string {
  const ext = path.split('.').pop()?.toLowerCase() ?? ''
  return LABELS[ext] ?? '纯文本'
}
