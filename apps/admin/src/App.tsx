/**
 * Console 根组件（原管理后台 + C 端门户合并）。
 *
 * 路由状态机：
 * - 未登录：landing（落地页） / login / register
 * - 已登录：AdminLayout（工作区 + 按权限显示的管理区、运营区）
 *
 * B 端 C 化：一套应用覆盖个人、团队、平台运营三种身份，
 * 不再需要 portal（5175）与 admin（5174）两个独立站点。
 */

import { useState } from 'react'

import { AdminLayout } from '@/components/AdminLayout'
import { AuthorizePage } from '@/components/AuthorizePage'
import { LandingPage } from '@/components/LandingPage'
import { LoginPage } from '@/components/LoginPage'
import { RegisterPage } from '@/components/RegisterPage'
import { ConfigProvider, LOCALE_ZH_CN } from '@/semi'
import { useAuthStore } from '@/stores/useAuthStore'

type PublicRoute = 'landing' | 'login' | 'register' | 'authorize'

/** 是否处于设备授权流程（桌面端 / CLI 用浏览器登录时打开本页） */
function isAuthorizePath(): boolean {
  return window.location.pathname.replace(/\/+$/, '') === '/authorize'
}

/**
 * 路由状态机本体。
 *
 * 与 `ConfigProvider` 拆开是为了让 provider 始终包住**所有**路由，
 * 包括登录页与落地页——它们也用了 Semi 的 Button / Input，
 * 不包的话这些页面的组件文案与浮层行为会与其他页不一致。
 */
function ConsoleRoutes() {
  const token = useAuthStore((s) => s.token)
  const user = useAuthStore((s) => s.user)

  /*
   * 授权页优先于其他公开路由：
   * 它的 URL 是 /authorize?user_code=...，无论是否登录都要先渲染授权页
   * （未登录时由页面内部引导去登录，登录完成后回到这里）。
   */
  const [authorizeMode] = useState(isAuthorizePath)
  const [route, setRoute] = useState<PublicRoute>(authorizeMode ? 'authorize' : 'landing')

  /*
   * 授权流程里的登录成功后必须**回到授权页**，不能直接进工作台：
   * 用户的目的是给某个设备授权，登录只是中间步骤。
   */
  const showAuthorize =
    route === 'authorize' || (authorizeMode && route === 'login' && Boolean(token && user))

  if (showAuthorize) {
    return (
      <AuthorizePage
        onNeedLogin={() => setRoute('login')}
        onBack={() => {
          // 退出授权流程时清掉 /authorize 路径，否则刷新后又回到授权页
          window.history.replaceState(null, '', '/')
          setRoute('landing')
        }}
      />
    )
  }

  if (token && user) {
    return <AdminLayout />
  }

  if (route === 'login') {
    return (
      <LoginPage
        onBack={() => setRoute('landing')}
        onSwitchToRegister={() => setRoute('register')}
      />
    )
  }

  if (route === 'register') {
    return (
      <RegisterPage
        onBack={() => setRoute('landing')}
        onSwitchToLogin={() => setRoute('login')}
      />
    )
  }

  return (
    <LandingPage
      onLogin={() => setRoute('login')}
      onRegister={() => setRoute('register')}
    />
  )
}

export function App() {
  /*
   * ConfigProvider 做两件 CSS 变量做不到的事：
   * 1. locale：Semi 组件内置文案（分页「共 N 条」、空态、Modal 默认按钮、
   *    日期选择器）默认是英文，必须显式传中文包
   * 2. 浮层容器策略：Modal / SideSheet 内的 Select、Tooltip 默认挂到 body，
   *    滚动弹窗时浮层会与触发元素错位；统一由 ConfigProvider 收口
   */
  return (
    <ConfigProvider locale={LOCALE_ZH_CN}>
      <ConsoleRoutes />
    </ConfigProvider>
  )
}
