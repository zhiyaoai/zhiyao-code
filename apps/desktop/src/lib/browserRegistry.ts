/**
 * 内置浏览器注册表。
 *
 * 职责：把「渲染进程 DOM 里的 webview」登记起来，供 AI 工具按标签 id 找到目标页面。
 *
 * 移植自旧版 ZyCode 的 browserRegistry，改动：
 * - 从「画板节点 id」改为「编辑器标签 id」，与新的标签页模型对齐
 * - 去掉画板专属逻辑（节点定位、AI 动作条、人机锁）
 * - snapshot 增强：元素直接带 checked / disabled / value（旧版要单独调三个工具）
 *
 * 为什么用 Electron <webview> 而不是 BrowserView：
 * webview 是渲染进程里的 DOM 元素，能随标签页一起布局、隐藏、销毁，
 * 而 BrowserView 是主进程对象，需要手工同步位置，标签切换时容易错位。
 */

/** webview 的最小接口（Electron 的 WebviewTag，类型上做窄化便于测试） */
export interface WebviewLike extends HTMLElement {
  getURL(): string
  loadURL(url: string): Promise<void> | void
  executeJavaScript(code: string, userGesture?: boolean): Promise<unknown>
  reload?(): void
  goBack?(): void
  goForward?(): void
  canGoBack?(): boolean
  canGoForward?(): boolean
  sendInputEvent?(event: { type: string; keyCode?: string }): void
  getWebContentsId?(): number
}

/** 控制台条目 */
export interface BrowserConsoleEntry {
  /** 0=log 1=warning 2=error（Chromium console-message 的 level） */
  level: number
  message: string
  line: number
  sourceId: string
  at: number
}

interface Entry {
  webview: WebviewLike
  console: BrowserConsoleEntry[]
  /** 最近一次导航开始时间，用于判断是否仍在加载 */
  navigating: boolean
}

const MAX_CONSOLE = 200
const registry = new Map<string, Entry>()

/** 注册 / 更新一个标签的 webview（重复注册会覆盖，用于 webview 重挂载） */
export function registerBrowserView(
  tabId: string,
  webview: WebviewLike,
  onConsole?: (e: BrowserConsoleEntry) => void,
): void {
  unregisterBrowserView(tabId)
  const entry: Entry = { webview, console: [], navigating: false }
  registry.set(tabId, entry)

  const listener = (ev: Event) => {
    const { level, message, line, sourceId } = ev as CustomEvent & {
      level?: number
      message?: string
      line?: number
      sourceId?: string
    }
    const item: BrowserConsoleEntry = {
      level: typeof level === 'number' ? level : 0,
      message: String(message ?? ''),
      line: typeof line === 'number' ? line : 0,
      sourceId: String(sourceId ?? ''),
      at: Date.now(),
    }
    entry.console.push(item)
    if (entry.console.length > MAX_CONSOLE) {
      entry.console.splice(0, entry.console.length - MAX_CONSOLE)
    }
    onConsole?.(item)
  }
  webview.addEventListener('console-message', listener)

  // 导航状态守卫：文档销毁重建期间 executeJavaScript 注定失败，提前标记避免无效调用
  webview.addEventListener('did-start-navigation', () => {
    entry.navigating = true
  })
  const clearNavigating = () => {
    entry.navigating = false
  }
  webview.addEventListener('did-navigate', clearNavigating)
  webview.addEventListener('did-navigate-in-page', clearNavigating)
  webview.addEventListener('did-fail-load', clearNavigating)
}

export function unregisterBrowserView(tabId: string): void {
  registry.delete(tabId)
}

/** 列出已挂载的浏览器标签 */
export function listBrowserViews(): Array<{ tabId: string; url: string }> {
  const out: Array<{ tabId: string; url: string }> = []
  registry.forEach((entry, tabId) => {
    let url = ''
    try {
      url = entry.webview.getURL()
    } catch {
      url = ''
    }
    out.push({ tabId, url })
  })
  return out
}

/**
 * 解析目标标签。
 *
 * target 可以是标签 id、URL 关键词（hostname/路径模糊匹配）。
 * 缺省时取第一个有 URL 的标签——与旧版一致，单标签场景下就是它自己。
 */
