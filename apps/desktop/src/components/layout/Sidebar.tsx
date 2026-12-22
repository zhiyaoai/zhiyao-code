/**
 * 侧边栏容器：活动栏（文件树 / 搜索 / Git）+ 对应面板。
 *
 * 这是 IDE 的标准布局：左侧窄活动栏 + 右侧内容面板，
 * 活动栏底部是账号/设置入口（对齐 VS Code / Trae）。
 */

import { FileExplorer } from '@/components/explorer/FileExplorer'
import { GitPanel } from '@/components/git/GitPanel'
import { SearchPanel } from '@/components/search/SearchPanel'
import { SymbolSearchPanel } from '@/components/search/SymbolSearchPanel'
import {
  IconCodeStroked,
  IconFolderOpenStroked,
  IconSearchStroked,
} from '@/semi'
import { IconGitLinear } from '@/components/icons/LinearIcons'
import { useGitStore } from '@/stores/useGitStore'
import { useLayoutStore } from '@/stores/useLayoutStore'

import styles from './Sidebar.module.css'

type SidebarView = 'explorer' | 'search' | 'symbols' | 'git'

/**
 * 图标组件类型。
 *
 * 不能再用 `typeof IconFolderOpenStroked`：自绘图标（IconGitLinear）
 * 的 props 是自定义的 LinearIconProps，与 Semi 图标的联合类型不兼容。
 * 只取「能接受 size/className 并返回 ReactNode」这一共同契约。
 */
type ActivityIcon = (props: { size?: 'small' | 'default' | 'large'; className?: string }) => React.ReactNode

const ACTIVITIES: Array<{ id: SidebarView; icon: ActivityIcon; label: string }> = [
  { id: 'explorer', icon: IconFolderOpenStroked, label: '资源管理器' },
  { id: 'search', icon: IconSearchStroked, label: '全局搜索' },
  { id: 'symbols', icon: IconCodeStroked, label: '代码索引' },
  { id: 'git', icon: IconGitLinear, label: 'Git' },
]

export function Sidebar() {
  const sidebarView = useLayoutStore((s) => s.sidebarView)
  const setSidebarView = useLayoutStore((s) => s.setSidebarView)

  // Git 变更数徽标（对齐参考图活动栏的角标）：数据来自共享 store，
  // 与状态栏同一份，不会出现两处数字不一致。
  const gitStatus = useGitStore((s) => s.status)
  const changedCount =
    gitStatus?.isRepo && !gitStatus.clean ? gitStatus.files.length : 0

  return (
    <div className={styles.container}>
      <div className={styles.activityBar}>
        {ACTIVITIES.map((item) => {
          const Icon = item.icon
          const active = sidebarView === item.id
          // Git 图标带变更数角标（0 时不显示，避免噪音）
          const badge = item.id === 'git' && changedCount > 0 ? changedCount : null
          return (
            <button
              key={item.id}
              type="button"
              className={`${styles.activity} ${active ? styles.activityActive : ''}`}
              title={badge ? `${item.label}（${badge} 个文件有未提交更改）` : item.label}
              aria-label={badge ? `${item.label}，${badge} 个文件有未提交更改` : item.label}
              aria-pressed={active}
              onClick={() => setSidebarView(item.id)}
            >
              <Icon />
              {badge !== null && <span className={styles.activityBadge}>{badge}</span>}
            </button>
          )
        })}
      </div>

      {/* data-panel 供全局快捷键聚焦（Ctrl+Shift+E / Ctrl+Shift+F） */}
      <div className={styles.panel} data-panel={sidebarView}>
        {sidebarView === 'explorer' && <FileExplorer />}
        {sidebarView === 'search' && <SearchPanel />}
        {sidebarView === 'symbols' && <SymbolSearchPanel />}
        {sidebarView === 'git' && <GitPanel />}
      </div>
    </div>
  )
}
