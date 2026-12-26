/**
 * 认证状态。
 *
 * 登录方式：浏览器授权（设备码流程，见 docs/05-API规范.md）。
 * 客户端从不接触用户密码，只拿授权后的 access_token。
 *
 * token 持久化到 localStorage（Electron 渲染进程环境）。
 * 注意：生产环境应使用 safeStorage 加密，此处为 P1 骨架阶段实现。
 */

import { create } from 'zustand'
import { persist } from 'zustand/middleware'

import {
  ApiError,
  DEFAULT_API_BASE,
  fetchMe,
  logout as apiLogout,
  pollDeviceAuth,
  setApiBase,
  setUnauthorizedHandler,
  startDeviceAuth,
} from '@/lib/apiClient'

export interface AuthUser {
  id: number
  username: string
  displayName: string
  role: string
}

export interface AuthTenant {
  id: number
  name: string
  slug: string
  type: string
}

/** 进行中的设备授权（用于登录页展示短码与轮询间隔） */
export interface PendingDevice {
  deviceCode: string
  userCode: string
  verificationUri: string
  verificationUriComplete: string
  interval: number
  expiresAt: number
}

/** 轮询结果：登录页据此决定是否继续轮询 */
export type PollStatus = 'pending' | 'authorized' | 'failed' | 'idle'

interface AuthState {
  token: string | null
  user: AuthUser | null
  tenant: AuthTenant | null
  apiBase: string
  loading: boolean
  error: string | null
  device: PendingDevice | null

  setApiBase: (base: string) => void
  startDeviceLogin: () => Promise<boolean>
  pollDeviceLogin: () => Promise<PollStatus>
  cancelDeviceLogin: () => void
  logout: () => Promise<void>
  restore: () => Promise<void>
  clearError: () => void
}

/** 客户端名：展示在浏览器授权页上，让用户确认是谁在请求登录 */
function clientLabel(): string {
  const platform = window.desktopAPI?.getAppInfo?.().platform
  if (platform) return `Zhiyao Code 桌面端（${platform}）`
  return 'Zhiyao Code 桌面端（浏览器调试）'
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
      device: null,

      setApiBase: (base) => {
        setApiBase(base)
        set({ apiBase: base })
      },

      startDeviceLogin: async () => {
        set({ loading: true, error: null })
        try {
          setApiBase(get().apiBase)
          const result = await startDeviceAuth(clientLabel())
          set({
            device: {
              deviceCode: result.device_code,
              userCode: result.user_code,
              verificationUri: result.verification_uri,
              verificationUriComplete: result.verification_uri_complete,
              interval: result.interval,
              expiresAt: Date.now() + result.expires_in * 1000,
            },
            loading: false,
          })
          return true
        } catch (err) {
          const message =
            err instanceof ApiError
              ? err.message
              : '无法连接后端：请确认服务已启动，且当前页面地址在后端 CORS 白名单内'
          set({ loading: false, error: message })
          return false
        }
      },

      pollDeviceLogin: async () => {
        const device = get().device
        if (!device) return 'idle'

        // 本地先判过期，避免无意义的请求
        if (Date.now() > device.expiresAt) {
          set({ device: null, error: '授权已过期，请重新发起登录' })
          return 'failed'
        }

        setApiBase(get().apiBase)
        try {
          const result = await pollDeviceAuth(device.deviceCode)
          if (result.status === 'authorization_pending') {
            // 后端可能要求放慢轮询
            set({
              device: { ...device, interval: result.interval },
            })
            return 'pending'
          }

          set({
            token: result.access_token,
            user: {
              id: result.user.id,
              username: result.user.username,
              displayName: result.user.display_name,
              role: result.user.role,
            },
            tenant: {
              id: result.tenant.id,
              name: result.tenant.name,
              slug: result.tenant.slug,
              type: result.tenant.type,
            },
            device: null,
            error: null,
          })
          return 'authorized'
        } catch (err) {
          // 授权被拒 / 过期 / 已使用：终止轮询并给出原因
          const message = err instanceof ApiError ? err.message : '授权失败'
          set({ device: null, error: message })
          return 'failed'
        }
      },

      cancelDeviceLogin: () => set({ device: null, error: null }),

      logout: async () => {
        const token = get().token
        if (token) {
          try {
            await apiLogout(token)
          } catch {
            // 登出失败不影响本地清理
          }
        }
        set({ token: null, user: null, tenant: null, device: null })
      },

      restore: async () => {
        const token = get().token
        if (!token) return

        setApiBase(get().apiBase)
        try {
          const me = await fetchMe(token)
          set({
            user: {
              id: me.user.id,
              username: me.user.username,
              displayName: me.user.display_name,
              role: me.user.role,
            },
            tenant: me.tenant
              ? {
                  id: me.tenant.id,
                  name: me.tenant.name,
                  slug: me.tenant.slug,
                  type: me.tenant.type,
                }
              : null,
          })
        } catch {
          // token 失效，清理登录态
          set({ token: null, user: null, tenant: null })
        }
      },

      clearError: () => set({ error: null }),
    }),
    {
      name: 'zhiyao:auth',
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
 * 登录态失效的统一出口（与管理端同一套做法）。
 *
 * token 失效后任何请求都会 401，若各页面各自 Toast 提示，用户只会看到
 * 一串「请求失败（401）」而界面停在原地、仍显示已登录——从体感上就是
 * 「动不动又要重新登录」，而且还得手动退出才能重登。
 *
 * 这里直接清掉 token 与用户信息，登录页据 token 为空自动出现。
 * device 一并清空：设备授权码在登录成功后已无用，留着只会让
 * 登录页误以为还在轮询。
 */
setUnauthorizedHandler(() => {
  const { token } = useAuthStore.getState()
  if (!token) return
  useAuthStore.setState({
    token: null,
    user: null,
    tenant: null,
    device: null,
    error: '登录已过期，请重新登录',
  })
})