function findEntry(target?: string): { entry: Entry; tabId: string } | null {
  if (target) {
    // 1. 精确标签 id
    const byId = registry.get(target)
    if (byId) return { entry: byId, tabId: target }
    // 2. URL 关键词匹配
    const lower = target.toLowerCase()
    for (const [tabId, entry] of registry) {
      try {
        if (entry.webview.getURL().toLowerCase().includes(lower)) return { entry, tabId }
      } catch {
        // 忽略单个节点取 URL 失败
      }
    }
    return null
  }
  for (const [tabId, entry] of registry) {
    try {
      if (entry.webview.getURL()) return { entry, tabId }
    } catch {
      // 忽略
    }
  }
  // 兜底：任何已注册的标签（哪怕是空白页）
  for (const [tabId, entry] of registry) return { entry, tabId }
  return null
}

/** 当前目标标签 id（供动作前判断是否存在） */
export function browserTargetTabId(target?: string): string | null {
  return findEntry(target)?.tabId ?? null
}

function safeURL(entry: Entry): string {
  try {
    return entry.webview.getURL()
  } catch {
    return ''
  }
}

/** 页面正文 + 控制台快照（read_page 工具用） */
export interface BrowserPageText {
  tabId: string
  url: string
  title: string
  text: string
  console: BrowserConsoleEntry[]
}

export async function readBrowserText(
  target?: string,
  maxText = 8000,
): Promise<BrowserPageText | null> {
  const hit = findEntry(target)
  if (!hit) return null
  const { entry, tabId } = hit

  let text = ''
  let title = ''
  try {
    text = String(
      (await entry.webview.executeJavaScript('document.body ? document.body.innerText : ""')) ?? '',
    )
    title = String((await entry.webview.executeJavaScript('document.title')) ?? '')
  } catch {
    return null
  }

  return {
    tabId,
    url: safeURL(entry),
    title,
    text: text.length > maxText ? `${text.slice(0, maxText)}\n…（正文已截断，共 ${text.length} 字）` : text,
    console: [...entry.console],
  }
}

/** 可交互元素选择器（snapshot 与动作共用同一口径，否则编号对不上） */
const INTERACTIVE_SEL =
  'a[href],button,input,textarea,select,[contenteditable="true"],[contenteditable=""],[role="button"],[role="link"],[role="tab"],[role="checkbox"],[role="menuitem"],[role="option"],[role="textbox"],[role="combobox"],[role="searchbox"],[role="switch"],[onclick]'

/** snapshot 返回的元素 */
export interface BrowserElement {
  index: number
  tag: string
  role?: string
  type?: string
  text?: string
  placeholder?: string
  value?: string
  ariaLabel?: string
  name?: string
  id?: string
  /** 以下三项旧版要单独调工具查，这里直接带上，省三轮往返 */
  checked?: boolean
  disabled?: boolean
  inViewport: boolean
  rect: { x: number; y: number; w: number; h: number }
  iframePath?: string
}

export interface BrowserSnapshotResult {
  tabId: string
  url: string
  title: string
  total: number
  elements: BrowserElement[]
  /** 视口中心被弹窗遮挡时的弹窗文本 */
  modal: string | null
}

/**
 * snapshot 注入脚本。
 *
 * 关键设计（沿用旧版验证过的结论）：
 * 1. 编号按全页 DOM 顺序分配并写入 __zyidx，滚动后编号不变——
 *    AI 之前记住的编号在滚动后依然有效，这是精准点击的基础
 * 2. 默认只返回视口内（≤60），all=true 才返回全页（≤250）。
 *    重交互页面 250 个元素平铺会让模型迷失（旧版实测退化成空参调用死循环）
 * 3. 元素直接带 checked/disabled/value，省掉 is_checked/is_enabled/get_input_value 三次往返
 * 4. 检测视口中心是否被 role=dialog 遮挡，显式告知 AI「先处理弹窗」
 */
