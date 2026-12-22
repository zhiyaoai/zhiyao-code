/**
 * 工作区状态：保存语义与自动保存定时器的回归测试。
 *
 * 这两个问题都只在「异步窗口期」暴露：
 * - 写盘是异步的，期间用户可能继续输入
 * - 重命名会改变文件的 key，但定时器按旧 key 排队
 * 不写测试很难在后续重构中守住。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/*
 * zustand persist 在模块加载时就读 window.localStorage，读不到会在每次
 * setState 打 "storage is currently unavailable" 警告。vi.hoisted 保证
 * 这段先于 import 执行，测试输出才干净。
 */
vi.hoisted(() => {
  const memoryStorage = new Map<string, string>()
  ;(globalThis as unknown as { window: unknown }).window = {
    localStorage: {
      getItem: (k: string) => memoryStorage.get(k) ?? null,
      setItem: (k: string, v: string) => void memoryStorage.set(k, v),
      removeItem: (k: string) => void memoryStorage.delete(k),
    },
  }
})

/*
 * store 里的错误反馈走 Toast（@/semi）。
 * 测试跑在 node 环境，直接引入会把整套 Semi 图标库拉进来并解析失败，
 * 这里替换成空实现——测试只关心状态流转，不关心提示文案的渲染。
 */
vi.mock('@/semi', () => ({
  Toast: { error: vi.fn(), success: vi.fn(), info: vi.fn(), warning: vi.fn() },
}))

import { useEditorStore } from '../useEditorStore'
import { useWorkspaceStore } from '../useWorkspaceStore'

interface WriteCall {
  path: string
  content: string
}

let writes: WriteCall[] = []
/** 非 null 时 writeFile 会挂起，直到测试手动释放 */
let releaseWrite: (() => void) | null = null
let holdWrite = false

/** watch 调用记录与挂起控制（模拟 IPC 往返期间切项目） */
let watchCalls: string[] = []
let stoppedWatchers: string[] = []
let releaseWatch: (() => void) | null = null
let holdWatch = false

function installDesktopApi(): void {
  const fs = {
    writeFile: async (params: WriteCall) => {
      writes.push({ path: params.path, content: params.content })
      if (holdWrite) {
        await new Promise<void>((resolve) => {
          releaseWrite = resolve
        })
      }
      return { ok: true as const, data: { path: params.path } }
    },
    readFile: async (params: { path: string }) => ({
      ok: true as const,
      data: { path: params.path, content: 'v1', size: 2 },
    }),
    list: async () => ({ ok: true as const, data: [] }),
    rename: async (params: { to: string }) => ({ ok: true as const, data: { path: params.to } }),
    delete: async () => ({ ok: true as const, data: { path: '' } }),
    exists: async () => ({ ok: true as const, data: true }),
    watch: async (params: { root: string }) => {
      const stop = () => {
        stoppedWatchers.push(params.root)
      }
      watchCalls.push(params.root)
      if (holdWatch) {
        await new Promise<void>((resolve) => {
          releaseWatch = resolve
        })
      }
      return stop
    },
  }

  // 保留 localStorage：store 的 persist 中间件在每次 setState 都会写它
  const w = (globalThis as unknown as { window: Record<string, unknown> }).window
  w.desktopAPI = { fs }
}

