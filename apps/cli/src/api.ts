/**
 * CLI 后端客户端。
 *
 * 只用 Node 内置 fetch，不引第三方 HTTP 库（降低安装体积，利于 Termux 使用）。
 */

import type { ApiResponse } from '@zywork/protocol'

/** 业务错误 */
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

export interface LoginResult {
  access_token: string
  user: { id: number; username: string; display_name: string; role: string }
  tenant: { id: number; name: string; slug: string; type: string }
}

export interface ModelInfo {
  id: number
  name: string
  provider: string
  protocol: string
  model_name: string
  is_default: boolean
}

export interface QuotaInfo {
  balance: number
  unlimited: boolean
}

export interface TaskSyncPayload {
  task_id: string
  title: string
  status: 'running' | 'completed' | 'failed' | 'pending_approval'
  duration_ms: number
  model_config_id?: number | null
  diff: Array<{
    path: string
    old_start: number
    old_lines: number
    new_start: number
    new_lines: number
    type: 'add' | 'delete' | 'modify'
    old_content: string
    new_content: string
  }>
  test_result?: { passed: number; failed: number; summary: string } | null
  risk_assessment?: string
}

/** 统一请求封装 */
export async function request<T>(
  baseUrl: string,
  path: string,
  options: { method?: string; body?: unknown; token?: string | null } = {},
): Promise<T> {
  const url = `${baseUrl.replace(/\/+$/, '')}${path}`

  let response: Response
  try {
    response = await fetch(url, {
      method: options.method ?? 'GET',
      headers: {
        'Content-Type': 'application/json',
        ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
      },
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    })
  } catch {
    throw new ApiError(`无法连接服务（${baseUrl}），请检查网络或服务是否启动`, 0)
  }

  const text = await response.text()
  let json: ApiResponse<T> | null = null
  try {
    json = JSON.parse(text) as ApiResponse<T>
  } catch {
    // 非 JSON
  }

  if (!response.ok) {
    const message = json?.message ?? `请求失败（${response.status}）`
    const errorCode = (json?.data as { error_code?: string } | null | undefined)?.error_code
    throw new ApiError(message, response.status, errorCode)
  }
  if (!json) throw new ApiError('响应格式错误', response.status)
  return json.data as T
}

/** 登录 */
export async function login(
  baseUrl: string,
  username: string,
  password: string,
  tenantSlug?: string,
): Promise<LoginResult> {
  return request<LoginResult>(baseUrl, '/api/client/auth/login', {
    method: 'POST',
    body: { username, password, ...(tenantSlug ? { tenant_slug: tenantSlug } : {}) },
  })
}

/** 登出 */
export async function logout(baseUrl: string, token: string): Promise<void> {
  await request(baseUrl, '/api/client/auth/logout', { method: 'POST', token })
}

/** 模型列表 */
export async function listModels(baseUrl: string, token: string): Promise<ModelInfo[]> {
  const data = await request<{ items: ModelInfo[] }>(baseUrl, '/api/client/models', { token })
  return data.items
}

/** 额度查询 */
export async function fetchQuota(baseUrl: string, token: string): Promise<QuotaInfo> {
  return request<QuotaInfo>(baseUrl, '/api/client/account/quota', { token })
}

/** 同步任务（供移动端审阅） */
export async function syncTask(
  baseUrl: string,
  token: string,
  payload: TaskSyncPayload,
): Promise<{ task_id: string; status: string }> {
  return request(baseUrl, '/api/client/tasks/sync', { method: 'POST', token, body: payload })
}