const SNAPSHOT_SCRIPT = `(all) => {
  try {
    const SEL = ${JSON.stringify(INTERACTIVE_SEL)}
    function clearIdx(doc) {
      try { doc.querySelectorAll('[__zyidx]').forEach((el) => el.removeAttribute('__zyidx')) } catch (e) {}
      try { doc.querySelectorAll('iframe').forEach((f) => { try { clearIdx(f.contentDocument) } catch (e) {} }) } catch (e) {}
    }
    clearIdx(document)
    const vw = window.innerWidth, vh = window.innerHeight
    const out = []
    let i = 0
    function collect(doc, iframePath) {
      if (i >= 250) return
      for (const el of doc.querySelectorAll(SEL)) {
        if (i >= 250) break
        const tag = el.tagName.toLowerCase()
        if (tag === 'input' && (el.type === 'hidden' || el.type === 'file')) continue
        if (el.getAttribute('aria-disabled') === 'true') continue
        const r = el.getBoundingClientRect()
        if (r.width === 0 && r.height === 0) continue
        const inVp = r.top < vh && r.bottom > 0 && r.left < vw && r.right > 0
        el.setAttribute('__zyidx', String(i))
        if ((all || inVp) && (all || out.length < 60)) {
          const txt = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 80)
          out.push({
            index: i, tag,
            role: el.getAttribute('role') || undefined,
            type: tag === 'input' ? (el.getAttribute('type') || 'text') : undefined,
            text: txt || undefined,
            placeholder: el.getAttribute('placeholder') || undefined,
            value: (typeof el.value === 'string' && el.value) ? el.value.slice(0, 200) : undefined,
            ariaLabel: el.getAttribute('aria-label') || undefined,
            name: el.getAttribute('name') || undefined,
            id: el.id || undefined,
            checked: (tag === 'input' || el.getAttribute('role') === 'checkbox' || el.getAttribute('role') === 'switch') ? !!el.checked : undefined,
            disabled: !!el.disabled,
            inViewport: inVp,
            rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
            iframePath: iframePath || undefined,
          })
        }
        i++
      }
      try {
        const iframes = doc.querySelectorAll('iframe')
        iframes.forEach((f, idx) => {
          if (i >= 250) return
          const childPath = iframePath ? iframePath + '.' + idx : String(idx)
          try {
            const cd = f.contentDocument
            if (cd) collect(cd, childPath)
            else out.push({ index: -1, tag: 'iframe', text: '[跨域iframe 内部不可访问]', value: f.src || '', iframePath: childPath, inViewport: true, disabled: false, rect: { x: 0, y: 0, w: 0, h: 0 } })
          } catch (e) {
            out.push({ index: -1, tag: 'iframe', text: '[跨域iframe 内部不可访问]', value: f.src || '', iframePath: childPath, inViewport: true, disabled: false, rect: { x: 0, y: 0, w: 0, h: 0 } })
          }
        })
      } catch (e) {}
    }
    collect(document, '')
    let modal = null
    try {
      const top = document.elementFromPoint(Math.round(vw / 2), Math.round(vh / 2))
      const dlg = top && top.closest ? top.closest('[role="dialog"], [aria-modal="true"]') : null
      if (dlg) {
        const mt = (dlg.getAttribute('aria-label') || dlg.innerText || dlg.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 60)
        modal = mt || '未命名弹窗'
      }
    } catch (e) {}
    return { url: location.href, title: document.title, total: i, elements: out, modal }
  } catch (e) {
    return { title: '', total: 0, elements: [], modal: null }
  }
}`

/** 采集可交互元素快照 */
export async function captureSnapshot(
  target?: string,
  opts?: { all?: boolean },
): Promise<BrowserSnapshotResult | null> {
  const hit = findEntry(target)
  if (!hit) return null
  const { entry, tabId } = hit

  // 导航中不执行脚本：Electron 会在 reject 前打印噪音日志
  if (entry.navigating) return null

  try {
    const res = (await entry.webview.executeJavaScript(
      `(${SNAPSHOT_SCRIPT})(${opts?.all ? 'true' : 'false'})`,
      true,
    )) as {
      url?: string
      title?: string
      total?: number
      elements?: BrowserElement[]
      modal?: string | null
    } | null
    if (!res) return null
    return {
      tabId,
      url: res.url ?? safeURL(entry),
      title: res.title ?? '',
      total: res.total ?? 0,
      elements: res.elements ?? [],
      modal: res.modal ?? null,
    }
  } catch {
    return null
  }
}

/** 动作结果 */
export interface BrowserActionResult {
  tabId: string
  ok: boolean
  url: string
  detail: string
}

