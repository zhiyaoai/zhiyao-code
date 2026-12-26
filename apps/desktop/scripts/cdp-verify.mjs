/**
 * Electron 端到端验收脚本（通过 Chrome DevTools Protocol）。
 *
 * 用途：在真实 Electron 窗口中验证
 * 1. preload 是否成功注入 window.desktopAPI
 * 2. 登录页是否正常渲染
 * 3. 登录 → 主界面 → 打开文件夹 → 文件树 → 编辑器 全链路
 *
 * 运行：node scripts/cdp-verify.mjs
 * 前置：Electron 已用 --remote-debugging-port=9222 启动，后端在 8000 端口运行
 */

const CDP_BASE = 'http://127.0.0.1:9222'

/** 极简 CDP 客户端 */
class Cdp {
  constructor(ws) {
    this.ws = ws
    this.id = 0
    this.pending = new Map()
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data)
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id)
        this.pending.delete(msg.id)
        if (msg.error) reject(new Error(JSON.stringify(msg.error)))
        else resolve(msg.result)
      }
    })
  }

  static async connect(url) {
    const ws = new WebSocket(url)
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true })
      ws.addEventListener('error', () => reject(new Error('WebSocket 连接失败')), { once: true })
    })
    return new Cdp(ws)
  }

  send(method, params = {}) {
    const id = ++this.id
    this.ws.send(JSON.stringify({ id, method, params }))
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id)
          reject(new Error(`CDP 超时: ${method}`))
        }
      }, 30_000)
    })
  }

  /** 在页面上下文执行表达式，返回 JSON 值 */
  async evaluate(expression) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    })
    if (result.exceptionDetails) {
      throw new Error(`页面执行异常: ${result.exceptionDetails.text}`)
    }
    return result.result.value
  }

  close() {
    this.ws.close()
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const checks = []
function check(name, pass, detail = '') {
  checks.push({ name, pass, detail })
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`)
}

async function main() {
  // 找到应用页面
  const list = await (await fetch(`${CDP_BASE}/json/list`)).json()
  const page = list.find((t) => t.type === 'page' && t.url.includes('index.html'))
  if (!page) throw new Error('未找到应用页面，请确认 Electron 已启动')

  const cdp = await Cdp.connect(page.webSocketDebuggerUrl)

  // 0. 重置到未登录状态，保证可重复验收
  await cdp.evaluate(`
    (async () => {
      localStorage.clear()
      return true
    })()
  `)
  await cdp.send('Page.reload', { ignoreCache: true })
  await sleep(2500)

  // 1. preload 注入
  const apiShape = await cdp.evaluate(`
    (() => {
      const api = window.desktopAPI
      if (!api) return { ok: false }
      return {
        ok: true,
        hasFs: typeof api.fs?.readFile === 'function',
        hasShell: typeof api.shell?.runCommand === 'function',
        hasDialog: typeof api.shell?.openFolderDialog === 'function',
        fsMethods: api.fs ? Object.keys(api.fs).sort() : [],
      }
    })()
  `)
  check('preload 注入 window.desktopAPI', apiShape.ok === true, JSON.stringify(apiShape))
  check('fs API 完整（8 个方法）', apiShape.fsMethods?.length === 8, apiShape.fsMethods?.join(','))
  check('shell API 可用', apiShape.hasShell === true && apiShape.hasDialog === true)

  // 2. 登录页渲染
  const loginState = await cdp.evaluate(`
    (() => {
      const inputs = Array.from(document.querySelectorAll('input'))
      return {
        inputCount: inputs.length,
        placeholders: inputs.map(i => i.placeholder || i.name || ''),
        bodyText: document.body.innerText.slice(0, 300),
      }
    })()
  `)
  check('登录页有 4 个输入框', loginState.inputCount === 4, loginState.placeholders.join(' | '))

  // 3. 通过页面内 fetch 走真实登录流程（同时验证 CORS 与后端）
  const loginResult = await cdp.evaluate(`
    (async () => {
      const res = await fetch('http://localhost:8000/api/client/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tenant: 'default', username: 'admin', password: 'admin12345678' })
      })
      const json = await res.json()
      return { status: res.status, code: json.code, hasToken: Boolean(json.data?.access_token), user: json.data?.user?.username }
    })()
  `)
  check('登录接口可访问（CORS + 凭证正确）', loginResult.code === 200 && loginResult.hasToken === true, JSON.stringify(loginResult))

  // 4. 用真实 UI 操作登录（填写表单并点击）
  const uiLogin = await cdp.evaluate(`
    (async () => {
      const setNativeValue = (el, value) => {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
        setter.call(el, value)
        el.dispatchEvent(new Event('input', { bubbles: true }))
      }
      const inputs = Array.from(document.querySelectorAll('input'))
      if (inputs.length < 4) return { ok: false, reason: '输入框数量不足: ' + inputs.length }
      setNativeValue(inputs[0], 'http://localhost:8000')
      setNativeValue(inputs[1], 'default')
      setNativeValue(inputs[2], 'admin')
      setNativeValue(inputs[3], 'admin12345678')
      await new Promise(r => setTimeout(r, 200))
      const btn = Array.from(document.querySelectorAll('button')).find(b => /登录/.test(b.innerText))
      if (!btn) return { ok: false, reason: '未找到登录按钮' }
      btn.click()
      return { ok: true }
    })()
  `)
  check('UI 登录表单可填写并提交', uiLogin.ok === true, uiLogin.reason ?? '')

  await sleep(3500)

  // 5. 主界面渲染
  const mainState = await cdp.evaluate(`
    (() => {
      const text = document.body.innerText
      return {
        hasExplorer: /资源管理器|打开文件夹/.test(text),
        hasChat: /AI 助手|发送/.test(text),
        hasUser: /管理员/.test(text),
        hasModel: /DeepSeek/.test(text),
        stillLogin: document.querySelectorAll('input').length >= 4 && /租户标识/.test(text),
        snippet: text.slice(0, 400),
      }
    })()
  `)
  check('登录后进入主界面（资源管理器）', mainState.hasExplorer === true, '')
  check('登录后进入主界面（对话面板）', mainState.hasChat === true, '')
  check('标题栏显示用户与模型', mainState.hasUser === true && mainState.hasModel === true,
    `user=${mainState.hasUser} model=${mainState.hasModel}`)

  // 6. 文件系统 IPC 真实调用（读一个已知文件）
  const fsCall = await cdp.evaluate(`
    (async () => {
      const root = ${JSON.stringify(process.cwd())}
      const list = await window.desktopAPI.fs.list({ root, path: '' })
      if (!list.ok) return { ok: false, error: list.error }
      const first = list.data.find(e => e.type === 'file')
      let readOk = null
      if (first) {
        const r = await window.desktopAPI.fs.readFile({ root, path: first.path, limit: 3 })
        readOk = r.ok ? { lines: r.data.content.split('\\n').length, total: r.data.totalLines } : r.error
      }
      return { ok: true, count: list.data.length, firstFile: first?.path ?? null, readOk }
    })()
  `)
  check('IPC 目录列举可用', fsCall.ok === true, `entries=${fsCall.count} first=${fsCall.firstFile}`)
  check('IPC 文件读取可用', fsCall.ok === true && fsCall.readOk !== null && typeof fsCall.readOk === 'object',
    JSON.stringify(fsCall.readOk))

  // 7. 路径逃逸防护（安全红线）
  const escape = await cdp.evaluate(`
    (async () => {
      const root = ${JSON.stringify(process.cwd())}
      const r = await window.desktopAPI.fs.readFile({ root, path: '../../../etc/passwd' })
      return { blocked: r.ok === false, error: r.ok ? null : r.error }
    })()
  `)
  check('路径逃逸被拦截（安全红线）', escape.blocked === true, escape.error ?? '')

  // 8. 命令执行 IPC
  const cmd = await cdp.evaluate(`
    (async () => {
      const r = await window.desktopAPI.shell.runCommand({ cwd: ${JSON.stringify(process.cwd())}, command: 'node --version' })
      if (!r.ok) return { ok: false, error: r.error }
      return { ok: true, exitCode: r.data.exitCode, stdout: r.data.stdout.trim() }
    })()
  `)
  check('IPC 命令执行可用', cmd.ok === true && cmd.exitCode === 0, cmd.stdout ?? cmd.error)

  // 9. 模型列表（需登录态）
  const models = await cdp.evaluate(`
    (async () => {
      const raw = localStorage.getItem('zhiyao:auth')
      if (!raw) return { ok: false, error: '无登录态' }
      const token = JSON.parse(raw)?.state?.token
      if (!token) return { ok: false, error: '无 token' }
      const res = await fetch('http://localhost:8000/api/client/models', {
        headers: { Authorization: 'Bearer ' + token }
      })
      const json = await res.json()
      return { ok: json.code === 200, count: json.data?.items?.length ?? 0, names: (json.data?.items ?? []).map(m => m.name) }
    })()
  `)
  check('模型列表接口可用', models.ok === true && models.count > 0, `${models.count} 个: ${models.names?.join(',')}`)

  // 10. 设置项目根目录 → 文件树渲染 → 点击文件 → 编辑器显示
  const projectRoot = process.cwd()
  const treeState = await cdp.evaluate(`
    (async () => {
      const store = window.__zhiyao_workspace_store
      return { hasDebugHook: Boolean(store) }
    })()
  `)
  void treeState

  // 直接通过 UI 操作：点击"打开文件夹"不可行（会弹系统对话框），
  // 改为通过 localStorage 注入 projectRoot 后刷新页面，验证文件树与编辑器
  await cdp.evaluate(`
    (async () => {
      const raw = localStorage.getItem('zhiyao:workspace')
      const parsed = raw ? JSON.parse(raw) : { state: {}, version: 0 }
      parsed.state = { ...(parsed.state ?? {}), projectRoot: ${JSON.stringify(projectRoot)} }
      localStorage.setItem('zhiyao:workspace', JSON.stringify(parsed))
      return true
    })()
  `)
  await cdp.send('Page.reload', { ignoreCache: false })
  await sleep(3000)

  const treeRendered = await cdp.evaluate(`
    (() => {
      const text = document.body.innerText
      const items = Array.from(document.querySelectorAll('[role="treeitem"], .semi-tree-option, li'))
        .map(el => el.innerText.trim())
        .filter(Boolean)
      return {
        hasRootName: /zhiyao-code|desktop|src|electron/.test(text),
        itemCount: items.length,
        sample: items.slice(0, 8),
      }
    })()
  `)
  check('文件树已渲染项目内容', treeRendered.hasRootName === true,
    `${treeRendered.itemCount} 项: ${treeRendered.sample.join(' | ')}`)

  // 点击第一个文件节点，验证编辑器打开
  const editorState = await cdp.evaluate(`
    (async () => {
      const nodes = Array.from(document.querySelectorAll('*'))
        .filter(el => el.children.length === 0 && /^package\\.json$|^index\\.html$/.test((el.textContent || '').trim()))
      if (nodes.length === 0) return { ok: false, reason: '未找到可点击的文件节点' }
      const target = nodes.find(el => (el.textContent || '').trim() === 'package.json') ?? nodes[0]
      const clicked = (target.textContent || '').trim()
      target.click()
      await new Promise(r => setTimeout(r, 1500))
      // 编辑器 textarea 不是 Semi 的输入框（无 semi-input-textarea 类）
      const textareas = Array.from(document.querySelectorAll('textarea'))
      const editor = textareas.find(t => !t.className.includes('semi-input-textarea'))
      return {
        ok: true,
        clicked,
        hasEditor: Boolean(editor),
        contentLength: editor ? editor.value.length : 0,
        preview: editor ? editor.value.slice(0, 40) : '',
        hasTab: document.body.innerText.includes(clicked),
      }
    })()
  `)
  check('点击文件后编辑器加载内容',
    editorState.ok === true && editorState.hasEditor === true && editorState.contentLength > 0 && editorState.hasTab === true,
    `clicked=${editorState.clicked} chars=${editorState.contentLength} tab=${editorState.hasTab} preview=${JSON.stringify(editorState.preview)}`)

  // 11. 对话发送链路（无 Key 时应返回明确错误而非崩溃）
  const chatState = await cdp.evaluate(`
    (async () => {
      const chatInput = Array.from(document.querySelectorAll('textarea'))
        .find(t => t.className.includes('semi-input-textarea') && /描述需求|Enter/.test(t.placeholder || ''))
      if (!chatInput) return { ok: false, reason: '未找到对话输入框' }
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set
      setter.call(chatInput, '你好')
      chatInput.dispatchEvent(new Event('input', { bubbles: true }))
      await new Promise(r => setTimeout(r, 300))
      const btn = Array.from(document.querySelectorAll('button')).find(b => /发送/.test(b.innerText))
      if (!btn) return { ok: false, reason: '未找到发送按钮' }
      btn.click()
      await new Promise(r => setTimeout(r, 5000))
      const text = document.body.innerText
      return {
        ok: true,
        hasUserMsg: text.includes('你好'),
        hasErrorHint: /API Key|未配置|失败|错误/.test(text),
        snippet: text.slice(-300),
      }
    })()
  `)
  check('对话发送链路可用（错误被正确降级）',
    chatState.ok === true && chatState.hasUserMsg === true && chatState.hasErrorHint === true,
    chatState.reason ?? `userMsg=${chatState.hasUserMsg} errHint=${chatState.hasErrorHint} tail=${JSON.stringify(chatState.snippet)}`)

  cdp.close()

  const failed = checks.filter((c) => !c.pass)
  console.log(`\n=== 结果：${checks.length - failed.length}/${checks.length} 通过 ===`)
  if (failed.length > 0) {
    console.log('失败项：')
    for (const f of failed) console.log(`  - ${f.name}: ${f.detail}`)
    process.exit(1)
  }
}

main().catch((err) => {
  console.error('验收脚本异常:', err.message)
  process.exit(1)
})
