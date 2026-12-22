/**
 * memory 工具执行实现。
 *
 * 记忆存在后端（与账号绑定），因此这里只做「调用接口 + 格式化结果」，
 * 不在本地存任何状态——换设备后记忆仍然在。
 *
 * 依赖注入而非直接 import store：
 * 执行器是纯逻辑，被单元测试直接实例化；若在这里 import useAuthStore，
 * 会把整个 store 链（含 apiClient）拖进测试环境，导致模块解析失败。
 */

import type { ToolResult } from '@zywork/tool-registry'

interface MemoryItem {
  id: number
  scope: string
  category: string
  content: string
  project_path: string | null
  source: string
  weight: number
  enabled: boolean
}

/** 执行记忆工具所需的外部依赖 */
export interface MemoryToolDeps {
  /** 后端地址（如 http://localhost:8000） */
  apiBase: string
  /** 登录令牌 */
  token: string | null
  /** 当前项目根目录（scope=project 时作为默认路径） */
  projectRoot: string | null
}

/** 统一请求（带登录态） */
async function callMemoryApi<T>(
  deps: MemoryToolDeps,
  path: string,
  init?: { method?: string; body?: unknown },
): Promise<{ ok: true; data: T } | { ok: false; error: string }> {
  if (!deps.token) return { ok: false, error: '未登录，无法访问记忆' }

  try {
    const res = await fetch(`${deps.apiBase.replace(/\/+$/, '')}/api/client/memory${path}`, {
      method: init?.method ?? 'GET',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${deps.token}`,
      },
      ...(init?.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    })

    const json = (await res.json().catch(() => null)) as
      | { code?: number; message?: string; data?: T }
      | null

    if (!res.ok || !json) {
      return { ok: false, error: json?.message ?? `请求失败（${res.status}）` }
    }
    return { ok: true, data: json.data as T }
  } catch (err) {
    return { ok: false, error: `无法连接后端：${err instanceof Error ? err.message : String(err)}` }
  }
}

/** 单条记忆格式化成一行 */
function formatMemory(m: MemoryItem): string {
  const flags = [m.scope, m.category]
  if (m.source === 'ai') flags.push('AI写入')
  if (!m.enabled) flags.push('已禁用')
  const path = m.project_path ? ` @${m.project_path}` : ''
  return `#${m.id} [${flags.join('/')}] w=${m.weight}${path} ${m.content}`
}

export async function execMemory(
  args: Record<string, unknown>,
  deps: MemoryToolDeps,
): Promise<ToolResult> {
  const action = typeof args.action === 'string' ? args.action : ''
  const projectRoot = deps.projectRoot

  // ---------- read ----------
  if (action === 'read') {
    const params = new URLSearchParams()
    if (typeof args.scope === 'string') params.set('scope', args.scope)
    const projectPath =
      typeof args.project_path === 'string' ? args.project_path : projectRoot
    if (projectPath) params.set('project_path', projectPath)
    const query = params.toString() ? `?${params.toString()}` : ''

    const res = await callMemoryApi<{ items: MemoryItem[]; total: number }>(deps, query)
    if (!res.ok) return { success: false, output: res.error, errorCode: 'MEMORY_FAILED' }

    const items = res.data.items.filter((m) => m.enabled)
    if (items.length === 0) {
      return { success: true, output: '当前没有启用的记忆条目。' }
    }
    return {
      success: true,
      output: `记忆（${items.length} 条，按权重降序）：\n${items.map(formatMemory).join('\n')}`,
    }
  }

  // ---------- list ----------
  if (action === 'list') {
    const res = await callMemoryApi<{ items: MemoryItem[]; total: number }>(deps, '')
    if (!res.ok) return { success: false, output: res.error, errorCode: 'MEMORY_FAILED' }

    const items = res.data.items
    if (items.length === 0) {
      return { success: true, output: '还没有任何记忆条目。' }
    }
    return {
      success: true,
      output: `全部记忆（${items.length} 条）：\n${items.map(formatMemory).join('\n')}`,
    }
  }

  // ---------- write ----------
  if (action === 'write') {
    const content = typeof args.content === 'string' ? args.content.trim() : ''
    if (!content) {
      return { success: false, output: 'write 操作需要 content（要记住的内容）', errorCode: 'MISSING_ARG' }
    }

    const scope = typeof args.scope === 'string' ? args.scope : 'user'
    const category = typeof args.category === 'string' ? args.category : 'preference'
    // project 作用域必须带路径，缺省用当前项目根目录
    const projectPath =
      scope === 'project'
        ? (typeof args.project_path === 'string' ? args.project_path : projectRoot)
        : null

    if (scope === 'project' && !projectPath) {
      return {
        success: false,
        output: 'scope=project 需要项目路径，但当前没有打开项目，也没有传 project_path。',
        errorCode: 'MISSING_ARG',
      }
    }

    const res = await callMemoryApi<MemoryItem>(deps, '', {
      method: 'POST',
      body: {
        scope,
        category,
        content,
        ...(projectPath ? { project_path: projectPath } : {}),
        weight: 50,
      },
    })
    if (!res.ok) return { success: false, output: res.error, errorCode: 'MEMORY_FAILED' }

    return {
      success: true,
      output: `已记住（#${res.data.id}，${scope}/${category}）：${content}\n——下次对话起自动生效。`,
    }
  }

  // ---------- delete ----------
  if (action === 'delete') {
    const id = Number(args.memory_id)
    if (!Number.isInteger(id) || id <= 0) {
      return { success: false, output: 'delete 操作需要 memory_id（正整数）', errorCode: 'MISSING_ARG' }
    }

    const res = await callMemoryApi<{ deleted: boolean }>(deps, `/${id}`, { method: 'DELETE' })
    if (!res.ok) return { success: false, output: res.error, errorCode: 'MEMORY_FAILED' }
    return { success: true, output: `已删除记忆 #${id}` }
  }

  return {
    success: false,
    output: `未知的 action：${action || '(空)'}，可选 read / write / list / delete`,
    errorCode: 'SCHEMA',
  }
}
