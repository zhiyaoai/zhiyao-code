/**
 * 主题应用：单一入口。
 *
 * Semi 2.x 的暗色靠 body[theme-mode="dark"] 选择器生效（见 global.scss），
 * 浅色就是默认档。我们的 IDE 分层（frame/panel）在 global.css 里
 * 按同一选择器覆盖，所以切换只需要改这一个属性。
 *
 * Electron 窗口底色 / titleBarOverlay 是原生层，不跟 CSS 变量，
 * 必须经 IPC 显式同步，否则窗口边缘和按钮区会透出反色。
 */

export type ThemeMode = 'dark' | 'light'

/**
 * 窗口外壳颜色：必须与 design-tokens 的 --zy-bg-frame 两档取值一致。
 *
 * 这里是 CSS 变量无法覆盖的地方——Electron 的窗口底色与
 * titleBarOverlay 是原生层，只认具体的 #rrggbb，不认 CSS 变量，
 * 所以必须在这份 TS 里再写一遍。**改动时务必同步 base.css 的 --zy-bg-frame**。
 *
 * 浅色 #edeff0 = grey-1 与白的 7:3 混合；暗色 #16161a = Semi bg-0。
 */
export const THEME_CHROME: Record<ThemeMode, { background: string; overlay: string; symbol: string }> = {
  dark: { background: '#16161a', overlay: '#16161a', symbol: '#d4d4d4' },
  light: { background: '#edeff0', overlay: '#edeff0', symbol: '#1c1f23' },
}

/** 与 --zy-titlebar-height 一致（38），overlay 高度必须相等 */
export const TITLEBAR_HEIGHT = 38

export function applyTheme(mode: ThemeMode): void {
  document.body.setAttribute('theme-mode', mode)
}

/**
 * 首帧前同步读取持久化主题，避免"先暗后亮"闪屏。
 * zustand persist 的存储结构是 { state: { theme }, version }。
 */
export function readStoredTheme(): ThemeMode {
  try {
    const raw = localStorage.getItem('zhiyao:theme')
    if (!raw) return 'dark'
    const parsed = JSON.parse(raw) as { state?: { theme?: unknown } }
    return parsed.state?.theme === 'light' ? 'light' : 'dark'
  } catch {
    return 'dark'
  }
}

/** 平台标记：global.css 用它决定标题栏对原生窗口控件的避让宽度 */
export function applyPlatform(): void {
  const platform = window.desktopAPI?.getAppInfo?.().platform
  if (platform) {
    document.body.dataset.platform = platform
  }
}
