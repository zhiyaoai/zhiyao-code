/**
 * 后端 API 客户端（REST 部分）。
 *
 * 只负责非流式接口；流式对话由 HttpModelClient 处理。
 */

import type { ApiResponse } from '@zhiyao/protocol'

/** 默认后端地址（开发环境） */
export const DEFAULT_API_BASE = 'http://localhost:8000'

let apiBase = DEFAULT_API_BASE

export function setApiBase(base: string): void {
  apiBase = base.replace(/\/+$/, '')
}

export function getApiBase(): string {
  return apiBase
}

/** 业务错误：携带后端返回的 message 与 error_code */
export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly errorCode?: string,
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

/**
 * 401 回调：登录态失效时由 auth store 注册，用来清 token 并回到登录页。
 *
 * 放在这里而不是让 apiClient 直接 import store，是为了避免循环依赖
 * （store → apiClient → store），同时让各页面不必逐个判断 401。
 *
 * 没有这个回调时，token 失效后 localStorage 里仍留着旧 token：
 * 页面继续显示「已登录」，但每个请求都 401，用户只能手动退出再登，
 * 从体感上就是「动不动又要重新登录」。
 */
let onUnauthorized: (() => void) | null = null

export function setUnauthorizedHandler(handler: (() => void) | null): void {
  onUnauthorized = handler
}

/** 通用请求封装 */
async function request<T>(
  path: string,
  options: RequestInit & { token?: string | null } = {},
): Promise<T> {
  const { token, headers, ...rest } = options

  const response = await fetch(`${apiBase}${path}`, {
    ...rest,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
  })

  const text = await response.text()
  let json: ApiResponse<T> | null = null
  try {
    json = JSON.parse(text) as ApiResponse<T>
  } catch {
    // 非 JSON 响应
  }

  if (!response.ok) {
    /*
     * 只有「带着 token 仍被判 401」才是登录态失效。
     * 登录接口本身返回 401（密码错误）不应触发退出登录。
     */
    if (response.status === 401 && token) onUnauthorized?.()

    const message = json?.message ?? `请求失败（${response.status}）`
    const errorCode = (json?.data as { error_code?: string } | null)?.error_code
    throw new ApiError(message, response.status, errorCode)
  }

  if (!json) {
    throw new ApiError('响应格式错误', response.status)
  }

  return json.data as T
}

// ==================== 类型 ====================

export interface LoginResult {
  access_token: string
  token_type: string
  expires_in: number
  user: {
    id: number
    username: string
    display_name: string
    role: string
    is_platform_admin: boolean
  }
  tenant: {
    id: number
    name: string
    slug: string
    type: string
  }
}

export interface ModelInfo {
  id: number
  name: string
  provider: string
  protocol: string
  model_name: string
  capabilities: Record<string, unknown>
  context_window: number
  credit_multiplier: number
  /** 单次任务最大工具调用轮数（后台可配，缺省 200） */
  max_iterations?: number
  /** 思考强度参数路径（后台配置，前端只用于判断是否有可选项） */
  thinking_param?: string | null
  /** 思考强度可选值列表 */
  thinking_values?: string[]
  is_default: boolean
}

export interface QuotaInfo {
  balance: number
  unlimited: boolean
}

export interface MeResult {
  user: {
    id: number
    username: string
    display_name: string
    role: string
    is_platform_admin: boolean
  }
  tenant: { id: number; name: string; slug: string; type: string } | null
  quota: { balance: number }
}

// ==================== 接口 ====================

export async function login(payload: {
  username: string
  password: string
  tenant_slug?: string
}): Promise<LoginResult> {
  return request<LoginResult>('/api/client/auth/login', {
    method: 'POST',
    body: JSON.stringify(payload),
  })
}

export async function logout(token: string): Promise<void> {
  await request('/api/client/auth/logout', { method: 'POST', token })
}

// ==================== 设备授权登录 ====================

export interface DeviceCodeStart {
  device_code: string
  user_code: string
  verification_uri: string
  verification_uri_complete: string
  expires_in: number
  interval: number
}

/** 发起设备授权，拿到短码与验证地址 */
export async function startDeviceAuth(clientName: string): Promise<DeviceCodeStart> {
  return request<DeviceCodeStart>('/api/client/auth/device/code', {
    method: 'POST',
    body: JSON.stringify({ client_name: clientName }),
  })
}

/** 轮询授权结果 */
export type DevicePollResult =
  | { status: 'authorization_pending'; interval: number }
  | {
      status: 'authorized'
      access_token: string
      expires_in: number
      user: {
        id: number
        username: string
        display_name: string
        role: string
        is_platform_admin: boolean
      }
      tenant: {
        id: number
        name: string
        slug: string
        type: string
      }
    }

export async function pollDeviceAuth(deviceCode: string): Promise<DevicePollResult> {
  return request<DevicePollResult>('/api/client/auth/device/token', {
    method: 'POST',
    body: JSON.stringify({ device_code: deviceCode }),
  })
}

export async function fetchMe(token: string): Promise<MeResult> {
  return request<MeResult>('/api/client/auth/me', { token })
}

export async function fetchModels(token: string): Promise<ModelInfo[]> {
  const data = await request<{ items: ModelInfo[] }>('/api/client/models', { token })
  return data.items
}

