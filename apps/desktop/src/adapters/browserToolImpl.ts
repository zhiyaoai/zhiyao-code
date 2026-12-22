/**
 * 浏览器工具执行实现（桌面端）。
 *
 * 与 browserRegistry 的分工：
 * - registry 负责「怎么操作 webview」（脚本注入、事件派发）
 * - 本文件负责「怎么把结果讲给模型听」（格式化、错误提示、自救信息）
 *
 * 核心原则：**错误即教学**。
 * 模型拿不到有效编号时会反复空参调用，形成零信息增量的死循环（旧版实测）。
 * 因此所有失败分支都尽量附上「当前页面实际有哪些编号」，让它一次失败就能自纠。
 */

import type { ToolResult } from '@zywork/tool-registry'

import {
  browserTargetTabId,
  captureSnapshot,
  clickElement,
  evaluate,
  getAttribute,
  goHistory,
  hoverElement,
  navigate,
  pressKey,
  readBrowserText,
  scrollPage,
  selectOption,
  typeIntoElement,
  waitFor,
  type BrowserElement,
} from '../lib/browserRegistry.js'
import { useTabsStore } from '../stores/useTabsStore.js'

/** 把单个元素格式化成一行清单 */
function formatElement(e: BrowserElement): string {
  if (e.index < 0) {
    // 跨域 iframe 占位
    return `[iframe] ${e.text ?? ''} src=${e.value ?? ''}`
  }
  const attrs: string[] = [e.tag]
  if (e.type) attrs.push(`type=${e.type}`)
  if (e.role) attrs.push(`role=${e.role}`)
  if (e.placeholder) attrs.push(`placeholder="${e.placeholder}"`)
  if (e.value) attrs.push(`value="${e.value}"`)
  if (e.ariaLabel) attrs.push(`aria="${e.ariaLabel}"`)
  if (e.checked !== undefined) attrs.push(`checked=${e.checked}`)
  if (e.disabled) attrs.push('disabled')
  const text = e.text ? ` "${e.text}"` : ''
  const vp = e.inViewport ? '' : ' （视口外，需先 browser_scroll）'
  return `[${e.index}] <${attrs.join(' ')}>${text}${vp}`
}

/** 元素清单 → 文本块 */
function formatElements(elements: BrowserElement[]): string {
  return elements.map(formatElement).join('\n')
}

/**
 * 缺参 / 找不到元素时的自救速览。
 *
 * 只取视口内前 12 个，避免把整页塞进错误信息里。
 * 拿不到快照时给出明确的下一步，而不是空字符串。
 */
async function quickElements(target?: string): Promise<string> {
  const snap = await captureSnapshot(target)
  if (!snap) return '当前没有可用的浏览器标签——先用 browser_navigate(url) 打开一个页面。'
  if (snap.elements.length === 0) {
    return '当前页面没有可交互元素——可能仍在加载，先 browser_wait_for 再 browser_snapshot。'
  }
  const lines = snap.elements.slice(0, 12).map(formatElement)
  return `当前页面可交互元素（前 12 个，全页约 ${snap.total} 个）：\n${lines.join('\n')}\n——用上述编号作为 index 重新调用。`
}

/** 浏览器标签不存在时的统一提示 */
const NO_BROWSER = '没有可用的浏览器标签。先用 browser_navigate(url) 打开一个页面，或让用户从标题栏菜单「新建浏览器标签」。'

/** 取可选字符串参数 */
function optString(args: Record<string, unknown>, key: string): string | undefined {
  const v = args[key]
  return typeof v === 'string' && v.trim() ? v.trim() : undefined
}

/** 取数字参数 */
function num(args: Record<string, unknown>, key: string): number | undefined {
  const v = Number(args[key])
  return Number.isFinite(v) ? v : undefined
}

// ==================== 各工具实现 ====================

