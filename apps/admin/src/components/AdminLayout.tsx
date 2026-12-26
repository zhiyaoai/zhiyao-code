/**
 * Console 主布局：左侧导航 + 右侧内容。
 *
 * 骨架用 Semi 的 `Layout` + `Nav`，不再自建侧栏：
 * - 折叠、Tooltip、键盘导航、无障碍属性都由 Semi 提供
 * - 只保留品牌区、用户区、内容区三块自有样式
 *
 * C 端产品的权限边界只有两种身份：
 * - 普通用户：个人中心 + 用量分析（看自己的积分与用量）
 * - 平台管理员：额外拥有模型与 Key、Key 健康、审计日志、平台运营、系统设置
 *
 * 为什么不用 owner/admin 判权：C 端一个用户一个工作区，注册即 owner，
 * 用租户角色判权等于对所有用户开放。真正的边界是 is_platform_admin。
 */

import { useState } from 'react'

import { ModelsPage } from '@/components/ModelsPage'
import {
  Button,
  IconBellStroked,
  IconComponentStroked,
  IconCreditCardStroked,
  IconKeyStroked,
  IconSettingStroked,
  IconUserStroked,
  Layout,
  Nav,
} from '@/semi'
import { useAuthStore } from '@/stores/useAuthStore'

import styles from './AdminLayout.module.css'

import { AuditPage } from './pages/AuditPage'
import { DashboardPage } from './pages/DashboardPage'
import { KeysPage } from './pages/KeysPage'
import { OpsPage } from './pages/OpsPage'
import { PlansPage } from './pages/PlansPage'
import { SettingsPage } from './pages/SettingsPage'
import { SkillsPage } from './pages/SkillsPage'
import { WorkspacePage } from './pages/WorkspacePage'

type NavKey =
  | 'workspace'
  | 'dashboard'
  | 'plans'
  | 'models'
  | 'keys'
  | 'audit'
  | 'skills'
  | 'ops'
  | 'settings'

interface NavEntry {
  key: NavKey
  label: string
  /** 线性图标组件；与桌面端同一套图标规范（优先 *Stroked） */
  icon: (props: { size?: 'small' | 'default' | 'large' }) => React.ReactNode
}

/**
 * 所有登录用户可见。
 *
 * 「订阅套餐」放在个人中心之后：它是 C 端转化路径的终点，
 * 用户先看余额与用量（个人中心），发现不够再进订阅页。
 */
const WORKSPACE_ITEMS: NavEntry[] = [
  { key: 'workspace', label: '个人中心', icon: IconUserStroked },
  { key: 'plans', label: '订阅套餐', icon: IconCreditCardStroked },
  { key: 'dashboard', label: '用量分析', icon: IconCreditCardStroked },
]

/** 仅平台管理员可见：模型池、Key 运维、技能、审计 */
const PLATFORM_ITEMS: NavEntry[] = [
  { key: 'models', label: '模型与 Key', icon: IconKeyStroked },
  { key: 'keys', label: 'Key 健康', icon: IconKeyStroked },
  { key: 'skills', label: '技能管理', icon: IconComponentStroked },
  { key: 'audit', label: '审计日志', icon: IconBellStroked },
]

/** 仅平台管理员可见：平台运营与系统配置 */
const OPS_ITEMS: NavEntry[] = [
  { key: 'ops', label: '平台运营', icon: IconCreditCardStroked },
  { key: 'settings', label: '系统设置', icon: IconSettingStroked },
]

/** 把 NavEntry 转成 Semi Nav 需要的 items 形态 */
function toNavItems(items: NavEntry[]) {
  return items.map((item) => {
    const Icon = item.icon
    return {
      itemKey: item.key,
      text: item.label,
      icon: <Icon size="small" />,
    }
  })
}

