/**
 * 明暗主题状态。
 *
 * 只存偏好；实际的 DOM 属性与 Electron 窗口色由 syncThemeEffects 应用。
 * 持久化 key 'zhiyao:theme' 与 lib/theme.readStoredTheme 对齐。
 */

import { create } from 'zustand'
import { persist } from 'zustand/middleware'

import { applyTheme, readStoredTheme, THEME_CHROME, TITLEBAR_HEIGHT, type ThemeMode } from '@/lib/theme'

interface ThemeState {
  theme: ThemeMode
  setTheme: (theme: ThemeMode) => void
  toggleTheme: () => void
}

export const useThemeStore = create<ThemeState>()(
  persist(
    (set, get) => ({
      theme: readStoredTheme(),
      /*
       * 切换主题时**同步**改 body 上的 theme-mode 属性。
       *
       * 为什么不能只靠 App 的 useEffect：React 的 effect 是子组件先于
       * 父组件执行。TerminalPanel 的 [theme] effect 会调用
       * buildTerminalTheme()，用 getComputedStyle 读 --text-primary 等变量；
       * 若此时 App 的 effect 还没跑，body 上仍是旧主题，终端就会读到
       * 旧颜色——表现是「切换主题后终端配色慢一拍 / 停在上一档」。
       *
       * 在 set 之前同步写属性，保证任何组件重新渲染或读 computed style
       * 时，DOM 已经是新主题。applyTheme 是幂等的，App 的
       * syncThemeEffects 再调用一次也无副作用。
       */
      setTheme: (theme) => {
        applyTheme(theme)
        set({ theme })
      },
      toggleTheme: () => {
        const next = get().theme === 'dark' ? 'light' : 'dark'
        applyTheme(next)
        set({ theme: next })
      },
    }),
    {
      name: 'zhiyao:theme',
      partialize: (state) => ({ theme: state.theme }),
    },
  ),
)

/** 把主题应用到 DOM 与窗口外壳（渲染层是唯一事实来源） */
export function syncThemeEffects(theme: ThemeMode): void {
  applyTheme(theme)
  const chrome = THEME_CHROME[theme]
  void window.desktopAPI?.window?.setChrome({
    backgroundColor: chrome.background,
    overlayColor: chrome.overlay,
    overlaySymbolColor: chrome.symbol,
    titleBarHeight: TITLEBAR_HEIGHT,
  })
}