export async function fetchQuota(token: string): Promise<QuotaInfo> {
  return request<QuotaInfo>('/api/client/account/quota', { token })
}

/** 健康检查（用于判断后端是否可达） */
export async function pingServer(base: string): Promise<boolean> {
  try {
    const response = await fetch(`${base.replace(/\/+$/, '')}/`, { method: 'GET' })
    return response.ok
  } catch {
    return false
  }
}

// ==================== 记忆与规则 ====================

export type MemoryScope = 'user' | 'project' | 'rule'
export type MemoryCategory = 'preference' | 'fact' | 'habit' | 'rule' | 'note'

export interface MemoryItem {
  id: number
  scope: MemoryScope
  category: MemoryCategory
  content: string
  project_path: string | null
  source: 'user' | 'ai'
  weight: number
  enabled: boolean
  created_at: string | null
  updated_at: string | null
}

export async function fetchMemories(token: string): Promise<MemoryItem[]> {
  const data = await request<{ items: MemoryItem[]; total: number }>('/api/client/memory', {
    token,
  })
  return data.items
}

export async function createMemory(
  token: string,
  payload: {
    scope: MemoryScope
    category: MemoryCategory
    content: string
    project_path?: string
    weight?: number
  },
): Promise<MemoryItem> {
  return request<MemoryItem>('/api/client/memory', {
    method: 'POST',
    token,
    body: JSON.stringify(payload),
  })
}

export async function updateMemory(
  token: string,
  id: number,
  payload: Partial<{
    scope: MemoryScope
    category: MemoryCategory
    content: string
    project_path: string | null
    weight: number
    enabled: boolean
  }>,
): Promise<MemoryItem> {
  return request<MemoryItem>(`/api/client/memory/${id}`, {
    method: 'PATCH',
    token,
    body: JSON.stringify(payload),
  })
}

export async function deleteMemory(token: string, id: number): Promise<void> {
  await request(`/api/client/memory/${id}`, { method: 'DELETE', token })
}

// ==================== 联网搜索 ====================

/** 单条搜索结果 */
export interface WebSearchItem {
  title: string
  url: string
  snippet: string
}

/** 搜索结果集 */
export interface WebSearchResult {
  query: string
  results: WebSearchItem[]
  result_count: number
  /** 后端在搜索失败时返回的错误说明（不是 HTTP 错误） */
  error?: string
}

/**
 * 联网搜索。
 *
 * 搜索出口（Key / IP 池 / 风控）是服务端资产，客户端不直连搜索引擎，
 * 统一走后端 `POST /api/client/tools/web_search`。
 */
export async function webSearch(
  token: string,
  query: string,
  maxResults = 8,
): Promise<WebSearchResult> {
  return request<WebSearchResult>('/api/client/tools/web_search', {
    method: 'POST',
    token,
    body: JSON.stringify({ query, max_results: maxResults }),
  })
}

// ==================== 会话历史 ====================

/** 会话摘要（列表项） */
export interface ConversationSummary {
  id: number
  title: string
  /** 对话轮次（一轮 = 一次提问 + 一次回复） */
  message_count: number
  updated_at: string | null
}

/**
 * 会话列表（最近 100 条，按更新时间倒序）。
 *
 * 服务端只返回会话元信息，不含消息内容——消息内容由桌面端本地保存。
 */
export async function fetchConversations(token: string): Promise<ConversationSummary[]> {
  const data = await request<{ items: ConversationSummary[] }>('/api/client/chat/conversations', {
    token,
  })
  return data.items
}

// ==================== 任务同步与审批 ====================

/** 变更片段（只传片段，不传完整文件） */
export interface TaskDiffHunk {
  path: string
  old_start: number
  old_lines: number
  new_start: number
  new_lines: number
  type: 'add' | 'delete' | 'modify'
  old_content: string
  new_content: string
}

/** 任务同步负载 */
export interface TaskSyncPayload {
  task_id: string
  title: string
  status: 'running' | 'completed' | 'failed' | 'pending_approval'
  conversation_id?: number | null
  duration_ms: number
  model_config_id?: number | null
  diff: TaskDiffHunk[]
  test_result?: { passed: number; failed: number; summary: string } | null
  risk_assessment?: string
}

/** 同步任务到服务端（供移动端审阅） */
export async function syncTask(token: string, payload: TaskSyncPayload): Promise<{ task_id: string; status: string }> {
  return request('/api/client/tasks/sync', {
    method: 'POST',
    token,
    body: JSON.stringify(payload),
  })
}

/** 未应用的审批决策 */
export interface PendingDecision {
  id: number
  task_id: string
  decision: 'approve' | 'reject' | 'request_changes'
  comment: string | null
  decided_by: number
  created_at: string | null
}

/** 拉取未应用的审批决策 */
export async function fetchPendingDecisions(token: string): Promise<PendingDecision[]> {
  const data = await request<{ items: PendingDecision[] }>('/api/client/tasks/decisions/pending', {
    token,
  })
  return data.items
}

/** 标记决策已应用 */
export async function applyDecision(token: string, decisionId: number): Promise<void> {
  await request(`/api/client/tasks/decisions/${decisionId}/apply`, { method: 'POST', token })
}