/** 点击指定编号的元素 */
export async function clickElement(
  target: string | undefined,
  index: number,
): Promise<BrowserActionResult | null> {
  const hit = findEntry(target)
  if (!hit) return null
  const { entry, tabId } = hit

  const script = `(() => {
    const el = document.querySelector('[__zyidx="${index}"]')
    if (!el) return { ok: false, detail: '编号 ${index} 不存在——页面可能已变化，请重新 snapshot 获取最新编号' }
    const label = (el.innerText || el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.tagName).replace(/\\s+/g, ' ').trim().slice(0, 40)
    el.scrollIntoView({ block: 'center', behavior: 'instant' })
    el.focus && el.focus()
    el.click()
    return { ok: true, detail: '已点击 [${index}] <' + el.tagName.toLowerCase() + '> "' + label + '"' }
  })()`

  try {
    const res = (await entry.webview.executeJavaScript(script, true)) as
      | { ok?: boolean; detail?: string }
      | undefined
    return {
      tabId,
      ok: Boolean(res?.ok),
      url: safeURL(entry),
      detail: res?.detail ?? '点击未返回结果',
    }
  } catch (err) {
    return { tabId, ok: false, url: safeURL(entry), detail: `点击失败：${String(err)}` }
  }
}

/** 向指定编号的元素输入文本 */
export async function typeIntoElement(
  target: string | undefined,
  index: number,
  text: string,
  opts?: { submit?: boolean; clear?: boolean },
): Promise<BrowserActionResult | null> {
  const hit = findEntry(target)
  if (!hit) return null
  const { entry, tabId } = hit

  const payload = JSON.stringify({ index, text, submit: Boolean(opts?.submit), clear: opts?.clear !== false })

  const script = `(() => {
    const { index, text, submit, clear } = ${payload}
    const el = document.querySelector('[__zyidx="' + index + '"]')
    if (!el) return { ok: false, detail: '编号 ' + index + ' 不存在——请重新 snapshot' }
    el.scrollIntoView({ block: 'center', behavior: 'instant' })
    el.focus && el.focus()
    const tag = el.tagName.toLowerCase()
    if (tag === 'input' || tag === 'textarea') {
      const next = clear ? text : (el.value || '') + text
      const setter = Object.getOwnPropertyDescriptor(
        tag === 'input' ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype, 'value'
      ).set
      setter.call(el, next)
      el.dispatchEvent(new Event('input', { bubbles: true }))
      el.dispatchEvent(new Event('change', { bubbles: true }))
    } else if (el.isContentEditable) {
      if (clear) el.textContent = ''
      el.textContent = (el.textContent || '') + text
      el.dispatchEvent(new InputEvent('input', { bubbles: true }))
    } else {
      return { ok: false, detail: '编号 ' + index + ' 不是可输入元素（<' + tag + '>）' }
    }
    if (submit) {
      const enter = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }
      el.dispatchEvent(new KeyboardEvent('keydown', enter))
      el.dispatchEvent(new KeyboardEvent('keyup', enter))
      if (el.form && typeof el.form.requestSubmit === 'function') { try { el.form.requestSubmit() } catch (e) {} }
    }
    return { ok: true, detail: '已向 [' + index + '] 输入 ' + text.length + ' 字' + (submit ? ' 并提交' : '') }
  })()`

  try {
    const res = (await entry.webview.executeJavaScript(script, true)) as
      | { ok?: boolean; detail?: string }
      | undefined
    return {
      tabId,
      ok: Boolean(res?.ok),
      url: safeURL(entry),
      detail: res?.detail ?? '输入未返回结果',
    }
  } catch (err) {
    return { tabId, ok: false, url: safeURL(entry), detail: `输入失败：${String(err)}` }
  }
}

/** 滚动页面 */
export async function scrollPage(
  target: string | undefined,
  direction: 'up' | 'down' | 'left' | 'right',
  amount: number,
): Promise<BrowserActionResult | null> {
  const hit = findEntry(target)
  if (!hit) return null
  const { entry, tabId } = hit

  const dx = direction === 'left' ? -amount : direction === 'right' ? amount : 0
  const dy = direction === 'up' ? -amount : direction === 'down' ? amount : 0

  try {
    const res = (await entry.webview.executeJavaScript(
      `(() => { window.scrollBy(${dx}, ${dy}); return { x: window.scrollX, y: window.scrollY } })()`,
      true,
    )) as { x?: number; y?: number } | undefined
    return {
      tabId,
      ok: true,
      url: safeURL(entry),
      detail: `已向${direction === 'down' ? '下' : direction === 'up' ? '上' : direction === 'left' ? '左' : '右'}滚动 ${amount}px（当前位置 y=${res?.y ?? '?'}）`,
    }
  } catch (err) {
    return { tabId, ok: false, url: safeURL(entry), detail: `滚动失败：${String(err)}` }
  }
}

