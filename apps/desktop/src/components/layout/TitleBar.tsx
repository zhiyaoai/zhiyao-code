/**
 * 标题栏：logo + 菜单 + 项目名 + 竖线 + 搜索 + 右侧操作区。
 *
 * 布局分段（对齐 Trae）：
 *   [logo] [菜单组] │ [项目名] │ [搜索]        [折叠] [头像]
 *
 * 设计要点：
 * - 左侧折叠按钮放在菜单右侧，用于快速收起各栏（第 7 条需求）
 * - 搜索框去背景，只保留图标 + 占位文字 + 快捷键（第 6 条）
 * - 头像点击弹出「额度 / 个人设置 / 个人操作 / 个人权益」（第 8 条）
 */

import { useCallback, useEffect, useRef, useState } from 'react'

import logoUrl from '@/assets/logo.png'
import { shortcutLabel } from '@/hooks/useGlobalShortcuts'
import { detectTestCommand } from '@/lib/testCommand'
import { IconSearchStroked, IconSettingStroked, Toast } from '@/semi'
import {
  IconPanelBottomLinear,
  IconPanelLeftLinear,
  IconPanelRightLinear,
  IconSparklesLinear,
} from '@/components/icons/LinearIcons'
import { fetchQuota } from '@/lib/apiClient'
import { zoomBy, zoomReset } from '@/lib/zoom'
import { pickFolderAndOpen } from '@/lib/workspace'
import { useAuthStore } from '@/stores/useAuthStore'
import { useLayoutStore } from '@/stores/useLayoutStore'
import { useTabsStore } from '@/stores/useTabsStore'
import { useTerminalStore } from '@/stores/useTerminalStore'
import { useThemeStore } from '@/stores/useThemeStore'
import { useWorkspaceStore } from '@/stores/useWorkspaceStore'

import styles from './TitleBar.module.css'

export interface TitleBarProps {
  /** 打开命令面板（同时承担全局搜索入口） */
  onOpenPalette: () => void
}

type MenuId = 'file' | 'run' | 'view' | 'terminal' | 'help'

interface MenuEntry {
  key: string
  label: string
  shortcut?: string
  disabled?: boolean
  divider?: boolean
  onClick?: () => void
}

