/**
 * 工作区状态：项目根目录、文件树、打开的文件。
 *
 * 只管理 UI 与文件元信息，文件内容读取由组件按需调用适配器。
 */

import { create } from 'zustand'
import { persist } from 'zustand/middleware'

import { Toast } from '@/semi'

import type { FsDirEntry } from '../../shared/ipc.js'
import { useEditorStore } from './useEditorStore.js'
import { useLayoutStore } from './useLayoutStore.js'
import { useTabsStore } from './useTabsStore.js'

/**
 * 自动保存防抖定时器（按路径隔离）。
 *
 * 为什么放模块级而不是 store 里：定时器是副作用句柄，不属于可序列化状态，
 * 放进 store 会让 persist / devtools 拿到不可序列化对象。
 */
const autoSaveTimers = new Map<string, ReturnType<typeof setTimeout>>()

/** 自动保存防抖间隔（毫秒） */
const AUTO_SAVE_DELAY = 800

/** 取消某个待执行的自动保存（关文件 / 切项目时调用） */
function cancelAutoSave(path: string): void {
  const timer = autoSaveTimers.get(path)
  if (timer) {
    clearTimeout(timer)
    autoSaveTimers.delete(path)
  }
}

/**
 * 安排一次防抖自动保存。
 *
 * 回调在触发时才去读「当前」文件内容，而不是捕获调用时的快照——
 * 否则防抖窗口内的后续输入会被写盘前的旧内容覆盖。
 */
function scheduleAutoSave(
  path: string,
  getState: () => { openFiles: OpenFile[]; saveFile: (p: string) => Promise<void> },
): void {
  cancelAutoSave(path)
  autoSaveTimers.set(
    path,
    setTimeout(() => {
      autoSaveTimers.delete(path)
      const file = getState().openFiles.find((f) => f.path === path)
      // 期间可能已保存或已关闭
      if (!file || !file.dirty) return
      void getState().saveFile(path)
    }, AUTO_SAVE_DELAY),
  )
}

/** 树节点：目录可展开 */
export interface TreeNode {
  name: string
  path: string
  type: 'file' | 'dir'
  size: number
  children?: TreeNode[]
  /** 是否已展开 */
  expanded?: boolean
  /** 是否已加载子节点 */
  loaded?: boolean
}

/** 打开的文件标签 */
export interface OpenFile {
  path: string
  name: string
  content: string
  /** 相对打开时的原始内容是否有修改 */
  dirty: boolean
  /** 原始内容（用于判断 dirty） */
  originalContent: string
  /**
   * 图片文件的 data URL（`data:image/png;base64,...`）。
   *
   * 存在时表示这是图片：编辑器渲染图片预览而不是文本编辑器，
   * 且**不参与保存**（图片不可用文本编辑器改写，写了就会破坏原文件）。
   * 只读展示，dirty 恒为 false。
   */
  imageUrl?: string
}

/** 图片扩展名（与主进程 readImage 的 IMAGE_MIME 保持一致；SVG 是文本，走编辑器） */
const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|bmp)$/i

interface WorkspaceState {
  projectRoot: string | null
  tree: TreeNode[]
  openFiles: OpenFile[]
  activeFile: string | null
  /** 编辑器光标位置（状态栏行列号），切换文件时重置 */
  cursor: { line: number; column: number }
  loading: boolean

  setCursor: (cursor: { line: number; column: number }) => void
  setProject: (root: string) => Promise<void>
  clearProject: () => void
  refreshTree: () => Promise<void>
  loadChildren: (node: TreeNode) => Promise<void>
  toggleExpand: (path: string) => Promise<void>
  openFile: (path: string) => Promise<void>
  closeFile: (path: string) => void
  setActiveFile: (path: string) => void
  updateFileContent: (path: string, content: string) => void
  saveFile: (path: string) => Promise<void>

  /** 新建文件或目录 */
  createEntry: (parentPath: string, name: string, isDir: boolean) => Promise<void>
  /** 重命名 */
  renameEntry: (path: string, newName: string) => Promise<void>
  /**
   * 移动文件 / 目录到目标目录（拖拽用）。
   *
   * targetDir 为空表示项目根。内部复用 fs.rename，
   * 与「重命名」是同一条 IPC——移动本质就是改路径。
   */
  moveEntry: (path: string, targetDir: string) => Promise<void>
  /** 复制（粘贴用），targetDir 为空表示项目根 */
  copyEntry: (path: string, targetDir: string) => Promise<string>
  /** 删除 */
  deleteEntry: (path: string) => Promise<void>
  /** 开始监听外部变更 */
  startWatching: () => void
  /** 停止监听 */
  stopWatching: () => void
  /** 折叠所有已展开的目录（保留已加载的子节点，不重新请求） */
  collapseAll: () => void
}