/** 等待条件：文本出现 / 元素出现 / 页面稳定 */
export async function waitFor(
  target: string | undefined,
  condition: { text?: string; selector?: string },
  timeoutMs: number,
): Promise<BrowserActionResult | null> {
  const hit = findEntry(target)
  if (!hit) return null
  const { entry, tabId } = hit

  const payload = JSON.stringify({ text: condition.text ?? '', selector: condition.selector ?? '' })
  const deadline = Date.now() + timeoutMs

  // 轮询放在渲染进程内，避免主进程反复 executeJavaScript
  const script = `(async () => {
    const { text, selector } = ${payload}
    const deadline = Date.now() + ${timeoutMs}
    while (Date.now() < deadline) {
      if (selector) {
        if (document.querySelector(selector)) return { ok: true, detail: '元素已出现：' + selector }
      } else if (text) {
        const body = document.body ? document.body.innerText : ''
        if (body.includes(text)) return { ok: true, detail: '文本已出现：' + text }
      } else {
        if (document.readyState === 'complete') return { ok: true, detail: '页面已就绪' }
      }
      await new Promise((r) => setTimeout(r, 200))
    }
    return { ok: false, detail: '等待超时（${timeoutMs}ms）' }
  })()`

  try {
    const res = (await entry.webview.executeJavaScript(script, true)) as
      | { ok?: boolean; detail?: string }
      | undefined
    return {
      tabId,
      ok: Boolean(res?.ok),
      url: safeURL(entry),
      detail: res?.detail ?? `等待超时（${deadline - Date.now()}ms 剩余）`,
    }
  } catch (err) {
    return { tabId, ok: false, url: safeURL(entry), detail: `等待失败：${String(err)}` }
  }
}

/** 发送按键（原生 KeyboardEvent，Tab/Enter/Escape 等） */
export async function pressKey(
  target: string | undefined,
  key: string,
): Promise<BrowserActionResult | null> {
  const hit = findEntry(target)
  if (!hit) return null
  const { entry, tabId } = hit

  const payload = JSON.stringify(key)
  const script = `(() => {
    const key = ${payload}
    const el = document.activeElement || document.body
    const ev = { key, code: key, bubbles: true, cancelable: true }
    el.dispatchEvent(new KeyboardEvent('keydown', ev))
    el.dispatchEvent(new KeyboardEvent('keyup', ev))
    return { ok: true, detail: '已发送按键 ' + key }
  })()`

  try {
    const res = (await entry.webview.executeJavaScript(script, true)) as
      | { ok?: boolean; detail?: string }
      | undefined
    return {
      tabId,
      ok: Boolean(res?.ok),
      url: safeURL(entry),
      detail: res?.detail ?? '按键未返回结果',
    }
  } catch (err) {
    return { tabId, ok: false, url: safeURL(entry), detail: `按键失败：${String(err)}` }
  }
}

/** 前进 / 后退 */
export async function goHistory(
  target: string | undefined,
  direction: 'back' | 'forward',
): Promise<BrowserActionResult | null> {
  const hit = findEntry(target)
  if (!hit) return null
  const { entry, tabId } = hit

  try {
    if (direction === 'back') entry.webview.goBack?.()
    else entry.webview.goForward?.()
    return {
      tabId,
      ok: true,
      url: safeURL(entry),
      detail: direction === 'back' ? '已后退' : '已前进',
    }
  } catch (err) {
    return { tabId, ok: false, url: safeURL(entry), detail: `${direction} 失败：${String(err)}` }
  }
}

/** 导航到指定地址 */
export async function navigate(
  target: string | undefined,
  url: string,
): Promise<BrowserActionResult | null> {
  const hit = findEntry(target)
  if (!hit) return null
  const { entry, tabId } = hit

  try {
    await entry.webview.loadURL(url)
    return { tabId, ok: true, url, detail: `已导航到 ${url}` }
  } catch (err) {
    return { tabId, ok: false, url: safeURL(entry), detail: `导航失败：${String(err)}` }
  }
}

/** 只读 JS 求值（browser_evaluate） */
export async function evaluate(
  target: string | undefined,
  script: string,
): Promise<{ tabId: string; ok: boolean; url: string; result: string } | null> {
  const hit = findEntry(target)
  if (!hit) return null
  const { entry, tabId } = hit

  try {
    const res = await entry.webview.executeJavaScript(
      `(() => { ${script} })()`,
      true,
    )
    const text = typeof res === 'string' ? res : JSON.stringify(res, null, 2)
    return { tabId, ok: true, url: safeURL(entry), result: String(text ?? '') }
  } catch (err) {
    return { tabId, ok: false, url: safeURL(entry), result: `执行失败：${String(err)}` }
  }
}