export async function execNavigate(args: Record<string, unknown>): Promise<ToolResult> {
  const raw = optString(args, 'url')
  if (!raw) {
    return { success: false, output: '缺少 url 参数（完整网址，如 http://localhost:5173）', errorCode: 'MISSING_ARG' }
  }
  const target = optString(args, 'target')

  // URL 清洗：模型常用反引号/引号包裹参数（旧版实测会导致 ERR_FAILED）
  const cleaned = raw.replace(/[`\u201c\u201d\u2018\u2019"' \t]/g, '').trim()
  const url = /^[a-z][a-z\d+.-]*:\/\//i.test(cleaned)
    ? cleaned
    : /^(localhost|127\.0\.0\.1)(:\d+)?/i.test(cleaned)
      ? `http://${cleaned}`
      : `https://${cleaned}`

  // 没有现成标签时，自动新建一个（用户不必手动开）
  if (!browserTargetTabId(target)) {
    useTabsStore.getState().openBrowserTab(url, url)
    // 等待 webview 挂载并完成首帧
    await new Promise((r) => setTimeout(r, 1200))
  } else {
    const res = await navigate(target, url)
    if (!res) return { success: false, output: NO_BROWSER, errorCode: 'NO_BROWSER' }
    if (!res.ok) {
      return {
        success: false,
        output: `${res.detail}\n请检查地址拼写；若网络可达可换一个站点，或直接操作已打开的页面（browser_snapshot）。`,
        errorCode: 'NAVIGATE_FAILED',
      }
    }
    await new Promise((r) => setTimeout(r, 800))
  }

  // 导航后直接给首屏元素清单，省掉 snapshot 一轮往返
  const snap = await captureSnapshot(target)
  if (!snap) {
    return { success: true, output: `已导航到 ${url}（页面仍在加载，稍后用 browser_snapshot 查看）` }
  }

  const head = `已导航到 ${url}\n页面标题：${snap.title || '(无)'}`
  if (snap.elements.length === 0) {
    return {
      success: true,
      output: `${head}\n\n未发现可交互元素——页面可能是纯展示内容或仍在渲染。用 browser_read_page 读正文，或 browser_snapshot 复查。`,
    }
  }
  return {
    success: true,
    output: `${head}\n\n可交互元素（视口内 ${snap.elements.length} 个，全页约 ${snap.total} 个，直接按编号操作）：\n${formatElements(snap.elements)}\n\n——编号即最新；找其他内容用 browser_scroll 后 browser_snapshot，或传 all=true 看全页。`,
    meta: { url, total: snap.total },
  }
}

export async function execSnapshot(args: Record<string, unknown>): Promise<ToolResult> {
  const target = optString(args, 'target')
  const all = args.all === true || String(args.all) === 'true'

  const snap = await captureSnapshot(target, { all })
  if (!snap) {
    return {
      success: false,
      output: `${NO_BROWSER}\n（若页面正在导航中，稍等片刻再试）`,
      errorCode: 'NO_BROWSER',
    }
  }

  const scope = all
    ? `全页 ${snap.elements.length} 个`
    : `视口内 ${snap.elements.length} 个（全页约 ${snap.total} 个，传 all=true 看全页）`

  const modalLine = snap.modal
    ? `\n⚠ 页面有弹窗遮挡：「${snap.modal}」\n  ——弹窗可能挡住底层元素导致点击无效。若弹窗不是任务目标，先在清单里找关闭按钮（×/关闭/取消）点掉。`
    : ''

  if (snap.elements.length === 0) {
    return {
      success: true,
      output: `页面：${snap.url}\n标题：${snap.title || '(无)'}\n\n未发现可交互元素——可能仍在加载，建议 browser_wait_for 后重试。`,
    }
  }

  let body = `页面：${snap.url}\n标题：${snap.title || '(无)'}${modalLine}\n\n可交互元素（${scope}，click/type 按 [编号] 操作）：\n${formatElements(snap.elements)}`
  if (body.length > 9000) {
    body = `${body.slice(0, 9000)}\n…（已截断，共 ${body.length} 字；用 browser_scroll 滚动后重新 snapshot 查看其他区域）`
  }
  return { success: true, output: body, meta: { total: snap.total } }
}

export async function execReadPage(args: Record<string, unknown>): Promise<ToolResult> {
  const target = optString(args, 'target')
  const page = await readBrowserText(target)
  if (!page) return { success: false, output: NO_BROWSER, errorCode: 'NO_BROWSER' }

  const errors = page.console.filter((c) => c.level === 2).slice(-20)
  const warns = page.console.filter((c) => c.level === 1).slice(-10)

  const parts: string[] = [`页面：${page.url || '(空白)'}`, `标题：${page.title || '(无)'}`, '', '===== 页面正文 =====', page.text || '(空)']

  if (errors.length > 0) {
    parts.push('', `===== 控制台错误（最近 ${errors.length} 条） =====`)
    for (const e of errors) parts.push(`[${e.sourceId}:${e.line}] ${e.message}`)
  }
  if (warns.length > 0) {
    parts.push('', `===== 控制台警告（最近 ${warns.length} 条） =====`)
    for (const w of warns) parts.push(`[${w.sourceId}:${w.line}] ${w.message}`)
  }

  return {
    success: true,
    output: parts.join('\n'),
    meta: { url: page.url, errorCount: errors.length, warnCount: warns.length },
  }
}

export async function execConsoleMessages(args: Record<string, unknown>): Promise<ToolResult> {
  const target = optString(args, 'target')
  const level = optString(args, 'level') ?? 'all'
  const page = await readBrowserText(target, 0)
  if (!page) return { success: false, output: NO_BROWSER, errorCode: 'NO_BROWSER' }

  const filtered =
    level === 'error'
      ? page.console.filter((c) => c.level === 2)
      : level === 'warning'
        ? page.console.filter((c) => c.level === 1)
        : page.console

  if (filtered.length === 0) {
    return { success: true, output: `控制台没有${level === 'all' ? '' : level + ' 级别的'}消息。` }
  }

  const label = (l: number) => (l === 2 ? 'ERROR' : l === 1 ? 'WARN ' : 'LOG  ')
  const lines = filtered.slice(-60).map((c) => `[${label(c.level)}] ${c.message}`)
  return { success: true, output: `控制台消息（最近 ${lines.length} 条）：\n${lines.join('\n')}` }
}

export async function execNetworkRequests(args: Record<string, unknown>): Promise<ToolResult> {
  /*
   * 网络请求需要主进程的 webContents 调试接口才能拿到。
   * 这里用页面内 PerformanceObserver 的 resource timing 兜底：
   * 能拿到「发了哪些请求、耗时多少」，拿不到状态码——
   * 状态码要靠 browser_read_page 的控制台错误间接判断。
   */
  const target = optString(args, 'target')
  const failedOnly = args.failedOnly === true || String(args.failedOnly) === 'true'

  const res = await evaluate(
    target,
    `const entries = performance.getEntriesByType('resource')
      .map((e) => ({ name: e.name, type: e.initiatorType, duration: Math.round(e.duration) }))
    const filtered = ${failedOnly} ? entries.filter((e) => e.duration === 0 || e.duration > 3000) : entries
    return {
      total: entries.length,
      items: filtered.slice(-60).map((e) => e.duration + 'ms  [' + e.type + ']  ' + e.name)
    }`,
  )
  if (!res) return { success: false, output: NO_BROWSER, errorCode: 'NO_BROWSER' }
  if (!res.ok) return { success: false, output: res.result, errorCode: 'EVALUATE_FAILED' }

  return {
    success: true,
    output: `网络请求（基于 Resource Timing，不含状态码；失败请求请用 browser_read_page 看控制台错误）：\n${res.result}`,
  }
}

export async function execClick(args: Record<string, unknown>): Promise<ToolResult> {
  const target = optString(args, 'target')
  const index = num(args, 'index')
  if (index === undefined || !Number.isInteger(index) || index < 0) {
    return {
      success: false,
      output: `缺少或非法的 index 参数——取最近一次 browser_snapshot / browser_navigate 返回的 [编号]，如 {"index": 5}。\n${await quickElements(target)}`,
      errorCode: 'MISSING_ARG',
    }
  }

  const res = await clickElement(target, index)
  if (!res) return { success: false, output: NO_BROWSER, errorCode: 'NO_BROWSER' }
  if (!res.ok) {
    return {
      success: false,
      output: `${res.detail}\n${await quickElements(target)}`,
      errorCode: 'CLICK_FAILED',
    }
  }
  return {
    success: true,
    output: `${res.detail}\n页面：${res.url}\n\n点击可能触发跳转或异步加载——建议 browser_snapshot 确认变化，或 browser_wait_for 等就绪。`,
  }
}

export async function execType(args: Record<string, unknown>): Promise<ToolResult> {
  const target = optString(args, 'target')
  const index = num(args, 'index')
  const text = typeof args.text === 'string' ? args.text : ''
  if (index === undefined || !Number.isInteger(index) || index < 0) {
    return {
      success: false,
      output: `缺少或非法的 index 参数——取最近一次 snapshot 的 [编号]，如 {"index": 8, "text": "关键词"}。\n${await quickElements(target)}`,
      errorCode: 'MISSING_ARG',
    }
  }
  if (!text) {
    return { success: false, output: '缺少 text 参数（要输入的完整文本）', errorCode: 'MISSING_ARG' }
  }

  const submit = args.submit === true || String(args.submit) === 'true'
  const clear = args.clear === undefined ? true : args.clear === true || String(args.clear) === 'true'

  const res = await typeIntoElement(target, index, text, { submit, clear })
  if (!res) return { success: false, output: NO_BROWSER, errorCode: 'NO_BROWSER' }
  if (!res.ok) {
    return { success: false, output: `${res.detail}\n${await quickElements(target)}`, errorCode: 'TYPE_FAILED' }
  }
  return {
    success: true,
    output: `${res.detail}\n页面：${res.url}\n\n输入后建议 browser_snapshot 验证；若触发了提交跳转，用 browser_wait_for 等待。`,
  }
}

export async function execFillForm(args: Record<string, unknown>): Promise<ToolResult> {
  const target = optString(args, 'target')
  const rawFields = args.fields
  if (!Array.isArray(rawFields) || rawFields.length === 0) {
    return {
      success: false,
      output: `缺少 fields 参数——传 [{ "index": 1, "value": "admin" }, ...]。\n${await quickElements(target)}`,
      errorCode: 'MISSING_ARG',
    }
  }

  const results: string[] = []
  let allOk = true
  for (const raw of rawFields) {
    const item = raw as { index?: unknown; value?: unknown }
    const index = Number(item.index)
    const value = typeof item.value === 'string' ? item.value : String(item.value ?? '')
    if (!Number.isInteger(index) || index < 0) {
      results.push(`[跳过] 非法编号：${String(item.index)}`)
      allOk = false
      continue
    }
    const res = await typeIntoElement(target, index, value, { clear: true })
    if (!res) return { success: false, output: NO_BROWSER, errorCode: 'NO_BROWSER' }
    results.push(res.ok ? `✓ ${res.detail}` : `✗ ${res.detail}`)
    if (!res.ok) allOk = false
  }

  return {
    success: allOk,
    output: `表单填写结果：\n${results.join('\n')}${allOk ? '' : '\n\n有字段失败——用 browser_snapshot 确认当前页面状态后重试。'}`,
  }
}

export async function execSelectOption(args: Record<string, unknown>): Promise<ToolResult> {
  const target = optString(args, 'target')
  const index = num(args, 'index')
  const rawValues = args.values
  if (index === undefined || !Number.isInteger(index) || index < 0) {
    return {
      success: false,
      output: `缺少或非法的 index 参数。\n${await quickElements(target)}`,
      errorCode: 'MISSING_ARG',
    }
  }
  if (!Array.isArray(rawValues) || rawValues.length === 0) {
    return { success: false, output: '缺少 values 参数（要选中的选项值或显示文字）', errorCode: 'MISSING_ARG' }
  }

  const res = await selectOption(target, index, rawValues.map((v) => String(v)))
  if (!res) return { success: false, output: NO_BROWSER, errorCode: 'NO_BROWSER' }
  if (!res.ok) {
    return { success: false, output: `${res.detail}\n${await quickElements(target)}`, errorCode: 'SELECT_FAILED' }
  }
  return { success: true, output: res.detail }
}

export async function execHover(args: Record<string, unknown>): Promise<ToolResult> {
  const target = optString(args, 'target')
  const index = num(args, 'index')
  if (index === undefined || !Number.isInteger(index) || index < 0) {
    return {
      success: false,
      output: `缺少或非法的 index 参数。\n${await quickElements(target)}`,
      errorCode: 'MISSING_ARG',
    }
  }

  const res = await hoverElement(target, index)
  if (!res) return { success: false, output: NO_BROWSER, errorCode: 'NO_BROWSER' }
  if (!res.ok) return { success: false, output: res.detail, errorCode: 'HOVER_FAILED' }
  return { success: true, output: `${res.detail}\n悬停后可能出现了新元素——用 browser_snapshot 查看。` }
}

export async function execScroll(args: Record<string, unknown>): Promise<ToolResult> {
  const target = optString(args, 'target')
  const rawDir = optString(args, 'direction')?.toLowerCase() ?? 'down'
  if (!['up', 'down', 'left', 'right'].includes(rawDir)) {
    return {
      success: false,
      output: `direction 参数无效（${rawDir}），可选 up / down / left / right`,
      errorCode: 'SCHEMA',
    }
  }
  const rawAmount = num(args, 'amount')
  const amount = rawAmount && rawAmount > 0 ? Math.min(rawAmount, 5000) : 600

  const res = await scrollPage(target, rawDir as 'up' | 'down' | 'left' | 'right', amount)
  if (!res) return { success: false, output: NO_BROWSER, errorCode: 'NO_BROWSER' }
  if (!res.ok) return { success: false, output: res.detail, errorCode: 'SCROLL_FAILED' }
  return { success: true, output: `${res.detail}\n滚动后建议 browser_snapshot 获取新进入视口的元素（编号不变）。` }
}

export async function execPressKey(args: Record<string, unknown>): Promise<ToolResult> {
  const target = optString(args, 'target')
  const key = optString(args, 'key')
  if (!key) {
    return {
      success: false,
      output: '缺少 key 参数——要发送的按键，如 Enter / Escape / Tab / ArrowDown / Backspace',
      errorCode: 'MISSING_ARG',
    }
  }

  const res = await pressKey(target, key)
  if (!res) return { success: false, output: NO_BROWSER, errorCode: 'NO_BROWSER' }
  if (!res.ok) return { success: false, output: res.detail, errorCode: 'PRESS_FAILED' }
  return { success: true, output: `${res.detail}\n页面：${res.url}` }
}

export async function execWaitFor(args: Record<string, unknown>): Promise<ToolResult> {
  const target = optString(args, 'target')
  const text = optString(args, 'text')
  const selector = optString(args, 'selector')
  const rawTimeout = num(args, 'timeout')
  const timeout = rawTimeout && rawTimeout > 0 ? Math.min(rawTimeout, 30_000) : 8000

  const res = await waitFor(
    target,
    {
      ...(text !== undefined ? { text } : {}),
      ...(selector !== undefined ? { selector } : {}),
    },
    timeout,
  )
  if (!res) return { success: false, output: NO_BROWSER, errorCode: 'NO_BROWSER' }

  if (!res.ok) {
    // 超时即教学：附当前页面实际状态，让模型知道「等的东西没出现，但页面长这样」
    const quick = await quickElements(target)
    return {
      success: false,
      output: `${res.detail}\n\n当前页面实际状态：\n${quick}`,
      errorCode: 'WAIT_TIMEOUT',
    }
  }
  return { success: true, output: `${res.detail}\n页面：${res.url}` }
}

export async function execEvaluate(args: Record<string, unknown>): Promise<ToolResult> {
  const target = optString(args, 'target')
  const script = typeof args.script === 'string' ? args.script : ''
  if (!script.trim()) {
    return { success: false, output: '缺少 script 参数（JS 代码，必须用 return 返回结果）', errorCode: 'MISSING_ARG' }
  }

  const res = await evaluate(target, script)
  if (!res) return { success: false, output: NO_BROWSER, errorCode: 'NO_BROWSER' }
  if (!res.ok) return { success: false, output: res.result, errorCode: 'EVALUATE_FAILED' }

  const output = res.result.length > 8000 ? `${res.result.slice(0, 8000)}\n…（结果已截断）` : res.result
  return { success: true, output: `执行结果：\n${output}` }
}

export async function execGetAttribute(args: Record<string, unknown>): Promise<ToolResult> {
  const target = optString(args, 'target')
  const index = num(args, 'index')
  const name = optString(args, 'name')
  if (index === undefined || !Number.isInteger(index) || index < 0) {
    return { success: false, output: `缺少或非法的 index 参数。\n${await quickElements(target)}`, errorCode: 'MISSING_ARG' }
  }
  if (!name) {
    return { success: false, output: '缺少 name 参数（属性名，如 href / src / data-id）', errorCode: 'MISSING_ARG' }
  }

  const res = await getAttribute(target, index, name)
  if (!res) return { success: false, output: NO_BROWSER, errorCode: 'NO_BROWSER' }
  if (!res.ok) return { success: false, output: res.detail, errorCode: 'ATTRIBUTE_FAILED' }
  return { success: true, output: res.detail }
}

export async function execHandleDialog(args: Record<string, unknown>): Promise<ToolResult> {
  /*
   * 原生弹窗（alert/confirm/prompt）会阻塞渲染进程，必须由主进程处理。
   * 这里通过 IPC 通知主进程「下一次弹窗自动接受/拒绝」，
   * 因为 webview 的 dialog 事件只能在主进程侧接。
   */
  const accept = args.accept === true || String(args.accept) === 'true'
  const promptText = optString(args, 'promptText')

  const api = window.desktopAPI?.window
  if (!api?.setDialogHandler) {
    return {
      success: false,
      output: '当前环境不支持自动处理原生弹窗（仅 Electron 桌面端可用）。如遇弹窗请让用户手动处理。',
      errorCode: 'NOT_SUPPORTED',
    }
  }
  const result = await api.setDialogHandler({
    accept,
    ...(promptText !== undefined ? { promptText } : {}),
  })
  if (!result.ok) {
    return { success: false, output: result.error, errorCode: 'DIALOG_FAILED' }
  }
  return { success: true, output: `已设置：下一次原生弹窗将自动${accept ? '接受' : '拒绝'}${promptText ? `（输入「${promptText}」）` : ''}。请继续执行触发弹窗的操作。` }
}

export async function execUploadFile(args: Record<string, unknown>): Promise<ToolResult> {
  const target = optString(args, 'target')
  const index = num(args, 'index')
  const filePath = optString(args, 'path')
  if (index === undefined || !Number.isInteger(index) || index < 0) {
    return { success: false, output: `缺少或非法的 index 参数（文件输入元素编号）。\n${await quickElements(target)}`, errorCode: 'MISSING_ARG' }
  }
  if (!filePath) {
    return { success: false, output: '缺少 path 参数（要上传的文件绝对路径）', errorCode: 'MISSING_ARG' }
  }

  const tabId = browserTargetTabId(target)
  if (!tabId) return { success: false, output: NO_BROWSER, errorCode: 'NO_BROWSER' }

  const api = window.desktopAPI?.window
  if (!api?.uploadFileToWebview) {
    return {
      success: false,
      output: '当前环境不支持文件上传到内置浏览器（仅 Electron 桌面端可用）。',
      errorCode: 'NOT_SUPPORTED',
    }
  }
  const result = await api.uploadFileToWebview({ tabId, index, filePath })
  if (!result.ok) return { success: false, output: result.error, errorCode: 'UPLOAD_FAILED' }
  return { success: true, output: `已为 [${index}] 选择文件：${filePath}` }
}

export async function execScreenshot(args: Record<string, unknown>): Promise<ToolResult> {
  const target = optString(args, 'target')
  const tabId = browserTargetTabId(target)
  if (!tabId) return { success: false, output: NO_BROWSER, errorCode: 'NO_BROWSER' }

  const api = window.desktopAPI?.window
  if (!api?.captureWebview) {
    return {
      success: false,
      output: '当前环境不支持浏览器截图（仅 Electron 桌面端可用）。',
      errorCode: 'NOT_SUPPORTED',
    }
  }
  const result = await api.captureWebview({ tabId })
  if (!result.ok) return { success: false, output: result.error, errorCode: 'SCREENSHOT_FAILED' }

  return {
    success: true,
    output: '已截取当前页面。',
    images: [{ mimeType: 'image/png', data: result.data }],
  }
}

export async function execTabs(args: Record<string, unknown>): Promise<ToolResult> {
  const action = optString(args, 'action')
  const store = useTabsStore.getState()

  if (action === 'list') {
    const browserTabs = store.tabs.filter((t) => t.kind === 'browser')
    if (browserTabs.length === 0) return { success: true, output: '当前没有浏览器标签。' }
    const lines = browserTabs.map(
      (t) => `${t.id === store.activeId ? '*' : ' '} ${t.id}  ${t.title}  ${t.url ?? ''}`,
    )
    return { success: true, output: `浏览器标签（* 为当前活动）：\n${lines.join('\n')}` }
  }

  if (action === 'new') {
    const url = optString(args, 'url') ?? 'about:blank'
    const id = store.openBrowserTab(url, url)
    return { success: true, output: `已新建浏览器标签 ${id}（${url}）` }
  }

  if (action === 'close') {
    const tabId = optString(args, 'tabId') ?? store.activeId
    if (!tabId) return { success: false, output: '没有可关闭的标签', errorCode: 'MISSING_ARG' }
    store.close(tabId)
    return { success: true, output: `已关闭标签 ${tabId}` }
  }

  if (action === 'select') {
    const tabId = optString(args, 'tabId')
    if (!tabId) return { success: false, output: '缺少 tabId 参数', errorCode: 'MISSING_ARG' }
    store.activate(tabId)
    return { success: true, output: `已切换到标签 ${tabId}` }
  }

  return { success: false, output: `未知的 action：${action ?? '(空)'}，可选 list / new / close / select`, errorCode: 'SCHEMA' }
}

export async function execNavigateBack(args: Record<string, unknown>): Promise<ToolResult> {
  const target = optString(args, 'target')
  const res = await goHistory(target, 'back')
  if (!res) return { success: false, output: NO_BROWSER, errorCode: 'NO_BROWSER' }
  if (!res.ok) return { success: false, output: res.detail, errorCode: 'HISTORY_FAILED' }
  return { success: true, output: `${res.detail}\n页面：${res.url}` }
}
