/**
 * 窗口缩放：标题栏菜单与全局快捷键共用同一套逻辑。
 *
 * 缩放走 Electron 主进程（webContents.setZoomFactor），
 * 非桌面环境（纯浏览器调试）静默跳过。
 */

const ZOOM_MIN = 0.5
const ZOOM_MAX = 2

function clampZoom(value: number): number {
  // 浮点累加会漂（0.1*3=0.30000000000000004），按两位小数收拢
  const rounded = Math.round(value * 100) / 100
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, rounded))
}

export async function zoomBy(delta: number): Promise<void> {
  const w = window.desktopAPI?.window
  if (!w) return
  const cur = await w.getZoom()
  if (cur.ok) await w.setZoom(clampZoom(cur.data + delta))
}

export async function zoomReset(): Promise<void> {
  await window.desktopAPI?.window.setZoom(1)
}

/**
 * 读取当前缩放系数（1 = 100%）。
 *
 * 设置页要显示「现在是 100% 还是 120%」——只有三个无反馈的按钮，
 * 用户点完不知道自己处在哪一档。非桌面环境返回 1。
 */
export async function getZoomFactor(): Promise<number> {
  const w = window.desktopAPI?.window
  if (!w) return 1
  const cur = await w.getZoom()
  return cur.ok ? cur.data : 1
}