/** 读取元素属性（browser_get_attribute） */
export async function getAttribute(
  target: string | undefined,
  index: number,
  name: string,
): Promise<{ tabId: string; ok: boolean; url: string; detail: string } | null> {
  const hit = findEntry(target)
  if (!hit) return null
  const { entry, tabId } = hit

  const payload = JSON.stringify({ index, name })
  const script = `(() => {
    const { index, name } = ${payload}
    const el = document.querySelector('[__zyidx="' + index + '"]')
    if (!el) return { ok: false, detail: '编号 ' + index + ' 不存在——请重新 snapshot' }
    const v = el.getAttribute(name)
    return { ok: true, detail: '[' + index + '] 的 ' + name + ' = ' + (v === null ? '(不存在)' : v) }
  })()`

  try {
    const res = (await entry.webview.executeJavaScript(script, true)) as
      | { ok?: boolean; detail?: string }
      | undefined
    return {
      tabId,
      ok: Boolean(res?.ok),
      url: safeURL(entry),
      detail: res?.detail ?? '未返回结果',
    }
  } catch (err) {
    return { tabId, ok: false, url: safeURL(entry), detail: `读取属性失败：${String(err)}` }
  }
}

/** 悬停元素 */
export async function hoverElement(
  target: string | undefined,
  index: number,
): Promise<BrowserActionResult | null> {
  const hit = findEntry(target)
  if (!hit) return null
  const { entry, tabId } = hit

  const script = `(() => {
    const el = document.querySelector('[__zyidx="${index}"]')
    if (!el) return { ok: false, detail: '编号 ${index} 不存在——请重新 snapshot' }
    el.scrollIntoView({ block: 'center', behavior: 'instant' })
    const r = el.getBoundingClientRect()
    const opts = { bubbles: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }
    el.dispatchEvent(new MouseEvent('mouseover', opts))
    el.dispatchEvent(new MouseEvent('mouseenter', opts))
    el.dispatchEvent(new MouseEvent('mousemove', opts))
    return { ok: true, detail: '已悬停 [${index}]' }
  })()`

  try {
    const res = (await entry.webview.executeJavaScript(script, true)) as
      | { ok?: boolean; detail?: string }
      | undefined
    return {
      tabId,
      ok: Boolean(res?.ok),
      url: safeURL(entry),
      detail: res?.detail ?? '悬停未返回结果',
    }
  } catch (err) {
    return { tabId, ok: false, url: safeURL(entry), detail: `悬停失败：${String(err)}` }
  }
}

/** 下拉框选择（browser_select_option） */
export async function selectOption(
  target: string | undefined,
  index: number,
  values: string[],
): Promise<BrowserActionResult | null> {
  const hit = findEntry(target)
  if (!hit) return null
  const { entry, tabId } = hit

  const payload = JSON.stringify({ index, values })
  const script = `(() => {
    const { index, values } = ${payload}
    const el = document.querySelector('[__zyidx="' + index + '"]')
    if (!el) return { ok: false, detail: '编号 ' + index + ' 不存在——请重新 snapshot' }
    if (el.tagName.toLowerCase() !== 'select') return { ok: false, detail: '编号 ' + index + ' 不是 <select>' }
    const set = new Set(values)
    let matched = 0
    for (const opt of el.options) {
      const hit = set.has(opt.value) || set.has(opt.textContent.trim())
      opt.selected = hit
      if (hit) matched++
    }
    if (matched === 0) {
      const available = Array.from(el.options).slice(0, 10).map((o) => o.value + '(' + o.textContent.trim() + ')')
      return { ok: false, detail: '没有匹配的选项。可选值：' + available.join(', ') }
    }
    el.dispatchEvent(new Event('input', { bubbles: true }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
    return { ok: true, detail: '已选择 ' + matched + ' 项：' + values.join(', ') }
  })()`

  try {
    const res = (await entry.webview.executeJavaScript(script, true)) as
      | { ok?: boolean; detail?: string }
      | undefined
    return {
      tabId,
      ok: Boolean(res?.ok),
      url: safeURL(entry),
      detail: res?.detail ?? '选择未返回结果',
    }
  } catch (err) {
    return { tabId, ok: false, url: safeURL(entry), detail: `选择失败：${String(err)}` }
  }
}
