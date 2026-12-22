/**
 * 文件树（左侧栏）。
 *
 * 自建递归树组件：Semi 的 Tree 在 IDE 场景下偏重且定制成本高，
 * 这里用轻量实现（节点数量在常规项目范围内，无需虚拟滚动）。
 *
 * 支持：展开/折叠、打开文件、右键菜单（新建/重命名/删除/复制路径/
 * 资源管理器显示/终端打开/运行测试/在文件夹中查找）。
 */

import { useEffect, useRef, useState } from 'react'

import {
  Button,
  IconChevronDownStroked,
  IconChevronRightStroked,
  IconFolderStroked,
  IconFolderOpenStroked,
  IconMoreStroked,
  Modal,
  Toast,
  Typography,
} from '@/semi'

import { IconFileLinear } from '@/components/icons/LinearIcons'
import { fileIconOf } from '@/components/icons/FileTypeIcons'
import { detectTestCommand, withTestTarget } from '@/lib/testCommand'
import { useChatStore } from '@/stores/useChatStore'
import { useLayoutStore } from '@/stores/useLayoutStore'
import { useTerminalStore } from '@/stores/useTerminalStore'
import { useWorkspaceStore, type TreeNode } from '@/stores/useWorkspaceStore'

import styles from './FileExplorer.module.css'

/** 右键菜单状态 */
interface ContextMenu {
  x: number
  y: number
  /** 目标节点；为空表示根目录 */
  node: TreeNode | null
}

/**
 * 剪贴板里的文件。
 *
 * 存路径而不是复制内容：项目可能很大，把内容留在内存里既浪费
 * 又容易出现「粘贴时源文件已被外部改动」的不一致。
 * mode=cut 时粘贴完还要删源，因此必须记住是剪切还是复制。
 *
 * 放在模块级是为了跨「侧栏视图切换」保留（切到搜索再切回来还在），
 * 组件内再用一份 state 镜像它，用来驱动「粘贴」项的禁用态。
 */
interface FileClipboard {
  path: string
  isDir: boolean
  mode: 'copy' | 'cut'
}

let fileClipboard: FileClipboard | null = null

/** 取父目录（项目相对路径，根目录返回空串） */
function parentOf(path: string): string {
  const parts = path.split('/')
  parts.pop()
  return parts.join('/')
}

/** 在树中按路径查找节点（store 的 findNode 未导出，这里用同一口径） */
function findTreeNode(nodes: TreeNode[], path: string): TreeNode | null {
  for (const node of nodes) {
    if (node.path === path) return node
    if (node.children) {
      const found = findTreeNode(node.children, path)
      if (found) return found
    }
  }
  return null
}

/** 复制到剪贴板的兜底实现（navigator.clipboard 在非安全上下文会不可用） */
async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.cssText = 'position:fixed;opacity:0;pointer-events:none'
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand('copy')
    ta.remove()
    return ok
  }
}