/** 外部变更监听取消函数（模块级，避免放进 store 触发序列化） */
let stopWatchFn: (() => void) | null = null

/**
 * 已发起但尚未拿到取消函数的监听请求。
 *
 * watch() 是异步的（IPC 往返）。如果在它 resolve 之前又切了项目，
 * stopWatching() 看到的 stopWatchFn 还是 null，旧 watcher 就永远不会被关，
 * 之后每次文件变动都会触发多次刷新，越切越卡。
 *
 * 这里用递增序号标记「当前有效的请求」，resolve 时若序号已过期，
 * 说明期间切过项目，立刻把刚拿到的 watcher 关掉。
 */
let watchRequestId = 0

/** 获取 preload 暴露的 fs API（不可用时抛错） */
function requireFs() {
  const api = window.desktopAPI?.fs
  if (!api) {
    throw new Error('桌面文件系统不可用（请在 Electron 中运行）')
  }
  return api
}

/** 把 DirEntry 转为 TreeNode */
function toNode(entry: FsDirEntry): TreeNode {
  return {
    name: entry.name,
    path: entry.path,
    type: entry.type,
    size: entry.size,
    ...(entry.type === 'dir' ? { children: [], expanded: false, loaded: false } : {}),
  }
}

/** 在树中按路径查找节点 */
function findNode(nodes: TreeNode[], path: string): TreeNode | null {
  for (const node of nodes) {
    if (node.path === path) return node
    if (node.children) {
      const found = findNode(node.children, path)
      if (found) return found
    }
  }
  return null
}