beforeEach(() => {
  writes = []
  releaseWrite = null
  holdWrite = false
  watchCalls = []
  stoppedWatchers = []
  releaseWatch = null
  holdWatch = false
  installDesktopApi()

  useWorkspaceStore.setState({
    projectRoot: '/proj',
    tree: [],
    openFiles: [],
    activeFile: null,
  })
  useEditorStore.setState({ autoSave: false })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('saveFile 的保存语义', () => {
  it('写盘期间的新输入不会被误标成已保存', async () => {
    useWorkspaceStore.setState({
      openFiles: [
        { path: 'a.ts', name: 'a.ts', content: 'v1', originalContent: 'v0', dirty: true },
      ],
    })

    holdWrite = true
    const saving = useWorkspaceStore.getState().saveFile('a.ts')

    // 写盘还没完成，用户继续输入
    useWorkspaceStore.getState().updateFileContent('a.ts', 'v2')
    expect(useWorkspaceStore.getState().openFiles[0]?.dirty).toBe(true)

    holdWrite = false
    releaseWrite?.()
    await saving

    const file = useWorkspaceStore.getState().openFiles[0]
    // 磁盘上是 v1，编辑器里是 v2 → 仍然是未保存
    expect(writes).toEqual([{ path: 'a.ts', content: 'v1' }])
    expect(file?.originalContent).toBe('v1')
    expect(file?.content).toBe('v2')
    expect(file?.dirty).toBe(true)
  })

  it('写盘期间没有新输入时正确清除 dirty', async () => {
    useWorkspaceStore.setState({
      openFiles: [
        { path: 'a.ts', name: 'a.ts', content: 'v1', originalContent: 'v0', dirty: true },
      ],
    })

    await useWorkspaceStore.getState().saveFile('a.ts')

    const file = useWorkspaceStore.getState().openFiles[0]
    expect(file?.originalContent).toBe('v1')
    expect(file?.dirty).toBe(false)
  })
})

describe('自动保存定时器', () => {
  it('重命名后待执行的自动保存写到新路径', async () => {
    vi.useFakeTimers()
    useEditorStore.setState({ autoSave: true })
    useWorkspaceStore.setState({
      openFiles: [
        { path: 'old.ts', name: 'old.ts', content: 'v0', originalContent: 'v0', dirty: false },
      ],
      activeFile: 'old.ts',
    })

    useWorkspaceStore.getState().updateFileContent('old.ts', 'v1')

    // 防抖还没到点就重命名
    await useWorkspaceStore.getState().renameEntry('old.ts', 'new.ts')

    await vi.advanceTimersByTimeAsync(1000)

    // 内容必须落到新路径，且旧路径不能出现写入
    expect(writes).toEqual([{ path: 'new.ts', content: 'v1' }])
  })

  it('写盘期间产生的新输入会再排一次保存', async () => {
    vi.useFakeTimers()
    useEditorStore.setState({ autoSave: true })
    useWorkspaceStore.setState({
      openFiles: [
        { path: 'a.ts', name: 'a.ts', content: 'v0', originalContent: 'v0', dirty: false },
      ],
    })

    useWorkspaceStore.getState().updateFileContent('a.ts', 'v1')

    // 第一次写盘挂起，期间又输入 v2
    holdWrite = true
    await vi.advanceTimersByTimeAsync(1000)
    useWorkspaceStore.getState().updateFileContent('a.ts', 'v2')

    holdWrite = false
    releaseWrite?.()
    // 等第一次写盘的 Promise 链跑完，再让补排的定时器到期
    await vi.advanceTimersByTimeAsync(1000)

    expect(writes).toEqual([
      { path: 'a.ts', content: 'v1' },
      { path: 'a.ts', content: 'v2' },
    ])
    expect(useWorkspaceStore.getState().openFiles[0]?.dirty).toBe(false)
  })
})

describe('文件监听', () => {
  it('watch 未返回时切项目，旧 watcher 会被关闭而不是泄漏', async () => {
    // 第一次 watch 挂起，模拟 IPC 往返中
    holdWatch = true
    useWorkspaceStore.getState().startWatching()

    // 还没拿到 stop 就切项目
    useWorkspaceStore.setState({ projectRoot: '/other' })
    useWorkspaceStore.getState().stopWatching()

    // 放行第一次 watch，它此时才 resolve 出 stop
    holdWatch = false
    releaseWatch?.()
    await Promise.resolve()
    await Promise.resolve()

    expect(watchCalls).toEqual(['/proj'])
    // 关键：虽然 stopWatching 时还没拿到句柄，也必须被补关
    expect(stoppedWatchers).toEqual(['/proj'])
  })

  it('连续快速启动两次监听，只保留最后一个', async () => {
    useWorkspaceStore.getState().startWatching()
    useWorkspaceStore.setState({ projectRoot: '/proj2' })
    useWorkspaceStore.getState().startWatching()

    await Promise.resolve()
    await Promise.resolve()

    // 两个 watcher 都创建了，但第一个已作废，必须被关闭
    expect(watchCalls).toEqual(['/proj', '/proj2'])
    expect(stoppedWatchers).toEqual(['/proj'])
  })
})