export function FileExplorer() {
  const { projectRoot, tree, loading, openFile, toggleExpand, clearProject } = useWorkspaceStore()

  const [menu, setMenu] = useState<ContextMenu | null>(null)
  const [headerMenuOpen, setHeaderMenuOpen] = useState(false)
  /** 根分组「文件」的展开态（默认展开，纯 UI 偏好，不持久化） */
  const [rootExpanded, setRootExpanded] = useState(true)
  const [renaming, setRenaming] = useState<string | null>(null)
  const [renameValue, setRenameValue] = useState('')
  const [creating, setCreating] = useState<{ parent: string; isDir: boolean } | null>(null)
  const [createValue, setCreateValue] = useState('')
  /**
   * 剪贴板状态的渲染镜像。
   *
   * 模块级的 fileClipboard 负责跨卸载保留，但它是普通变量，
   * 变化不会触发重渲染——「粘贴」项的禁用态必须依赖这份 state 才会更新。
   */
  const [clip, setClip] = useState<FileClipboard | null>(fileClipboard)
  /** 正在拖动的节点路径（null 表示没在拖） */
  const [dragging, setDragging] = useState<string | null>(null)
  /** 当前悬停的放置目标目录路径（用于高亮） */
  const [dropTarget, setDropTarget] = useState<string | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const inputRefCompat = inputRef as React.RefObject<HTMLInputElement>

  // 项目根目录已持久化但树未持久化，启动时需重新加载
  useEffect(() => {
    if (!projectRoot) return
    const { tree: current, loading: isLoading } = useWorkspaceStore.getState()
    if (current.length > 0 || isLoading) return
    void useWorkspaceStore.getState().setProject(projectRoot)
  }, [projectRoot])

  // 关闭右键菜单
  useEffect(() => {
    if (!menu) return
    const close = () => setMenu(null)
    window.addEventListener('click', close)
    window.addEventListener('scroll', close, true)
    return () => {
      window.removeEventListener('click', close)
      window.removeEventListener('scroll', close, true)
    }
  }, [menu])

  // 头部「…」菜单：点击外部 / Esc 关闭
  useEffect(() => {
    if (!headerMenuOpen) return
    const onDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement
      if (target.closest('[data-explorer-header-menu]')) return
      setHeaderMenuOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setHeaderMenuOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [headerMenuOpen])

  // 输入框自动聚焦
  useEffect(() => {
    if ((renaming || creating) && inputRef.current) {
      inputRef.current.focus()
      inputRef.current.select()
    }
  }, [renaming, creating])

  const handleOpenFolder = async () => {
    const api = window.desktopAPI?.shell
    if (!api) return

    const result = await api.openFolderDialog()
    if (result.ok && result.data) {
      await useWorkspaceStore.getState().setProject(result.data)
    }
  }

  const handleContextMenu = (e: React.MouseEvent, node: TreeNode | null) => {
    e.preventDefault()
    e.stopPropagation()
    setMenu({ x: e.clientX, y: e.clientY, node })
  }

  /**
   * 开始新建：确保目标目录已展开，再挂出输入行。
   *
   * TreeItem 的输入行只在 `isDir && expanded && creating.parent === node.path`
   * 时渲染。右键一个**折叠**的文件夹点「新建文件」时，该目录 expanded 为
   * false，输入行不会出现——用户看不到任何反馈，会以为按钮失效。
   * 这里先把它展开（toggleExpand 对未加载的目录会先 loadChildren，
   * 加载后自带 expanded: true），再设置 creating。
   */
  const startCreate = async (parent: string, isDir: boolean) => {
    if (parent) {
      const node = findTreeNode(useWorkspaceStore.getState().tree, parent)
      if (node && node.type === 'dir' && !node.expanded) {
        await useWorkspaceStore.getState().toggleExpand(parent)
      }
    }
    setCreating({ parent, isDir })
    setCreateValue('')
  }

  const handleCreate = async () => {
    if (!creating) return
    const name = createValue.trim()
    if (!name) {
      setCreating(null)
      return
    }
    try {
      await useWorkspaceStore.getState().createEntry(creating.parent, name, creating.isDir)
      setCreating(null)
      setCreateValue('')
    } catch (err) {
      Toast.error((err as Error).message)
    }
  }

  const handleRename = async () => {
    if (!renaming) return
    const name = renameValue.trim()
    if (!name) {
      setRenaming(null)
      return
    }
    try {
      await useWorkspaceStore.getState().renameEntry(renaming, name)
      setRenaming(null)
    } catch (err) {
      Toast.error((err as Error).message)
    }
  }

  const handleDelete = (path: string) => {
    // 用 Semi Modal.confirm 而不是原生 confirm：
    // 原生对话框在 Electron 里是系统样式，与整体 UI 割裂且阻塞渲染。
    Modal.confirm({
      title: '删除确认',
      content: `确定删除 ${path}？此操作不可撤销。`,
      okText: '删除',
      cancelText: '取消',
      okButtonProps: { type: 'danger', theme: 'solid' },
      onOk: async () => {
        try {
          await useWorkspaceStore.getState().deleteEntry(path)
        } catch (err) {
          Toast.error((err as Error).message)
        }
      },
    })
  }

  /* ===== 右键菜单动作 ===== */

  /** 在系统文件管理器中显示（选中该文件） */
  const showInExplorer = async (path: string) => {
    const api = window.desktopAPI?.shell
    if (!api || !projectRoot) return
    const result = await api.showItemInFolder({ root: projectRoot, path })
    if (!result.ok) Toast.error(result.error)
  }

  /**
   * 在集成终端中打开目录。
   *
   * 新建一个独立终端并把 cwd 钉在目标目录，而不是复用当前终端——
   * 用户明确要「在某个目录里操作」，复用会把别的会话的工作目录改掉。
   */
  const openInTerminal = (dirPath: string) => {
    const layout = useLayoutStore.getState()
    if (!layout.terminalVisible) layout.setTerminalVisible(true)
    useTerminalStore.getState().create(dirPath || undefined)
  }

  /** 复制绝对路径 / 相对路径 */
  const copyPath = async (path: string, absolute: boolean) => {
    if (!projectRoot) return
    const sep = projectRoot.includes('\\') ? '\\' : '/'
    // 根目录（path 为空）复制项目根本身，不要拼出末尾分隔符
    const text = !absolute ? path : path ? `${projectRoot}${sep}${path.split('/').join(sep)}` : projectRoot
    const ok = await copyText(text)
    if (ok) Toast.success(absolute ? '已复制绝对路径' : '已复制相对路径')
    else Toast.error('复制失败，请检查剪贴板权限')
  }

  /** 在文件夹中查找：切到搜索视图并把范围限定到该目录 */
  const searchInFolder = (dirPath: string) => {
    useLayoutStore.getState().setSearchScope(dirPath)
    useLayoutStore.getState().setSidebarView('search')
  }

  /**
   * 运行测试。
   *
   * 复用 detectTestCommand：识别失败时不静默失败，明确提示
   * 「没有识别到测试命令」——否则用户点了没反应，会以为功能坏了。
   */
  const runTests = async (target: string) => {
    const fsApi = window.desktopAPI?.fs
    if (!fsApi || !projectRoot) return

    const base = await detectTestCommand(fsApi, projectRoot)
    if (!base) {
      Toast.warning('未识别到测试命令（package.json 无 test 脚本 / 非 pytest、go、cargo 项目）')
      return
    }

    const layout = useLayoutStore.getState()
    if (!layout.terminalVisible) layout.setTerminalVisible(true)
    const id = useTerminalStore.getState().create()
    useTerminalStore.getState().queueCommand(id, withTestTarget(base, target))
  }

  /** 添加到对话：把路径以 @ 形式插入输入框，让模型知道要处理哪个文件 */
  const addToChat = (path: string) => {
    const layout = useLayoutStore.getState()
    if (layout.chatCollapsed) layout.toggleChat()
    useChatStore.getState().insertToInput(`@${path} `)
  }

  /** 剪切 / 复制：只记录意图，真正落盘在粘贴时 */
  const setClipboard = (path: string, isDir: boolean, mode: 'copy' | 'cut') => {
    fileClipboard = { path, isDir, mode }
    setClip(fileClipboard)
    Toast.success(mode === 'cut' ? `已剪切 ${path}` : `已复制 ${path}`)
  }

  /** 粘贴到目标目录（剪切时复制成功后删除源） */
  const pasteInto = async (targetDir: string) => {
    const clip = fileClipboard
    if (!clip) return

    // 粘贴到源自身所在目录且是剪切：等于原地不动，直接忽略
    if (clip.mode === 'cut' && parentOf(clip.path) === targetDir) {
      Toast.info('已在该目录中')
      return
    }

    try {
      const created = await useWorkspaceStore.getState().copyEntry(clip.path, targetDir)
      if (clip.mode === 'cut') {
        await useWorkspaceStore.getState().deleteEntry(clip.path)
        fileClipboard = null
        setClip(null)
      }
      Toast.success(`已粘贴为 ${created}`)
    } catch (err) {
      Toast.error((err as Error).message)
    }
  }

  /* ===== 拖拽移动 ===== */

  /**
   * 把「悬停的节点」换算成「要移动到的目录」。
   *
   * 语义对齐 VS Code：
   * - 文件夹 → 移入该文件夹
   * - 文件 → 移到该文件所在目录（与文件同级）
   *
   * 注意：这只用于 drop 时的目标计算。
   * 高亮（dropTarget）存的是**悬停节点自身的路径**，不是换算后的目录——
   * 否则悬停文件时高亮会跳到父目录行上，与鼠标位置错位。
   */
  const dirOf = (node: TreeNode): string =>
    node.type === 'dir' ? node.path : parentOf(node.path)

  const handleDragStart = (node: TreeNode) => {
    setDragging(node.path)
  }

  const handleDragEnd = () => {
    setDragging(null)
    setDropTarget(null)
  }

  const handleDragOver = (node: TreeNode | null) => {
    if (!node) {
      setDropTarget(null)
      return
    }
    // 不能拖到自己 / 自己的子目录上
    if (!dragging) return
    if (node.path === dragging || node.path.startsWith(`${dragging}/`)) {
      setDropTarget(null)
      return
    }
    // 高亮跟随悬停节点本身（不是换算后的目录）
    setDropTarget(node.path)
  }

  const handleDrop = async (node: TreeNode) => {
    const source = dragging
    setDragging(null)
    setDropTarget(null)
    if (!source) return

    const targetDir = dirOf(node)
    try {
      await useWorkspaceStore.getState().moveEntry(source, targetDir)
      Toast.success(`已移动到 ${targetDir || '项目根目录'}`)
    } catch (err) {
      Toast.error((err as Error).message)
    }
  }

  const menuNode = menu?.node ?? null
  /** 新建/查找的目标目录：文件夹取自身，文件取其所在目录，根取 '' */
  const targetDir = menuNode ? (menuNode.type === 'dir' ? menuNode.path : parentOf(menuNode.path)) : ''

  return (
    <div className={styles.container} onContextMenu={(e) => handleContextMenu(e, null)}>
      <div className={styles.header}>
        {/* 用 span + CSS 类而不是 Typography.Text size="small"：
            后者会把字号锁死在 12px，与其他面板的 14px 标题不齐 */}
        <span className={styles.headerTitle}>资源管理器</span>
        {/* 头部操作：与 IDE 惯例一致，用图标按钮而非文字，避免占宽。
            只保留「新建文件」这一最高频动作，其余收进「…」菜单——
            4 个按钮占 102px，侧栏拖到最窄 180px 时头部仅 134px，
            标题会被压成 16px 完全不可读（实测）。参考图同样只留一个「…」。 */}
        <div className={styles.headerActions}>
          {projectRoot ? (
            <button
              type="button"
              className={styles.headerIcon}
              title="更多操作"
              aria-label="更多操作"
              aria-haspopup="menu"
              aria-expanded={headerMenuOpen}
              onClick={() => setHeaderMenuOpen((open) => !open)}
            >
              <IconMoreStroked size="small" />
            </button>
          ) : (
            <Button
              className={styles.actionButton}
              size="small"
              theme="borderless"
              type="tertiary"
              onClick={handleOpenFolder}
            >
              打开
            </Button>
          )}
        </div>

        {/*
          「…」气泡：与标题栏下拉、文件右键同一套全局浮层类（zw-overlay）。
          之前这里各自写了一份 .headerMenu / .menuItem，细节与全局漂移。
        */}
        {headerMenuOpen && projectRoot && (
          <div className={`${styles.headerMenu} zw-overlay`} role="menu" data-explorer-header-menu>
            <button
              type="button"
              role="menuitem"
              className="zw-overlay-item"
              onClick={() => {
                setHeaderMenuOpen(false)
                void startCreate('', false)
              }}
            >
              新建文件
            </button>
            <button
              type="button"
              role="menuitem"
              className="zw-overlay-item"
              onClick={() => {
                setHeaderMenuOpen(false)
                void startCreate('', true)
              }}
            >
              新建文件夹
            </button>
            <button
              type="button"
              role="menuitem"
              className="zw-overlay-item"
              onClick={() => {
                setHeaderMenuOpen(false)
                void useWorkspaceStore.getState().setProject(projectRoot)
              }}
            >
              刷新
            </button>
            <button
              type="button"
              role="menuitem"
              className="zw-overlay-item"
              onClick={() => {
                setHeaderMenuOpen(false)
                useWorkspaceStore.getState().collapseAll()
              }}
            >
              全部折叠
            </button>
            <div className="zw-overlay-divider" />
            <button
              type="button"
              role="menuitem"
              className="zw-overlay-item zw-overlay-item-danger"
              onClick={() => {
                setHeaderMenuOpen(false)
                clearProject()
              }}
            >
              关闭项目
            </button>
          </div>
        )}
      </div>

      <div className={styles.body}>
        {!projectRoot && (
          <div className={styles.emptyState}>
            <p className={styles.emptyDesc}>打开一个文件夹后，这里会显示它的文件树。</p>
          </div>
        )}

        {projectRoot && loading && (
          <div className={styles.loadingWrap}>
            <Typography.Text type="tertiary" size="small">
              加载中…
            </Typography.Text>
          </div>
        )}

        {projectRoot && !loading && tree.length > 0 && (
          <div className={styles.tree}>
            {/* 根分组「文件」：IDE 惯例（VS Code / Trae 都有），
                给整棵树一个可折叠的容器，也让用户明确「这是项目文件区」。
                根目录名取 projectRoot 的末段，与标题栏的项目名一致。 */}
            <div className={styles.rootGroup}>
              <button
                type="button"
                className={`${styles.rootGroupHeader} ${
                  dropTarget === '' ? styles.itemDropTarget : ''
                }`}
                aria-expanded={rootExpanded}
                onClick={() => setRootExpanded((v) => !v)}
                onDragOver={(e) => {
                  if (!dragging) return
                  e.preventDefault()
                  e.stopPropagation()
                  e.dataTransfer.dropEffect = 'move'
                  setDropTarget('')
                }}
                onDragLeave={(e) => {
                  e.stopPropagation()
                  setDropTarget(null)
                }}
                onDrop={async (e) => {
                  e.preventDefault()
                  e.stopPropagation()
                  const source = dragging
                  setDragging(null)
                  setDropTarget(null)
                  if (!source) return
                  try {
                    await useWorkspaceStore.getState().moveEntry(source, '')
                    Toast.success('已移动到项目根目录')
                  } catch (err) {
                    Toast.error((err as Error).message)
                  }
                }}
              >
                <span className={styles.icon}>
                  {rootExpanded ? <IconChevronDownStroked size="small" /> : <IconChevronRightStroked size="small" />}
                </span>
                <span className={styles.rootGroupName}>文件</span>
              </button>

              {/*
                根目录新建输入行。
                根目录（parent === ''）不对应任何 TreeNode，无法走 TreeItem
                内部那条「isCreatingHere」分支——之前正是因为缺了这一段，
                在根目录点「新建文件/文件夹」时输入框根本不出现，看起来
                就是「怎么点都没用」。
              */}
              {rootExpanded && creating && creating.parent === '' && (
                <div className={styles.item} style={{ paddingLeft: 8 + 14 }}>
                  <span className={styles.icon} />
                  <span className={styles.typeIcon}>
                    {creating.isDir ? <IconFolderStroked size="small" /> : <IconFileLinear size="small" />}
                  </span>
                  <input
                    ref={inputRefCompat}
                    className={styles.inlineInput}
                    value={createValue}
                    placeholder={creating.isDir ? '文件夹名' : '文件名'}
                    onChange={(e) => setCreateValue(e.target.value)}
                    onBlur={handleCreate}
                    onKeyDown={(e) => {
                      e.stopPropagation()
                      if (e.key === 'Enter') void handleCreate()
                      if (e.key === 'Escape') setCreating(null)
                    }}
                  />
                </div>
              )}

              {rootExpanded &&
                tree.map((node) => (
                  <TreeItem
                    key={node.path}
                    node={node}
                    depth={1}
                    onOpen={openFile}
                    onToggle={toggleExpand}
                    onContextMenu={handleContextMenu}
                    dragging={dragging}
                    dropTarget={dropTarget}
                    onDragStart={handleDragStart}
                    onDragEnd={handleDragEnd}
                    onDragOver={handleDragOver}
                    onDrop={(n) => void handleDrop(n)}
                    renaming={renaming}
                    renameValue={renameValue}
                    onRenameChange={setRenameValue}
                    onRenameSubmit={handleRename}
                    onRenameCancel={() => setRenaming(null)}
                    creating={creating}
                    createValue={createValue}
                    onCreateChange={setCreateValue}
                    onCreateSubmit={handleCreate}
                    onCreateCancel={() => setCreating(null)}
                    inputRef={inputRefCompat}
                  />
                ))}
            </div>
          </div>
        )}
      </div>

      {/*
        底部路径条已移除（用户反馈）：项目根路径在标题栏已经显示，
        侧栏底部再挂一行全路径是重复信息，还常驻占掉 24px 高度。
        需要看完整路径时用右键「复制路径」或标题栏的项目名 tooltip。
      */}

      {/* 右键菜单：外观全部复用全局浮层类（zw-overlay-*），与标题栏下拉完全一致 */}
      {menu && (
        <div
          className={`${styles.menu} zw-overlay`}
          style={{ left: menu.x, top: menu.y }}
          onClick={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            className="zw-overlay-item"
            onClick={() => {
              void startCreate(targetDir, false)
              setMenu(null)
            }}
          >
            新建文件…
          </button>
          <button
            type="button"
            className="zw-overlay-item"
            onClick={() => {
              void startCreate(targetDir, true)
              setMenu(null)
            }}
          >
            新建文件夹…
          </button>

          <div className="zw-overlay-divider" />

          {menuNode && (
            <button
              type="button"
              className="zw-overlay-item"
              onClick={() => {
                const path = menuNode.path
                setMenu(null)
                void showInExplorer(path)
              }}
            >
              在文件资源管理器中显示
            </button>
          )}
          <button
            type="button"
            className="zw-overlay-item"
            onClick={() => {
              setMenu(null)
              openInTerminal(targetDir)
            }}
          >
            在集成终端中打开
          </button>
          <button
            type="button"
            className="zw-overlay-item"
            onClick={() => {
              setMenu(null)
              searchInFolder(targetDir)
            }}
          >
            在文件夹中查找…
          </button>
          {menuNode && (
            <button
              type="button"
              className="zw-overlay-item"
              onClick={() => {
                const path = menuNode.path
                setMenu(null)
                addToChat(path)
              }}
            >
              添加到对话
            </button>
          )}

          <div className="zw-overlay-divider" />

          {menuNode && (
            <button
              type="button"
              className="zw-overlay-item"
              onClick={() => {
                const node = menuNode
                setMenu(null)
                setClipboard(node.path, node.type === 'dir', 'cut')
              }}
            >
              剪切
            </button>
          )}
          {menuNode && (
            <button
              type="button"
              className="zw-overlay-item"
              onClick={() => {
                const node = menuNode
                setMenu(null)
                setClipboard(node.path, node.type === 'dir', 'copy')
              }}
            >
              复制
            </button>
          )}
          <button
            type="button"
            className="zw-overlay-item"
            disabled={!clip}
            onClick={() => {
              setMenu(null)
              void pasteInto(targetDir)
            }}
          >
            粘贴
          </button>

          <div className="zw-overlay-divider" />

          {menuNode && (
            <button
              type="button"
              className="zw-overlay-item"
              onClick={() => {
                const path = menuNode.path
                setMenu(null)
                void copyPath(path, false)
              }}
            >
              复制相对路径
            </button>
          )}
          <button
            type="button"
            className="zw-overlay-item"
            onClick={() => {
              setMenu(null)
              void copyPath(menuNode ? menuNode.path : '', true)
            }}
          >
            复制路径
          </button>

          <div className="zw-overlay-divider" />

          <button
            type="button"
            className="zw-overlay-item"
            onClick={() => {
              setMenu(null)
              void runTests(menuNode && menuNode.type === 'file' ? menuNode.path : targetDir)
            }}
          >
            运行测试
          </button>

          {menuNode && (
            <>
              <div className="zw-overlay-divider" />
              <button
                type="button"
                className="zw-overlay-item"
                onClick={() => {
                  setRenaming(menuNode.path)
                  setRenameValue(menuNode.name)
                  setMenu(null)
                }}
              >
                重命名…
              </button>
              <button
                type="button"
                className="zw-overlay-item zw-overlay-item-danger"
                onClick={() => {
                  const path = menuNode.path
                  setMenu(null)
                  handleDelete(path)
                }}
              >
                删除
              </button>
            </>
          )}
        </div>
      )}
    </div>
  )
}

interface TreeItemProps {
  node: TreeNode
  depth: number
  onOpen: (path: string) => void
  onToggle: (path: string) => void
  onContextMenu: (e: React.MouseEvent, node: TreeNode | null) => void
  /** 拖拽：被拖动的源节点路径 */
  dragging: string | null
  /** 拖拽：当前悬停的目录（用于高亮放置目标） */
  dropTarget: string | null
  onDragStart: (node: TreeNode) => void
  onDragEnd: () => void
  /** 传入 null 表示离开，清除高亮 */
  onDragOver: (node: TreeNode | null) => void
  onDrop: (node: TreeNode) => void
  renaming: string | null
  renameValue: string
  onRenameChange: (value: string) => void
  onRenameSubmit: () => void
  onRenameCancel: () => void
  creating: { parent: string; isDir: boolean } | null
  createValue: string
  onCreateChange: (value: string) => void
  onCreateSubmit: () => void
  onCreateCancel: () => void
  inputRef: React.RefObject<HTMLInputElement>
}

function TreeItem({
  node,
  depth,
  onOpen,
  onToggle,
  onContextMenu,
  dragging,
  dropTarget,
  onDragStart,
  onDragEnd,
  onDragOver,
  onDrop,
  renaming,
  renameValue,
  onRenameChange,
  onRenameSubmit,
  onRenameCancel,
  creating,
  createValue,
  onCreateChange,
  onCreateSubmit,
  onCreateCancel,
  inputRef,
}: TreeItemProps) {
  const isDir = node.type === 'dir'
  const expanded = node.expanded ?? false
  const isRenaming = renaming === node.path
  const isCreatingHere = creating !== null && creating.parent === node.path
  /** 该节点正被拖动 */
  const isDragging = dragging === node.path
  /** 该目录是当前放置目标 */
  const isDropTarget = dropTarget === node.path
  /** 按扩展名取带色图标（参考图 3） */
  const FileIcon = fileIconOf(node.name)

  const handleClick = () => {
    if (isRenaming) return
    if (isDir) {
      void onToggle(node.path)
    } else {
      void onOpen(node.path)
    }
  }

  /*
   * 拖放语义（对齐 VS Code）：
   * - 拖到**文件夹**上 = 移入该文件夹
   * - 拖到**文件**上 = 移到该文件所在目录
   * 具体的目录换算放在父组件（onDrop 里），这里只上报节点。
   */
  return (
    <>
      <div
        className={`${styles.item} ${isDragging ? styles.itemDragging : ''} ${
          isDropTarget ? styles.itemDropTarget : ''
        }`}
        style={{ paddingLeft: 8 + depth * 14 }}
        onClick={handleClick}
        onContextMenu={(e) => onContextMenu(e, node)}
        role="treeitem"
        aria-expanded={isDir ? expanded : undefined}
        tabIndex={0}
        draggable={!isRenaming}
        onDragStart={(e) => {
          e.stopPropagation()
          e.dataTransfer.effectAllowed = 'move'
          e.dataTransfer.setData('text/plain', node.path)
          onDragStart(node)
        }}
        onDragEnd={onDragEnd}
        onDragOver={(e) => {
          // 不允许拖到自己身上
          if (dragging === node.path) return
          e.preventDefault()
          e.stopPropagation()
          e.dataTransfer.dropEffect = 'move'
          onDragOver(node)
        }}
        onDragLeave={(e) => {
          e.stopPropagation()
          onDragOver(null)
        }}
        onDrop={(e) => {
          e.preventDefault()
          e.stopPropagation()
          onDrop(node)
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            handleClick()
          }
        }}
      >
        <span className={styles.icon}>
          {isDir && (expanded ? <IconChevronDownStroked size="small" /> : <IconChevronRightStroked size="small" />)}
        </span>
        <span className={styles.typeIcon}>
          {isDir ? (
            expanded ? (
              <IconFolderOpenStroked size="small" />
            ) : (
              <IconFolderStroked size="small" />
            )
          ) : (
            <FileIcon size="small" />
          )}
        </span>

        {isRenaming ? (
          <input
            ref={inputRef}
            className={styles.inlineInput}
            value={renameValue}
            onChange={(e) => onRenameChange(e.target.value)}
            onClick={(e) => e.stopPropagation()}
            onBlur={onRenameSubmit}
            onKeyDown={(e) => {
              e.stopPropagation()
              if (e.key === 'Enter') onRenameSubmit()
              if (e.key === 'Escape') onRenameCancel()
            }}
          />
        ) : (
          <span className={`${styles.name} ${isDir ? styles.dirName : ''}`}>{node.name}</span>
        )}
      </div>

      {/* 新建输入行 */}
      {isDir && expanded && isCreatingHere && (
        <div className={styles.item} style={{ paddingLeft: 8 + (depth + 1) * 14 }}>
          <span className={styles.icon}>
            {creating?.isDir && <IconChevronRightStroked size="small" />}
          </span>
          <span className={styles.typeIcon}>
            {creating?.isDir ? <IconFolderStroked size="small" /> : <IconFileLinear size="small" />}
          </span>
          <input
            ref={inputRef}
            className={styles.inlineInput}
            value={createValue}
            placeholder={creating?.isDir ? '文件夹名' : '文件名'}
            onChange={(e) => onCreateChange(e.target.value)}
            onBlur={onCreateSubmit}
            onKeyDown={(e) => {
              e.stopPropagation()
              if (e.key === 'Enter') onCreateSubmit()
              if (e.key === 'Escape') onCreateCancel()
            }}
          />
        </div>
      )}

      {isDir &&
        expanded &&
        node.children?.map((child) => (
          <TreeItem
            key={child.path}
            node={child}
            depth={depth + 1}
            onOpen={onOpen}
            onToggle={onToggle}
            onContextMenu={onContextMenu}
            dragging={dragging}
            dropTarget={dropTarget}
            onDragStart={onDragStart}
            onDragEnd={onDragEnd}
            onDragOver={onDragOver}
            onDrop={onDrop}
            renaming={renaming}
            renameValue={renameValue}
            onRenameChange={onRenameChange}
            onRenameSubmit={onRenameSubmit}
            onRenameCancel={onRenameCancel}
            creating={creating}
            createValue={createValue}
            onCreateChange={onCreateChange}
            onCreateSubmit={onCreateSubmit}
            onCreateCancel={onCreateCancel}
            inputRef={inputRef}
          />
        ))}
    </>
  )
}