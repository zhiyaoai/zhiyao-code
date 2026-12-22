/**
 * 移动审批台 API 客户端测试。
 *
 * 重点：
 * 1. 任务列表 / 详情解析
 * 2. 审批决策请求体
 * 3. 错误透传
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  ApiError,
  decideTask,
  fetchAccountOverview,
  fetchTask,
  fetchTasks,
  login,
  setApiBase,
  setUnauthorizedHandler,
} from '../apiClient'

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: () => Promise.resolve(JSON.stringify(body)),
  } as unknown as Response
}

const originalFetch = globalThis.fetch

beforeEach(() => {
  setApiBase('http://test.local')
})

afterEach(() => {
  globalThis.fetch = originalFetch
  vi.restoreAllMocks()
})

const TASK_SUMMARY = {
  id: 1,
  task_id: 'mobile-demo-001',
  title: '重构用户鉴权中间件并补充测试',
  status: 'pending_approval',
  user_id: 3,
  conversation_id: null,
  duration_ms: 184_000,
  model_config_id: 1,
  test_result: { passed: 18, failed: 0, summary: '全部 18 个测试通过' },
  risk_assessment: '低风险：仅改动鉴权函数',
  diff_count: 2,
  synced_at: '2026-12-01T08:25:00',
  created_at: '2026-12-01T08:25:00',
  decision: null,
}

describe('登录', () => {
  it('成功返回 token', async () => {
    globalThis.fetch = vi.fn(() =>
      Promise.resolve(
        jsonResponse({
          code: 200,
          message: 'success',
          data: {
            access_token: 'tok-m',
            token_type: 'bearer',
            expires_in: 86400,
            user: { id: 1, username: 'u00009999', display_name: '用户9999', role: 'owner', is_platform_admin: false },
            tenant: { id: 5, name: '用户9999', slug: 'u13600009999', type: 'personal' },
          },
        }),
      ),
    ) as unknown as typeof fetch

    const result = await login({ username: 'u00009999', password: 'Demo12345678' })
    expect(result.access_token).toBe('tok-m')
  })
})

describe('任务列表', () => {
  it('按状态过滤时拼接 query', async () => {
    let capturedUrl = ''

    globalThis.fetch = vi.fn((url: string) => {
      capturedUrl = String(url)
      return Promise.resolve(
        jsonResponse({ code: 200, message: 'success', data: { items: [TASK_SUMMARY], total: 1 } }),
      )
    }) as unknown as typeof fetch

    const result = await fetchTasks('tok', 'pending_approval')
    expect(capturedUrl).toContain('status=pending_approval')
    expect(result.items).toHaveLength(1)
    expect(result.items[0]?.status).toBe('pending_approval')
  })

  it('不传状态时不拼接 query', async () => {
    let capturedUrl = ''

    globalThis.fetch = vi.fn((url: string) => {
      capturedUrl = String(url)
      return Promise.resolve(jsonResponse({ code: 200, message: 'success', data: { items: [], total: 0 } }))
    }) as unknown as typeof fetch

    await fetchTasks('tok')
    expect(capturedUrl).not.toContain('status=')
  })
})

describe('任务详情', () => {
  it('返回 diff 片段', async () => {
    globalThis.fetch = vi.fn(() =>
      Promise.resolve(
        jsonResponse({
          code: 200,
          message: 'success',
          data: {
            ...TASK_SUMMARY,
            diff: [
              {
                path: 'src/auth/middleware.ts',
                old_start: 10,
                old_lines: 3,
                new_start: 10,
                new_lines: 5,
                type: 'modify',
                old_content: 'export function auth(req) {}',
                new_content: 'export function auth(req) { return true }',
              },
            ],
          },
        }),
      ),
    ) as unknown as typeof fetch

    const detail = await fetchTask('tok', 'mobile-demo-001')
    expect(detail.diff).toHaveLength(1)
    expect(detail.diff[0]?.path).toBe('src/auth/middleware.ts')
  })

  it('任务不存在时抛出 404 ApiError', async () => {
    globalThis.fetch = vi.fn(() =>
      Promise.resolve(jsonResponse({ code: 404, message: '任务不存在', data: null }, 404)),
    ) as unknown as typeof fetch

    try {
      await fetchTask('tok', 'not-exist')
      throw new Error('应当抛错')
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError)
      expect((err as ApiError).status).toBe(404)
    }
  })
})

describe('审批决策', () => {
  it('批准请求体包含 decision 与 comment', async () => {
    let capturedBody = ''

    globalThis.fetch = vi.fn((_url: string, init?: RequestInit) => {
      capturedBody = String(init?.body ?? '')
      return Promise.resolve(
        jsonResponse({
          code: 200,
          message: 'success',
          data: { task_id: 'mobile-demo-001', status: 'approved', decision: 'approve' },
        }),
      )
    }) as unknown as typeof fetch

    const result = await decideTask('tok', 'mobile-demo-001', 'approve', '改动合理')
    expect(capturedBody).toContain('"decision":"approve"')
    expect(capturedBody).toContain('改动合理')
    expect(result.status).toBe('approved')
  })

  it('要求修改时任务保持待审批', async () => {
    globalThis.fetch = vi.fn(() =>
      Promise.resolve(
        jsonResponse({
          code: 200,
          message: 'success',
          data: { task_id: 't1', status: 'pending_approval', decision: 'request_changes' },
        }),
      ),
    ) as unknown as typeof fetch

    const result = await decideTask('tok', 't1', 'request_changes', '请补充测试')
    expect(result.status).toBe('pending_approval')
  })
})

describe('用量概览', () => {
  it('返回余额与近 30 天用量', async () => {
    globalThis.fetch = vi.fn(() =>
      Promise.resolve(
        jsonResponse({
          code: 200,
          message: 'success',
          data: {
            balance: 500_000,
            user: { username: 'u00009999', display_name: '用户9999', email: null },
            subscription: null,
            usage_30d: { calls: 0, tokens: 0, cost: 0 },
          },
        }),
      ),
    ) as unknown as typeof fetch

    const overview = await fetchAccountOverview('tok')
    expect(overview.balance).toBe(500_000)
  })
})

describe('401 统一处理', () => {
  afterEach(() => {
    setUnauthorizedHandler(null)
  })

  it('带 token 的请求被判 401 时触发回调', async () => {
    const handler = vi.fn()
    setUnauthorizedHandler(handler)
    globalThis.fetch = vi.fn(() =>
      Promise.resolve(jsonResponse({ code: 401, message: 'token 已过期', data: null }, 401)),
    ) as unknown as typeof fetch

    await expect(fetchTasks('stale-token')).rejects.toBeInstanceOf(ApiError)
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it('登录接口的 401（密码错误）不触发回调', async () => {
    const handler = vi.fn()
    setUnauthorizedHandler(handler)
    globalThis.fetch = vi.fn(() =>
      Promise.resolve(jsonResponse({ code: 401, message: '密码错误', data: null }, 401)),
    ) as unknown as typeof fetch

    await expect(login({ username: 'u', password: 'bad' })).rejects.toBeInstanceOf(ApiError)
    // 没有携带 token 的 401 只是业务失败，不该把用户踢出登录页
    expect(handler).not.toHaveBeenCalled()
  })

  it('未注册回调时 401 只抛错，不影响其他逻辑', async () => {
    setUnauthorizedHandler(null)
    globalThis.fetch = vi.fn(() =>
      Promise.resolve(jsonResponse({ code: 401, message: 'token 已过期', data: null }, 401)),
    ) as unknown as typeof fetch

    await expect(fetchTasks('stale-token')).rejects.toBeInstanceOf(ApiError)
  })
})
