/**
 * Electron 主进程。
 *
 * 安全基线：
 * - contextIsolation: true（渲染进程无法直接访问 Node）
 * - nodeIntegration: false
 * - sandbox: false（preload 需 ipcRenderer，但暴露面严格白名单）
 * - 外部导航一律拦截，仅允许应用内页面
 */

import { app, BrowserWindow, shell } from 'electron'
import path from 'node:path'

import { registerAllHandlers } from './ipc/index.js'

const isDev = Boolean(process.env.ELECTRON_RENDERER_URL)
const DEV_SERVER_URL = process.env.ELECTRON_RENDERER_URL ?? 'http://localhost:5173'

let mainWindow: BrowserWindow | null = null

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 960,
    minHeight: 600,
    show: false,
    // 与 Semi 暗色 bg-0 一致，避免首帧/边缘透出别的底色；
    // 浅色用户启动后由渲染层 window.setChrome 立即纠正
    backgroundColor: '#16161a',
    // frameless：标题栏由渲染层自绘（菜单/搜索都在其中），
    // Windows 用 titleBarOverlay 保留原生窗口按钮，macOS 用红绿灯
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'hidden',
    ...(process.platform === 'win32'
      ? {
          titleBarOverlay: {
            color: '#16161a',
            symbolColor: '#d4d4d4',
            // 必须与 design-tokens 的 --zy-titlebar-height 一致（38），
            // 否则原生窗口按钮区与自绘标题栏错位
            height: 38,
          },
        }
      : {}),
    // 保留默认菜单（Alt 呼出）：承载复制/粘贴/刷新等 accelerator 兜底，
    // 常态隐藏，不影响自绘标题栏
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      /*
       * webviewTag 必须开启：内置浏览器标签用 <webview> 承载页面。
       *
       * 安全边界不依赖这个开关，而是靠：
       * - webview 自身不开启 nodeIntegration（默认关闭）
       * - 外部导航仍由 setWindowOpenHandler 拦截
       * - 主进程 openExternal 只放行 http/https
       */
      webviewTag: true,
    },
  })

  // 避免白屏闪烁
  mainWindow.once('ready-to-show', () => {
    mainWindow?.show()
  })

  /*
   * 启动归位到 100%。
   *
   * Electron 会把 zoomFactor 按 origin 记进 session，用户上次用
   * Ctrl+= 放大过，下次启动仍是放大的——表现为「UI 比例莫名其妙不对」。
   * 这里在页面加载完成后显式设回 1，保证每次启动都是设计稿的 100%。
   *
   * 只归位一次（once）：之后用户手动缩放要保留，不能每帧都重置。
   * 注意这不影响系统 DPI——125%/150% 的屏幕仍由 Chromium 自动适配，
   * 我们只把「应用内部的额外缩放」清零。
   */
  mainWindow.webContents.once('did-finish-load', () => {
    mainWindow?.webContents.setZoomFactor(1)
  })

  if (isDev) {
    void mainWindow.loadURL(DEV_SERVER_URL)
  } else {
    // 产物结构：dist-electron/electron/main.js，渲染层在 dist/
    void mainWindow.loadFile(path.join(__dirname, '../../dist/index.html'))
  }

  // 红线：禁止应用内跳转到外部站点
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://') || url.startsWith('http://')) {
      void shell.openExternal(url)
    }
    return { action: 'deny' }
  })

  /*
   * 红线：禁止主窗口自身被导航走。
   *
   * setWindowOpenHandler 只拦「新窗口」（target=_blank / window.open），
   * 拦不住同窗口导航。渲染层里任何一个没被拦截的 <a href> 或
   * location.href 赋值，都会把整个 IDE 替换成目标网页——标题栏、侧栏、
   * 对话栏全部消失，用户只能重启应用。
   *
   * 只放行本应用自身的地址：开发态是 dev server 的 origin，
   * 生产态是 file:// 加载的本地页面。其余一律阻断。
   */
  const appOrigin = isDev ? new URL(DEV_SERVER_URL).origin : 'file://'
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (url.startsWith(appOrigin)) return
    event.preventDefault()
  })

  mainWindow.on('closed', () => {
    mainWindow = null
  })
}

// 单实例锁：避免多开导致状态冲突
const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.focus()
    }
  })

  void app.whenReady().then(() => {
    // 注册 IPC 处理器（必须在创建窗口前完成）
    registerAllHandlers()

    createWindow()

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
    })
  })
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})
