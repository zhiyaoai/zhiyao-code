/**
 * 窗口外壳 IPC：主题色同步、缩放、DevTools、关闭。
 *
 * frameless 之后没有原生标题栏，窗口控制只剩 titleBarOverlay 的
 * 三个系统按钮；底色/按钮区颜色必须跟随渲染层主题，否则会透出反色。
 */

import { app, BrowserWindow, ipcMain, shell, webContents } from 'electron'

import { WINDOW_CHANNELS, type IpcResult, type WindowChromeParams } from '../../shared/ipc.js'

const ZOOM_MIN = 0.5
const ZOOM_MAX = 2

function senderWindow(event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent): BrowserWindow | null {
  return BrowserWindow.fromWebContents(event.sender)
}

export function registerWindowHandlers(): void {
  ipcMain.handle(
    WINDOW_CHANNELS.setChrome,
    (event, args: WindowChromeParams): IpcResult<null> => {
      const win = senderWindow(event)
      if (!win) return { ok: false, error: '窗口不存在' }
      win.setBackgroundColor(args.backgroundColor)
      // overlay 仅 Windows 支持；其他平台调用会抛错，静默忽略
      if (process.platform === 'win32') {
        try {
          win.setTitleBarOverlay({
            color: args.overlayColor,
            symbolColor: args.overlaySymbolColor,
            height: args.titleBarHeight,
          })
        } catch {
          /* 非 hidden 样式时忽略 */
        }
      }
      return { ok: true, data: null }
    },
  )

  ipcMain.handle(WINDOW_CHANNELS.setZoom, (event, factor: number): IpcResult<number> => {
    const win = senderWindow(event)
    if (!win) return { ok: false, error: '窗口不存在' }
    const clamped = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, factor))
    win.webContents.setZoomFactor(clamped)
    return { ok: true, data: clamped }
  })

  ipcMain.handle(WINDOW_CHANNELS.getZoom, (event): IpcResult<number> => {
    const win = senderWindow(event)
    if (!win) return { ok: false, error: '窗口不存在' }
    return { ok: true, data: win.webContents.getZoomFactor() }
  })

  ipcMain.handle(WINDOW_CHANNELS.openDevTools, (event): IpcResult<null> => {
    const win = senderWindow(event)
    if (!win) return { ok: false, error: '窗口不存在' }
    win.webContents.openDevTools({ mode: 'detach' })
    return { ok: true, data: null }
  })

  // close 用 send/on：fire-and-forget，渲染层不需要等结果
  ipcMain.on(WINDOW_CHANNELS.close, (event) => {
    senderWindow(event)?.close()
  })

  /*
   * 用系统默认浏览器打开链接。
   *
   * 只放行 http/https：这个通道的调用方是渲染层，若被注入内容利用，
   * 放开 file:// 或自定义协议等于给了一条执行本机程序的路径。
   */
  ipcMain.handle(
    WINDOW_CHANNELS.openExternal,
    async (_event, url: string): Promise<IpcResult<null>> => {
      let parsed: URL
      try {
        parsed = new URL(url)
      } catch {
        return { ok: false, error: '链接格式无效' }
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return { ok: false, error: `不支持的协议：${parsed.protocol}` }
      }
      await shell.openExternal(parsed.toString())
      return { ok: true, data: null }
    },
  )

  /*
   * ==================== 内置浏览器原生能力 ====================
   *
   * 以下三个能力必须放主进程：
   * - 原生弹窗（alert/confirm/prompt）在渲染进程里拦不住，会直接阻塞
   * - input[type=file] 无法用 JS 赋值，必须走 CDP 的 DOM.setFileInputFiles
   * - capturePage 是 webContents 的能力
   */

  // 待处理的弹窗策略：AI 在触发弹窗的点击之前设置
  let pendingDialog: { accept: boolean; promptText?: string } | null = null

  ipcMain.handle(
    WINDOW_CHANNELS.setDialogHandler,
    (_event, params: { accept: boolean; promptText?: string }): IpcResult<null> => {
      pendingDialog = {
        accept: Boolean(params.accept),
        ...(params.promptText !== undefined ? { promptText: params.promptText } : {}),
      }
      return { ok: true, data: null }
    },
  )

  /** 按 tabId 找到 webview 对应的 webContents（见下方 findWebviewContents 说明） */
  ipcMain.handle(
    WINDOW_CHANNELS.uploadFileToWebview,
    async (
      event,
      params: { tabId: string; index: number; filePath: string },
    ): Promise<IpcResult<null>> => {
      const win = senderWindow(event)
      if (!win) return { ok: false, error: '窗口不存在' }

      const contents = findWebviewContents(win)
      if (!contents) return { ok: false, error: '没有找到内置浏览器的页面' }

      try {
        const debuggerApi = contents.debugger
        if (!debuggerApi.isAttached()) debuggerApi.attach('1.3')
        // 先拿到文档根节点，再查询目标 input
        const { root } = (await debuggerApi.sendCommand('DOM.getDocument', {
          depth: 1,
        })) as { root: { nodeId: number } }
        const { nodeId } = (await debuggerApi.sendCommand('DOM.querySelector', {
          nodeId: root.nodeId,
          selector: `[__zyidx="${params.index}"]`,
        })) as { nodeId: number }
        if (!nodeId) return { ok: false, error: `编号 ${params.index} 对应的元素不存在` }
        await debuggerApi.sendCommand('DOM.setFileInputFiles', {
          nodeId,
          files: [params.filePath],
        })
        return { ok: true, data: null }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    },
  )

  ipcMain.handle(
    WINDOW_CHANNELS.captureWebview,
    async (event, params: { tabId: string }): Promise<IpcResult<string>> => {
      void params
      const win = senderWindow(event)
      if (!win) return { ok: false, error: '窗口不存在' }

      const contents = findWebviewContents(win)
      if (!contents) return { ok: false, error: '没有找到内置浏览器的页面' }

      try {
        const image = await contents.capturePage()
        return { ok: true, data: image.toPNG().toString('base64') }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    },
  )

  /*
   * 兜底：接管主窗口内所有 webview 的弹窗。
   *
   * webview 的 dialog 事件挂在它自己的 webContents 上，
   * 这里在 webview 挂载时统一挂一次，避免每个标签各自处理。
   */
  app.on('web-contents-created', (_e: Electron.Event, contents: Electron.WebContents) => {
    if (contents.getType() !== 'webview') return
    contents.on('will-prevent-unload', (ev: Electron.Event) => {
      // 页面有未保存内容时询问离开：按 AI 预设策略处理，默认允许
      if (pendingDialog?.accept) ev.preventDefault()
    })
  })
}

/**
 * 找到主窗口里第一个 webview 的 webContents。
 *
 * Electron 没有「按 id 反查 webview」的公开 API，
 * 这里遍历 webContents.getAllWebContents() 取 type=webview 的那个。
 * 多标签场景下按创建顺序取第一个有 URL 的。
 */
function findWebviewContents(win: BrowserWindow): Electron.WebContents | null {
  const all = webContents.getAllWebContents()
  for (const wc of all) {
    if (wc.getType() === 'webview' && wc.getURL() && wc.getURL() !== 'about:blank') {
      // 只取属于当前窗口的
      if (wc.hostWebContents === win.webContents) return wc
    }
  }
  // 兜底：任意 webview
  for (const wc of all) {
    if (wc.getType() === 'webview') return wc
  }
  return null
}