export const useWorkspaceStore = create<WorkspaceState>()(
  persist(
    (set, get) => ({
      projectRoot: null,
      tree: [],
      openFiles: [],
      activeFile: null,
      cursor: { line: 1, column: 1 },
      loading: false,

      setCursor: (cursor) => set({ cursor }),

      setProject: async (root) => {
        set({ projectRoot: root, tree: [], openFiles: [], activeFile: null, loading: true })
        // 换项目后「在文件夹中查找」的旧范围已失效，必须清掉
        useLayoutStore.getState().setSearchScope('')
        try {
          const fs = requireFs()
          const result = await fs.list({ root, path: '' })
          if (!result.ok) throw new Error(result.error)
          set({ tree: result.data.map(toNode), loading: false })
          // 启动外部变更监听
          get().startWatching()
        } catch (err) {
          set({ loading: false })
          Toast.error(`打开项目失败：${(err as Error).message}`)
        }
      },

      clearProject: () => {
        get().stopWatching()
        set({ projectRoot: null, tree: [], openFiles: [], activeFile: null })
      },

      refreshTree: async () => {
        const { projectRoot } = get()
        if (!projectRoot) return

        try {
          const fs = requireFs()
          const result = await fs.list({ root: projectRoot, path: '' })
          if (!result.ok) throw new Error(result.error)
          set({ tree: result.data.map(toNode) })
        } catch (err) {
          Toast.error(`刷新文件树失败：${(err as Error).message}`)
        }
      },

      loadChildren: async (node) => {
        const { projectRoot } = get()
        if (!projectRoot || node.type !== 'dir') return

        try {
          const fs = requireFs()
          const result = await fs.list({ root: projectRoot, path: node.path })
          if (!result.ok) throw new Error(result.error)

          const update = (nodes: TreeNode[]): TreeNode[] =>
            nodes.map((n) => {
              if (n.path === node.path) {
                return { ...n, children: result.data.map(toNode), loaded: true, expanded: true }
              }
              if (n.children) return { ...n, children: update(n.children) }
              return n
            })

          set({ tree: update(get().tree) })
        } catch (err) {
          Toast.error(`加载目录失败：${(err as Error).message}`)
        }
      },

      toggleExpand: async (path) => {
        const node = findNode(get().tree, path)
        if (!node || node.type !== 'dir') return

        if (!node.loaded) {
          await get().loadChildren(node)
          return
        }

        const update = (nodes: TreeNode[]): TreeNode[] =>
          nodes.map((n) => {
            if (n.path === path) return { ...n, expanded: !n.expanded }
            if (n.children) return { ...n, children: update(n.children) }
            return n
          })
        set({ tree: update(get().tree) })
      },

      openFile: async (path) => {
        const { projectRoot, openFiles } = get()
        if (!projectRoot) return

        const name = path.split('/').pop() ?? path

        // 已打开则直接激活（标签与内容都已在）
        if (openFiles.some((f) => f.path === path)) {
          useTabsStore.getState().openFileTab(path, name)
          set({ activeFile: path, cursor: { line: 1, column: 1 } })
          return
        }

        try {
          const fs = requireFs()

          /*
           * 图片走 readImage（返回 base64），不走 readFile。
           *
           * readFile 用 utf-8 解码并检测 NUL 字节，遇到任何图片都会抛
           * 「不支持读取二进制文件」——用户点开 png 就什么也看不到。
           * 图片是只读预览，不参与保存，因此单独一条路径。
           */
          if (IMAGE_EXT_RE.test(path)) {
            const img = await fs.readImage({ root: projectRoot, path })
            if (!img.ok) throw new Error(img.error)

            const file: OpenFile = {
              path,
              name,
              content: '',
              originalContent: '',
              dirty: false,
              imageUrl: `data:${img.data.mimeType};base64,${img.data.data}`,
            }
            set({ openFiles: [...openFiles, file], activeFile: path, cursor: { line: 1, column: 1 } })
            useTabsStore.getState().openFileTab(path, name)
            return
          }

          const result = await fs.readFile({ root: projectRoot, path })
          if (!result.ok) throw new Error(result.error)

          const file: OpenFile = {
            path,
            name,
            content: result.data.content,
            originalContent: result.data.content,
            dirty: false,
          }
          set({ openFiles: [...openFiles, file], activeFile: path, cursor: { line: 1, column: 1 } })
          // 同步在编辑器区域打开一个标签
          useTabsStore.getState().openFileTab(path, name)
        } catch (err) {
          /*
           * 打开失败必须让用户看见。
           *
           * 这里以前只写 store.error，而那个字段没有任何组件渲染——
           * 用户点开一个打不开的文件（二进制、超 10MB、权限不足、
           * 文件已被外部删除）时，界面毫无反应，看起来像点了死按钮。
           * 改用 Toast 即时反馈，至少能知道「为什么打不开」。
           */
          Toast.error(`无法打开 ${name}：${(err as Error).message}`)
        }
      },

      closeFile: (path) => {
        const { openFiles, activeFile } = get()
        // 取消待执行的自动保存，避免对已关闭的文件写盘
        cancelAutoSave(path)
        const remaining = openFiles.filter((f) => f.path !== path)
        const nextActive =
          activeFile === path ? (remaining[remaining.length - 1]?.path ?? null) : activeFile
        set({ openFiles: remaining, activeFile: nextActive, cursor: { line: 1, column: 1 } })
        // 同步关闭对应标签（EditorArea 关闭标签时也会走这里，重复调用是幂等的）
        useTabsStore.getState().removeFileTab(path)
      },

      setActiveFile: (path) => set({ activeFile: path, cursor: { line: 1, column: 1 } }),

      updateFileContent: (path, content) => {
        set((state) => ({
          openFiles: state.openFiles.map((f) =>
            f.path === path ? { ...f, content, dirty: content !== f.originalContent } : f,
          ),
        }))

        /*
         * 自动保存：防抖后写盘。
         *
         * 只在开启 autoSave 时生效；同一文件连续输入会不断重置定时器，
         * 停止输入 800ms 后才真正写盘——避免每个按键都触发一次 IO。
         */
        if (!useEditorStore.getState().autoSave) return

        scheduleAutoSave(path, get)
      },

      saveFile: async (path) => {
        const { projectRoot, openFiles } = get()
        if (!projectRoot) return

        const file = openFiles.find((f) => f.path === path)
        if (!file) return

        /*
         * 图片是只读预览，绝不能写盘。
         *
         * 图片标签的 content 是空串（内容在 imageUrl 里）。若不拦，
         * 用户在图片标签上按 Ctrl+S 会把这个空串写回磁盘，
         * 一张好好的 png 会被清成 0 字节。
         */
        if (file.imageUrl) return

        /*
         * 记下本次要写盘的内容。
         *
         * 写盘是异步的，期间用户可能继续输入。保存完成后必须用
         * 「写进去的那份」作为 originalContent，而不是回读 store 里的
         * 最新内容——否则新输入会被误标成已保存（标签上的未保存点消失，
         * 实际却没落盘）。
         */
        const written = file.content

        try {
          const fs = requireFs()
          const result = await fs.writeFile({ root: projectRoot, path, content: written })
          if (!result.ok) throw new Error(result.error)

          set({
            openFiles: get().openFiles.map((f) => {
              if (f.path !== path) return f
              // 写盘期间又有改动：磁盘上已是 written，但编辑器里更新，保持 dirty
              return { ...f, originalContent: written, dirty: f.content !== written }
            }),
          })

          /*
           * 写盘期间的新输入要再排一次自动保存。
           *
           * 本次定时器已在触发时被移除，若不补排，用户恰好停在
           * 写盘窗口内敲的最后几个字符会一直处于 dirty 却永远不落盘。
           */
          const latest = get().openFiles.find((f) => f.path === path)
          if (latest?.dirty && useEditorStore.getState().autoSave) {
            scheduleAutoSave(path, get)
          }
        } catch (err) {
          Toast.error(`保存 ${path} 失败：${(err as Error).message}`)
        }
      },

      createEntry: async (parentPath, name, isDir) => {
        const { projectRoot } = get()
        if (!projectRoot) return

        const trimmed = name.trim()
        if (!trimmed) throw new Error('名称不能为空')
        // 阻止路径分隔符，避免创建到其他目录
        if (/[\\/]/.test(trimmed)) throw new Error('名称不能包含路径分隔符')

        const target = parentPath ? `${parentPath}/${trimmed}` : trimmed
        const fs = requireFs()

        if (isDir) {
          const result = await fs.mkdir({ root: projectRoot, path: target })
          if (!result.ok) throw new Error(result.error)
        } else {
          const result = await fs.writeFile({ root: projectRoot, path: target, content: '' })
          if (!result.ok) throw new Error(result.error)
        }

        await get().refreshTree()
      },

      renameEntry: async (path, newName) => {
        const { projectRoot } = get()
        if (!projectRoot) return

        const trimmed = newName.trim()
        if (!trimmed) throw new Error('名称不能为空')
        if (/[\\/]/.test(trimmed)) throw new Error('名称不能包含路径分隔符')

        const segments = path.split('/')
        segments[segments.length - 1] = trimmed
        const newPath = segments.join('/')

        const fs = requireFs()
        const result = await fs.rename({ root: projectRoot, from: path, to: newPath })
        if (!result.ok) throw new Error(result.error)

        /*
         * 定时器按路径做 key，改名后必须把待执行的自动保存迁到新键。
         *
         * 否则那次保存会在旧路径上触发：文件已经不存在，saveFile 找不到
         * 打开的文件就直接 return，用户最后那段输入静默丢失。
         */
        if (autoSaveTimers.has(path)) {
          cancelAutoSave(path)
          scheduleAutoSave(newPath, get)
        }

        // 同步更新已打开文件的路径
        //
        // 用 get() 取最新 openFiles：rename 是异步的，期间用户可能已经
        // 继续输入（updateFileContent 会整体替换数组），用函数开头捕获的
        // 旧数组会把这些输入覆盖回旧内容。
        const latest = get()
        set({
          openFiles: latest.openFiles.map((f) =>
            f.path === path ? { ...f, path: newPath, name: trimmed } : f,
          ),
          activeFile: latest.activeFile === path ? newPath : latest.activeFile,
        })
        // 标签的 id 与路径绑定，重命名后必须同步，否则标签指向已不存在的文件
        useTabsStore.getState().renameFileTab(path, newPath, trimmed)

        await get().refreshTree()
      },

      moveEntry: async (path, targetDir) => {
        const { projectRoot } = get()
        if (!projectRoot) throw new Error('未打开项目')

        const name = path.split('/').pop() ?? path
        const segments = path.split('/')
        segments.pop()
        const sourceDir = segments.join('/')

        // 已在目标目录里：移动等于原地不动，直接返回（避免多余的刷新）
        if (sourceDir === targetDir) return

        /*
         * 禁止把目录拖进它自己或它的子目录。
         *
         * 这是拖拽最容易出的事故：把 `src` 拖到 `src/components` 上，
         * fs.rename 会抛 EINVAL（部分平台）或直接把整棵树移到自身内部
         * 导致目录不可访问。必须在调用前拦下。
         */
        if (targetDir === path || targetDir.startsWith(`${path}/`)) {
          throw new Error('不能把文件夹移动到它自身或其子目录中')
        }

        const newPath = targetDir ? `${targetDir}/${name}` : name

        const fs = requireFs()

        // 目标位置已有同名项：不覆盖，明确报错（拖拽场景下用户最容易误操作）
        const exists = await fs.exists({ root: projectRoot, path: newPath })
        if (exists.ok && exists.data) {
          throw new Error(`目标目录下已存在同名项: ${name}`)
        }

        const result = await fs.rename({ root: projectRoot, from: path, to: newPath })
        if (!result.ok) throw new Error(result.error)

        /*
         * 同步已打开文件与标签。
         *
         * 移动目录时，目录下所有文件的路径都会变，必须按前缀批量改写，
         * 否则标签会指向已不存在的旧路径，点开就是空白。
         */
        const rewrite = (p: string): string =>
          p === path ? newPath : p.startsWith(`${path}/`) ? newPath + p.slice(path.length) : p

        const latest = get()
        set({
          openFiles: latest.openFiles.map((f) => {
            const next = rewrite(f.path)
            return next === f.path ? f : { ...f, path: next, name: next.split('/').pop() ?? f.name }
          }),
          activeFile: latest.activeFile ? rewrite(latest.activeFile) : latest.activeFile,
        })

        // 标签 id 与路径绑定，逐个同步（目录移动会涉及多个标签）
        const tabs = useTabsStore.getState().tabs
        for (const tab of tabs) {
          if (tab.kind !== 'file' || !tab.filePath) continue
          const next = rewrite(tab.filePath)
          if (next !== tab.filePath) {
            useTabsStore
              .getState()
              .renameFileTab(tab.filePath, next, next.split('/').pop() ?? tab.title)
          }
        }

        await get().refreshTree()
      },

      copyEntry: async (path, targetDir) => {
        const { projectRoot } = get()
        if (!projectRoot) throw new Error('未打开项目')

        const fs = requireFs()
        const name = path.split('/').pop() ?? path

        /*
         * 目标重名时自动加序号（`a.ts` → `a copy.ts` → `a copy 2.ts`）。
         * 直接报「已存在」会让用户每次粘贴都得先改名，体验很差；
         * 而静默覆盖会丢数据，绝不能做。
         */
        const dot = name.lastIndexOf('.')
        const stem = dot > 0 ? name.slice(0, dot) : name
        const ext = dot > 0 ? name.slice(dot) : ''

        const exists = async (rel: string): Promise<boolean> => {
          const r = await fs.exists({ root: projectRoot, path: rel })
          return r.ok && r.data
        }

        const join = (n: string) => (targetDir ? `${targetDir}/${n}` : n)

        let candidate = join(`${stem} copy${ext}`)
        let index = 2
        while (await exists(candidate)) {
          candidate = join(`${stem} copy ${index}${ext}`)
          index++
          if (index > 999) throw new Error('同名文件过多，无法复制')
        }

        const result = await fs.copy({ root: projectRoot, from: path, to: candidate })
        if (!result.ok) throw new Error(result.error)

        await get().refreshTree()
        return candidate
      },

      deleteEntry: async (path) => {
        const { projectRoot } = get()
        if (!projectRoot) return

        const fs = requireFs()
        const result = await fs.delete({ root: projectRoot, path })
        if (!result.ok) throw new Error(result.error)

        // 文件已不存在，待执行的自动保存没有意义，直接取消
        cancelAutoSave(path)

        // 关闭被删除的文件标签（同样用最新状态，避免覆盖删除期间的输入）
        const latest = get()
        set({
          openFiles: latest.openFiles.filter((f) => f.path !== path),
          activeFile: latest.activeFile === path ? null : latest.activeFile,
        })
        useTabsStore.getState().removeFileTab(path)

        await get().refreshTree()
      },

      startWatching: () => {
        const { projectRoot } = get()
        if (!projectRoot) return

        get().stopWatching()

        const fs = window.desktopAPI?.fs
        if (!fs) return

        const requestId = ++watchRequestId

        void fs
          .watch({ root: projectRoot }, () => {
            // 外部变更（AI 或用户在编辑器外修改）→ 刷新树
            void get().refreshTree()
          })
          .then((stop) => {
            /*
             * 期间又切过项目：本次请求已作废。
             * 必须主动关闭，否则这个 watcher 永远留在主进程里。
             */
            if (requestId !== watchRequestId) {
              stop()
              return
            }
            stopWatchFn = stop
          })
          .catch(() => {
            // 监听失败不影响主流程
          })
      },

      stopWatching: () => {
        // 让所有在途请求作废
        watchRequestId++
        if (stopWatchFn) {
          stopWatchFn()
          stopWatchFn = null
        }
      },

      collapseAll: () => {
        // 只改 expanded，保留 children/loaded——下次展开不必再读盘
        const collapse = (nodes: TreeNode[]): TreeNode[] =>
          nodes.map((n) =>
            n.type === 'dir' && n.children
              ? { ...n, expanded: false, children: collapse(n.children) }
              : n,
          )
        set({ tree: collapse(get().tree) })
      },
    }),
    {
      name: 'zywork:workspace',
      // 只持久化项目路径，文件内容不持久化（重启后重新读取）
      partialize: (state) => ({ projectRoot: state.projectRoot }),
    },
  ),
)
