/**
 * 登录态（移动审批台）。
 */

import { create } from 'zustand'
import { persist } from 'zustand/middleware'

import {
  ApiError,
  DEFAULT_API_BASE,
  login as apiLogin,
  logout as apiLogout,
  setApiBase,
  setUnauthorizedHandler,
} from '@/lib/apiClient'

interface AuthState {
  token: string | null
  username: string | null
  apiBase: string
  loading: boolean
  error: string | null

  setApiBase: (base: string) => void
  login: (username: string, password: string) => Promise<boolean>
  logout: () => Promise<void>
  clearError: () => void
}

export const useAuthStore = create<AuthState>()(
  persist(
    (set, get) => ({
      token: null,
      username: null,
      apiBase: DEFAULT_API_BASE,
      loading: false,
      error: null,
      setApiBase: (base) => {
        setApiBase(base)
        set({ apiBase: base })
      },

      login: async (username, password) => {
        set({ loading: true, error: null })
        try {
          setApiBase(get().apiBase)
          const result = await apiLogin({ username, password })
          set({
            token: result.access_token,
            username: result.user.display_name || result.user.username,
            loading: false,
          })
          return true
        } catch (err) {
          set({
            loading: false,
            error: err instanceof ApiError ? err.message : '登录失败',
          })
          return false
        }
      },

      logout: async () => {
        const token = get().token
        if (token) {
          try {
            await apiLogout(token)
          } catch {
            // 忽略登出失败
          }
        }
        set({ token: null, username: null })
      },

      clearError: () => set({ error: null }),
    }),
    {
      name: 'zhiyao:mobile:auth',
      partialize: (state) => ({
        token: state.token,
        apiBase: state.apiBase,
        username: state.username,
      }),
    },
  ),
)

/*
 * 登录态失效的统一出口。
 *
 * token 过期后任何请求都会 401，如果各页面各自 Toast 提示，用户只会看到
 * 一串「请求失败（401）」而页面停在原地。这里直接清掉 token，
 * App 会根据 token 为空自动切回登录页。
 */
setUnauthorizedHandler(() => {
  const { token } = useAuthStore.getState()
  if (!token) return
  useAuthStore.setState({ token: null, username: null, error: '登录已过期，请重新登录' })
})