export function AdminLayout() {
  const [nav, setNav] = useState<NavKey>('workspace')
  const user = useAuthStore((s) => s.user)
  const tenant = useAuthStore((s) => s.tenant)
  const logout = useAuthStore((s) => s.logout)

  const isAdmin = Boolean(user?.isPlatformAdmin)

  /*
   * Semi 的 className 类型是 `string`（非可选），而项目开了
   * exactOptionalPropertyTypes，`string | undefined` 不能直接传。
   * CSS Modules 的索引签名在严格模式下是 `string | undefined`，
   * 所以统一走这个 helper 收窄。
   */
  const cls = (name: string): string => styles[name] ?? ''

  return (
    <Layout className={cls('page')}>
      <Layout.Sider className={cls('sider')}>
        {/* 品牌区：Semi Nav 不提供，作为 Sider 的固定头部 */}
        <div className={styles.brand}>
          <div className={styles.logo}>Z</div>
          <div className={styles.brandText}>
            <span>Zhiyao Code</span>
            <span className={styles.brandSub}>AI 编程助手</span>
          </div>
        </div>

        {/*
          Nav：导航本体交给 Semi。
          - 用 children 形态（Nav.Item）而不是 items 数组，
            因为分组标题需要自定义渲染，Semi 的 items 不支持分组小标题。
          - selectedKeys 受控，与右侧内容区共享同一个 nav 状态。
          - **不用 Nav 的 footer 插槽**：footer 在 Nav 内部，会跟导航一起
            滚动。导航项多到需要滚动时（视口 485px 高就会），
            footer 会浮在中部并盖住「系统设置」等最后几项（实测重叠）。
            用户区改为 Sider 的直接子节点，作为独立的 flex 尾部，永不滚动。
        */}
        <Nav
          className={cls('nav')}
          mode="vertical"
          defaultSelectedKeys={['workspace']}
          selectedKeys={[nav]}
          onSelect={(data) => setNav(data.itemKey as NavKey)}
        >
          {toNavItems(WORKSPACE_ITEMS).map((item) => (
            <Nav.Item key={String(item.itemKey)} itemKey={item.itemKey} text={item.text} icon={item.icon} />
          ))}

          {isAdmin && (
            <Nav.Sub itemKey="platform-group" text="平台管理">
              {toNavItems(PLATFORM_ITEMS).map((item) => (
                <Nav.Item key={String(item.itemKey)} itemKey={item.itemKey} text={item.text} icon={item.icon} />
              ))}
            </Nav.Sub>
          )}

          {isAdmin && (
            /*
             * 分组 key 必须与子项 key 区分开。
             *
             * 之前写成 itemKey="ops"，而 OPS_ITEMS 里第一项也是 key: 'ops'，
             * 两个元素共用同一个 key：Semi Nav 用 itemKey 做唯一标识，
             * 导致「平台运营」分组标题与子项同时被判为选中，
             * 且点击时状态错乱——表现就是「点了切不过去」。
             */
            <Nav.Sub itemKey="ops-group" text="平台运营">
              {toNavItems(OPS_ITEMS).map((item) => (
                <Nav.Item key={String(item.itemKey)} itemKey={item.itemKey} text={item.text} icon={item.icon} />
              ))}
            </Nav.Sub>
          )}
        </Nav>

        {/* 用户区：Sider 的直接子节点，固定贴底，不随导航滚动 */}
        <div className={styles.sidebarFooter}>
          <div className={styles.userInfo}>
            <div className={styles.userName}>{user?.displayName || user?.username}</div>
            <div className={styles.tenantName}>{tenant?.name}</div>
          </div>
          <Button size="small" theme="borderless" onClick={() => void logout()}>
            退出
          </Button>
        </div>
      </Layout.Sider>

      <Layout.Content className={cls('main')}>
        {nav === 'workspace' && <WorkspacePage onNavigatePlans={() => setNav('plans')} />}
        {nav === 'plans' && <PlansPage />}
        {nav === 'dashboard' && <DashboardPage />}
        {nav === 'models' && <ModelsPage />}
        {nav === 'keys' && <KeysPage />}
        {nav === 'skills' && <SkillsPage />}
        {nav === 'audit' && <AuditPage />}
        {nav === 'ops' && <OpsPage />}
        {nav === 'settings' && <SettingsPage />}
      </Layout.Content>
    </Layout>
  )
}
