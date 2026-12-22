/**
 * 移动端 Web 审批台主应用。
 *
 * 形态决策（docs/01-PRD.md §4.4）：响应式 Web，不做原生 App。
 * 路由用状态机实现（页面少，不引入 react-router）：
 * login / tasks / detail / usage
 */

import { useState } from 'react'

import zhCN from '@douyinfe/semi-ui/lib/es/locale/source/zh_CN'

import { LoginPage } from '@/components/LoginPage'
import { TaskDetailPage } from '@/components/TaskDetailPage'
import { TaskListPage } from '@/components/TaskListPage'
import { UsagePage } from '@/components/UsagePage'
import { ConfigProvider } from '@/semi'
import { useAuthStore } from '@/stores/useAuthStore'

type MobileRoute = { name: 'tasks' } | { name: 'detail'; taskId: string } | { name: 'usage' }

export function App() {
  const token = useAuthStore((s) => s.token)
  const [route, setRoute] = useState<MobileRoute>({ name: 'tasks' })

  return (
    <ConfigProvider locale={zhCN}>
      {!token ? (
        <LoginPage />
      ) : route.name === 'detail' ? (
        <TaskDetailPage taskId={route.taskId} onBack={() => setRoute({ name: 'tasks' })} />
      ) : route.name === 'usage' ? (
        <UsagePage onBack={() => setRoute({ name: 'tasks' })} />
      ) : (
        <TaskListPage
          onOpenTask={(taskId) => setRoute({ name: 'detail', taskId })}
          onOpenUsage={() => setRoute({ name: 'usage' })}
        />
      )}
    </ConfigProvider>
  )
}
