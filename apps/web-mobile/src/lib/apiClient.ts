/**
 * 后端 API 客户端（移动审批台）。
 */

import type { ApiResponse } from '@zywork/protocol'

/**
 * 默认后端地址。
 *
 * - 开发环境：http://localhost:8000
 * - 部署环境：构建时注入 VITE_API_BASE（同源反代时传空字符串）
 */
export const DEFAULT_API_BASE = import.meta.env.VITE_API_BASE ?? 'http://localhost:8000'

let apiBase = DEFAULT_API_BASE

export function setApiBase(base: string): void {
  apiBase = base.replace(/\/+$/, '')
}

export function getApiBase(): string {
  return apiBase
}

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
 */
let onUnauthorized: (() => void) | null = null

export function setUnauthorizedHandler(handler: (() => void) | null): void {
  onUnauthorized = handler
}

async function request<T>(
  path: string,
  options: RequestInit & { token?: string | null } = {},
): Promise<T> {
  const { token, headers, ...rest } = options

  let response: Response
  try {
    response = await fetch(`${apiBase}${path}`, {
      ...rest,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
    })
  } catch {
    throw new ApiError('无法连接服务，请检查网络', 0)
  }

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
     * 登录接口本身返回 401（密码错）不应触发退出登录。
     */
    if (response.status === 401 && token) onUnauthorized?.()

    const message = json?.message ?? `请求失败（${response.status}）`
    const errorCode = (json?.data as { error_code?: string } | null)?.error_code
    throw new ApiError(message, response.status, errorCode)
  }

  if (!json) throw new ApiError('响应格式错误', response.status)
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

export interface DiffHunk {
  path: string
  old_start: number
  old_lines: number
  new_start: number
  new_lines: number
  type: string
  old_content: string
  new_content: string
}

export interface TestResult {
  passed: number
  failed: number
  summary: string
}

export interface TaskDecisionInfo {
  decision: string
  comment: string | null
  decided_by: number
  created_at: string | null
}

export interface TaskSummary {
  id: number
  task_id: string
  title: string
  status: string
  user_id: number
  conversation_id: number | null
  duration_ms: number
  model_config_id: number | null
  test_result: TestResult | null
  risk_assessment: string | null
  diff_count: number
  synced_at: string | null
  created_at: string | null
  decision: TaskDecisionInfo | null
}

export interface TaskDetail extends TaskSummary {
  diff: DiffHunk[]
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

export async function fetchTasks(
  token: string,
  status?: string,
): Promise<{ items: TaskSummary[]; total: number }> {
  const query = status ? `?status=${encodeURIComponent(status)}` : ''
  return request<{ items: TaskSummary[]; total: number }>(`/api/client/tasks${query}`, { token })
}

export async function fetchTask(token: string, taskId: string): Promise<TaskDetail> {
  return request<TaskDetail>(`/api/client/tasks/${encodeURIComponent(taskId)}`, { token })
}

export async function decideTask(
  token: string,
  taskId: string,
  decision: 'approve' | 'reject' | 'request_changes',
  comment = '',
): Promise<{ task_id: string; status: string; decision: string }> {
  return request(`/api/client/tasks/${encodeURIComponent(taskId)}/decision`, {
    method: 'POST',
    token,
    body: JSON.stringify({ decision, comment }),
  })
}

/** 工作区概览（余额、订阅、近 30 天用量）。 */
export interface AccountOverview {
  balance: number
  user: { username: string; display_name: string; email: string | null }
  subscription: { plan_name: string | null; period_end: string; cancel_at_period_end: boolean } | null
  usage_30d: { calls: number; tokens: number; cost: number }
}

export async function fetchAccountOverview(token: string): Promise<AccountOverview> {
  return request<AccountOverview>('/api/client/account/overview', { token })
}
