/**
 * Console 登录态。
 *
 * B 端 C 化：同一个 Console 服务个人用户、团队成员与平台运营，
 * 因此不再像旧版那样只允许 owner / admin 登录 ——
 * 普通成员也能登录查看自己的用量与订单，只是看不到管理区。
 *
 * token 持久化到 localStorage，刷新页面不丢失。
 */

import { create } from 'zustand'
import { persist } from 'zustand/middleware'

import {
  ApiError,
  DEFAULT_API_BASE,
  login as apiLogin,
  logout as apiLogout,
  registerBySms as apiRegister,
  sendSmsCode as apiSendSmsCode,
  setApiBase,
  setUnauthorizedHandler,
} from '@/lib/apiClient'

export interface ConsoleUser {
  id: number
  username: string
  displayName: string
  role: string
  isPlatformAdmin: boolean
}

export interface ConsoleTenant {
  id: number
  name: string
  slug: string
  type: string
}

interface AuthState {
  token: string | null
  user: ConsoleUser | null
  tenant: ConsoleTenant | null
  apiBase: string
  loading: boolean
  error: string | null

  setApiBase: (base: string) => void
  login: (params: { username: string; password: string; tenantSlug?: string }) => Promise<boolean>
  register: (params: { phone: string; code: string; password: string }) => Promise<boolean>
  sendSmsCode: (phone: string) => Promise<{ sent: boolean; debugCode?: string }>
  logout: () => Promise<void>
  clearError: () => void
}

export const useAuthStore = create<AuthState>()(
  persist(
    (set, get) => ({
      token: null,
      user: null,
      tenant: null,
      apiBase: DEFAULT_API_BASE,
      loading: false,
      error: null,

      setApiBase: (base) => {
        setApiBase(base)
        set({ apiBase: base })
      },

      login: async ({ username, password, tenantSlug }) => {
        set({ loading: true, error: null })
        try {
          setApiBase(get().apiBase)
          const result = await apiLogin({
            username,
            password,
            ...(tenantSlug ? { tenant_slug: tenantSlug } : {}),
          })

          set({
            token: result.access_token,
            user: {
              id: result.user.id,
              username: result.user.username,
              displayName: result.user.display_name,
              role: result.user.role,
              isPlatformAdmin: result.user.is_platform_admin,
            },
            tenant: {
              id: result.tenant.id,
              name: result.tenant.name,
              slug: result.tenant.slug,
              type: result.tenant.type,
            },
            loading: false,
          })
          return true
        } catch (err) {
          const message = err instanceof ApiError ? err.message : '登录失败'
          set({ loading: false, error: message })
          return false
        }
      },

      register: async ({ phone, code, password }) => {
        set({ loading: true, error: null })
        try {
          setApiBase(get().apiBase)
          const result = await apiRegister({ phone, code, password })

          set({
            token: result.access_token,
            user: {
              id: result.user.id,
              username: result.user.username,
              displayName: result.user.display_name,
              role: result.user.role,
              isPlatformAdmin: result.user.is_platform_admin,
            },
            tenant: {
              id: result.tenant.id,
              name: result.tenant.name,
              slug: result.tenant.slug,
              type: result.tenant.type,
            },
            loading: false,
          })
          return true
        } catch (err) {
          const message = err instanceof ApiError ? err.message : '注册失败'
          set({ loading: false, error: message })
          return false
        }
      },

      sendSmsCode: async (phone) => {
        setApiBase(get().apiBase)
        const result = await apiSendSmsCode(phone, 'register')
        return {
          sent: result.sent,
          ...(result.debug_code ? { debugCode: result.debug_code } : {}),
        }
      },

      logout: async () => {
        const token = get().token
        if (token) {
          try {
            await apiLogout(token)
          } catch {
            // 登出失败不影响本地清理
          }
        }
        set({ token: null, user: null, tenant: null })
      },

      clearError: () => set({ error: null }),
    }),
    {
      name: 'zywork:console:auth',
      partialize: (state) => ({
        token: state.token,
        apiBase: state.apiBase,
        user: state.user,
        tenant: state.tenant,
      }),
    },
  ),
)

/*
 * 登录态失效的统一出口。
 *
 * token 过期后任何请求都会 401，如果各页面各自 Toast 提示，用户只会看到
 * 一串「请求失败（401）」而页面停在原地。这里直接清掉 token 与用户信息，
 * App 会根据 token / user 为空自动切回落地页。
 */
setUnauthorizedHandler(() => {
  const { token } = useAuthStore.getState()
  if (!token) return
  useAuthStore.setState({ token: null, user: null, tenant: null, error: '登录已过期，请重新登录' })
})