export function TitleBar({ onOpenPalette }: TitleBarProps) {
  const projectRoot = useWorkspaceStore((s) => s.projectRoot)
  const activeFile = useWorkspaceStore((s) => s.activeFile)
  const saveFile = useWorkspaceStore((s) => s.saveFile)
  const clearProject = useWorkspaceStore((s) => s.clearProject)

  const theme = useThemeStore((s) => s.theme)
  const toggleTheme = useThemeStore((s) => s.toggleTheme)

  const user = useAuthStore((s) => s.user)
  const tenant = useAuthStore((s) => s.tenant)
  const token = useAuthStore((s) => s.token)
  const logout = useAuthStore((s) => s.logout)

  const terminalVisible = useLayoutStore((s) => s.terminalVisible)
  const setTerminalVisible = useLayoutStore((s) => s.setTerminalVisible)
  const toggleSidebar = useLayoutStore((s) => s.toggleSidebar)
  const toggleChat = useLayoutStore((s) => s.toggleChat)
  const toggleTerminal = useLayoutStore((s) => s.toggleTerminal)
  const sidebarCollapsed = useLayoutStore((s) => s.sidebarCollapsed)
  const chatCollapsed = useLayoutStore((s) => s.chatCollapsed)

  const [openMenu, setOpenMenu] = useState<MenuId | null>(null)
  const [menuPos, setMenuPos] = useState<{ left: number; top: number } | null>(null)
  const [userMenuOpen, setUserMenuOpen] = useState(false)
  const [quota, setQuota] = useState<{ balance: number; unlimited: boolean } | null>(null)
  const openSettings = useLayoutStore((s) => s.openSettings)

  const btnRefs = useRef<Partial<Record<MenuId, HTMLButtonElement | null>>>({})
  const panelRef = useRef<HTMLDivElement>(null)
  const userBtnRef = useRef<HTMLButtonElement>(null)
  const userPanelRef = useRef<HTMLDivElement>(null)

  const projectName = projectRoot ? projectRoot.split(/[\\/]/).pop() : null
  const isDesktop = Boolean(window.desktopAPI)

  const displayName = user?.displayName || user?.username || ''
  const initial = displayName.slice(0, 1).toUpperCase() || '?'

  // 拉取额度（挂载时一次 + 用户菜单打开时刷新，避免常驻轮询）
  const refreshQuota = useCallback(async () => {
    if (!token) return
    try {
      const q = await fetchQuota(token)
      setQuota({ balance: q.balance, unlimited: q.unlimited })
    } catch {
      setQuota(null)
    }
  }, [token])

  /*
   * 挂载即拉一次：积分常驻显示在标题栏右侧（参考图 1），
   * 不能只在打开用户菜单时才请求，否则首屏是「—」。
   * 不做定时轮询：额度变化只发生在对话消耗后，而对话结束会触发
   * 用户菜单或页面重渲染，再拉一次即可，轮询只会白耗请求。
   */
  useEffect(() => {
    void refreshQuota()
  }, [refreshQuota])

  useEffect(() => {
    if (userMenuOpen) void refreshQuota()
  }, [userMenuOpen, refreshQuota])

  // 菜单打开时：点击外部 / Esc 关闭
  useEffect(() => {
    if (!openMenu) return
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node
      if (panelRef.current?.contains(t)) return
      if (Object.values(btnRefs.current).some((b) => b?.contains(t))) return
      setOpenMenu(null)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpenMenu(null)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [openMenu])

  // 用户菜单：点击外部 / Esc 关闭
  useEffect(() => {
    if (!userMenuOpen) return
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node
      if (userPanelRef.current?.contains(t)) return
      if (userBtnRef.current?.contains(t)) return
      setUserMenuOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setUserMenuOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [userMenuOpen])

  const toggleMenu = (id: MenuId) => {
    if (openMenu === id) {
      setOpenMenu(null)
      return
    }
    const btn = btnRefs.current[id]
    const header = btn?.closest('header')
    // 以标题栏底边为基准，而不是按钮底边：
    // 按钮在标题栏里垂直居中，用它的 bottom 会让菜单压住标题栏边缘。
    const rect = header?.getBoundingClientRect()
    if (rect) setMenuPos({ left: btn!.getBoundingClientRect().left, top: rect.bottom + 4 })
    setOpenMenu(id)
  }

  const closeWindow = () => {
    if (window.desktopAPI?.window) window.desktopAPI.window.close()
    else window.close()
  }

  /**
   * 运行项目测试：识别生态后在集成终端里执行。
   *
   * 识别不到时明确提示，不静默失败——菜单点了没反应比报错更让人困惑。
   * 之所以走终端而不是 shell.runCommand：测试往往要跑很久，
   * 在终端里用户能看到实时输出，也能 Ctrl+C 中断。
   */
  const runProjectTests = async () => {
    const fsApi = window.desktopAPI?.fs
    if (!fsApi || !projectRoot) return

    const command = await detectTestCommand(fsApi, projectRoot)
    if (!command) {
      Toast.warning('未识别到测试命令（package.json 无 test 脚本 / 非 pytest、go、cargo 项目）')
      return
    }

    if (!terminalVisible) setTerminalVisible(true)
    const id = useTerminalStore.getState().create()
    useTerminalStore.getState().queueCommand(id, command)
  }

  /*
   * 菜单项里的快捷键文案一律从 SHORTCUTS 取（shortcutLabel），
   * 不再手写 "Ctrl O"。手写会和真实键位脱节——之前 7 个文件各写一份，
   * 改键位时必须逐个找，漏一个就出现「菜单写着 A、按 B 才生效」。
   */
  const menus: Array<{ id: MenuId; label: string; items: MenuEntry[] }> = [
    {
      id: 'file',
      label: '文件',
      items: [
        {
          key: 'open',
          label: '打开文件夹…',
          shortcut: shortcutLabel('openFolder'),
          onClick: () => void pickFolderAndOpen(),
        },
        { key: 'sep1', label: '', divider: true },
        {
          key: 'save',
          label: '保存文件',
          shortcut: shortcutLabel('saveFile'),
          disabled: !activeFile,
          onClick: () => {
            if (activeFile) void saveFile(activeFile)
          },
        },
        { key: 'sep2', label: '', divider: true },
        { key: 'closeProject', label: '关闭项目', disabled: !projectRoot, onClick: clearProject },
        { key: 'sep3', label: '', divider: true },
        { key: 'quit', label: '退出窗口', onClick: closeWindow },
      ],
    },
    {
      id: 'run',
      label: '运行',
      items: [
        /*
         * 运行测试：直接调 detectTestCommand 识别项目生态，
         * 用户不需要知道这个项目该敲 npm test 还是 pytest。
         * 这是「运行」菜单唯一真正有增量价值的能力——
         * 撤销/复制/粘贴这类条目编辑器原生快捷键已覆盖，
         * 加进菜单只是把同样的能力再列一遍，属于冗余。
         */
        {
          key: 'test',
          label: '运行测试',
          disabled: !projectRoot,
          onClick: () => void runProjectTests(),
        },
        { key: 'sep1', label: '', divider: true },
        {
          key: 'terminalHere',
          label: '在项目根目录打开终端',
          disabled: !projectRoot,
          onClick: () => {
            if (!terminalVisible) setTerminalVisible(true)
            useTerminalStore.getState().create(projectRoot ?? undefined)
          },
        },
      ],
    },
    {
      id: 'view',
      label: '查看',
      items: [
        {
          key: 'sidebar',
          label: '切换侧边栏',
          shortcut: shortcutLabel('toggleSidebar'),
          onClick: toggleSidebar,
        },
        { key: 'chat', label: '切换 AI 面板', onClick: toggleChat },
        {
          key: 'terminal',
          label: '切换终端面板',
          shortcut: shortcutLabel('toggleTerminal'),
          onClick: toggleTerminal,
        },
        { key: 'sep1', label: '', divider: true },
        {
          key: 'browser',
          label: '新建浏览器标签',
          onClick: () => {
            // 打开一个空白浏览器标签，用户可在地址栏输入网址
            useTabsStore.getState().openBrowserTab('about:blank', '新标签页')
          },
        },
        {
          key: 'theme',
          label: theme === 'dark' ? '切换到浅色主题' : '切换到深色主题',
          onClick: toggleTheme,
        },
        { key: 'zoomIn', label: '放大', shortcut: shortcutLabel('zoomIn'), onClick: () => void zoomBy(0.1) },
        { key: 'zoomOut', label: '缩小', shortcut: shortcutLabel('zoomOut'), onClick: () => void zoomBy(-0.1) },
        {
          key: 'zoomReset',
          label: '重置缩放',
          shortcut: shortcutLabel('zoomReset'),
          onClick: () => void zoomReset(),
        },
        { key: 'sep2', label: '', divider: true },
        {
          key: 'palette',
          label: '命令面板',
          shortcut: shortcutLabel('commandPalette'),
          onClick: onOpenPalette,
        },
      ],
    },
    {
      id: 'terminal',
      label: '终端',
      items: [
        {
          key: 'show',
          label: '显示终端面板',
          shortcut: shortcutLabel('toggleTerminal'),
          disabled: terminalVisible,
          onClick: () => setTerminalVisible(true),
        },
        {
          key: 'new',
          label: '新建终端',
          shortcut: shortcutLabel('newTerminal'),
          onClick: () => {
            // 新建前先确保面板可见，否则建了也看不见
            if (!terminalVisible) setTerminalVisible(true)
            useTerminalStore.getState().create()
          },
        },
        { key: 'sep1', label: '', divider: true },
        {
          key: 'devtools',
          label: '开发者工具',
          shortcut: shortcutLabel('devTools'),
          disabled: !isDesktop,
          onClick: () => void window.desktopAPI?.window.openDevTools(),
        },
      ],
    },
    {
      id: 'help',
      label: '帮助',
      items: [{ key: 'settings', label: '设置…', shortcut: shortcutLabel('openSettings'), onClick: openSettings }],
    },
  ]

  const activeEntries = openMenu ? menus.find((m) => m.id === openMenu)?.items ?? [] : []

  return (
    <header className={styles.bar}>
      <div className={styles.left}>
        <img className={styles.logo} src={logoUrl} alt="Zhiyao Code" />
        <span className={styles.brand}>Zhiyao Code</span>

        {/* 竖线：品牌区与菜单区分隔（第 6 条需求） */}
        <span className={styles.divider} aria-hidden />

        {menus.map((menu) => (
          <button
            key={menu.id}
            type="button"
            ref={(el) => {
              btnRefs.current[menu.id] = el
            }}
            className={`${styles.menuButton} ${openMenu === menu.id ? styles.menuButtonOpen : ''}`}
            aria-haspopup="menu"
            aria-expanded={openMenu === menu.id}
            onClick={() => toggleMenu(menu.id)}
          >
            {menu.label}
          </button>
        ))}

        {/* 竖线：菜单组与项目组分隔（第 9 条需求） */}
        <span className={styles.divider} aria-hidden />

        {/* 项目组：项目名（第 9 条需求，与菜单、搜索三组等距排列） */}
        {projectName && (
          <span className={styles.project} title={projectRoot ?? ''}>
            {projectName}
          </span>
        )}

        {/* 竖线：项目组与搜索组分隔 */}
        <span className={styles.divider} aria-hidden />

        {/* 搜索入口：无底色，只有图标 + 占位文字 + 快捷键（第 6 条需求） */}
        <button
          type="button"
          className={styles.searchBox}
          onClick={onOpenPalette}
          title={`搜索文件与命令（${shortcutLabel('commandPalette')}）`}
        >
          <IconSearchStroked size="small" />
          <span className={styles.searchPlaceholder}>搜索文件与命令</span>
          <kbd className={styles.searchKbd}>{shortcutLabel('commandPalette')}</kbd>
        </button>
      </div>

      <div className={styles.right}>
        {/*
          分栏布局按钮组（参考图 1）：三个「窗口分格」图标，
          分别控制 左侧边栏 / 下方终端 / 右侧 AI 面板。
          图标本身是「分格示意」，激活态表示该栏当前展开，
          比原来用「侧栏 / 气泡」两种语义不同的图标更成体系。
        */}
        <button
          type="button"
          className={`${styles.iconButton} ${!sidebarCollapsed ? styles.iconButtonActive : ''}`}
          title={`${sidebarCollapsed ? '展开' : '折叠'}左侧边栏（${shortcutLabel('toggleSidebar')}）`}
          aria-label="切换左侧边栏"
          aria-pressed={!sidebarCollapsed}
          onClick={toggleSidebar}
        >
          <IconPanelLeftLinear size="small" />
        </button>
        <button
          type="button"
          className={`${styles.iconButton} ${terminalVisible ? styles.iconButtonActive : ''}`}
          title={terminalVisible ? '收起终端面板' : '展开终端面板'}
          aria-label="切换终端面板"
          aria-pressed={terminalVisible}
          onClick={toggleTerminal}
        >
          <IconPanelBottomLinear size="small" />
        </button>
        <button
          type="button"
          className={`${styles.iconButton} ${!chatCollapsed ? styles.iconButtonActive : ''}`}
          title={chatCollapsed ? '展开右侧 AI 面板' : '折叠右侧 AI 面板'}
          aria-label="切换右侧 AI 面板"
          aria-pressed={!chatCollapsed}
          onClick={toggleChat}
        >
          <IconPanelRightLinear size="small" />
        </button>

        <span className={styles.divider} aria-hidden />

        {/* 设置入口（参考图 1 的齿轮）：与用户菜单里的「个人设置」同一目标 */}
        <button
          type="button"
          className={styles.iconButton}
          title={`设置（${shortcutLabel('openSettings')}）`}
          aria-label="设置"
          onClick={openSettings}
        >
          <IconSettingStroked size="small" />
        </button>

        {/*
          积分：常驻显示（参考图 1 的「✦ 166」）。
          不放在用户菜单里——额度是高频关注的信息，藏进二级菜单
          要两次点击才能看到。图标用 ✦ 语义（额度 / 权益），
          数字用等宽 + tabular-nums，位数变化时不抖动。
        */}
        <span className={styles.quota} title="可用积分">
          <IconSparklesLinear size="small" />
          <span className={styles.quotaValue}>
            {quota ? (quota.unlimited ? '不限量' : quota.balance.toLocaleString()) : '—'}
          </span>
        </span>

        {/* 头像：点击展开个人菜单（第 8 条需求） */}
        <button
          ref={userBtnRef}
          type="button"
          className={styles.avatarButton}
          title="个人中心"
          aria-label="个人中心"
          aria-expanded={userMenuOpen}
          onClick={() => setUserMenuOpen((open) => !open)}
        >
          <span className={styles.avatar}>{initial}</span>
        </button>
      </div>

      {openMenu && menuPos && (
        <div
          ref={panelRef}
          className={styles.menuPanel}
          style={{ left: menuPos.left, top: menuPos.top }}
          role="menu"
        >
          {activeEntries.map((item) =>
            item.divider ? (
              <div key={item.key} className={styles.menuDivider} />
            ) : (
              <button
                key={item.key}
                type="button"
                role="menuitem"
                className={styles.menuItem}
                disabled={item.disabled}
                onClick={() => {
                  setOpenMenu(null)
                  item.onClick?.()
                }}
              >
                <span>{item.label}</span>
                {item.shortcut && <span className={styles.menuShortcut}>{item.shortcut}</span>}
              </button>
            ),
          )}
        </div>
      )}

      {userMenuOpen && (
        <div ref={userPanelRef} className={styles.userPanel} role="dialog">
          {/* 个人信息 */}
          <div className={styles.userHead}>
            <span className={styles.userAvatarLarge}>{initial}</span>
            <div className={styles.userMeta}>
              <span className={styles.userName}>{displayName}</span>
              <span className={styles.userTenant}>{tenant?.name ?? '个人工作区'}</span>
            </div>
          </div>

          {/* 额度 */}
          <div className={styles.userSection}>
            <span className={styles.userSectionLabel}>可用额度</span>
            <span className={styles.userQuota}>
              {quota ? (quota.unlimited ? '不限量' : quota.balance.toLocaleString()) : '—'}
            </span>
          </div>

          <div className={styles.userDivider} />

          {/* 个人操作 */}
          <button
            type="button"
            className={styles.userAction}
            onClick={() => {
              setUserMenuOpen(false)
              openSettings()
            }}
          >
            个人设置
          </button>
          <button
            type="button"
            className={styles.userAction}
            onClick={() => {
              setUserMenuOpen(false)
              toggleTheme()
            }}
          >
            {theme === 'dark' ? '切换到浅色主题' : '切换到深色主题'}
          </button>

          <div className={styles.userDivider} />

          <button
            type="button"
            className={`${styles.userAction} ${styles.userActionDanger}`}
            onClick={() => {
              setUserMenuOpen(false)
              void logout()
            }}
          >
            退出登录
          </button>
        </div>
      )}
    </header>
  )
}
