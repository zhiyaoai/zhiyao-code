/**
 * API 客户端测试。
 *
 * 重点验证安全契约：Key 明文只在新增请求中出现，
 * 查询接口的返回类型不包含任何密文/明文字段。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  ApiError,
  addKey,
  fetchKeys,
  fetchModels,
  login,
  setApiBase,
  setUnauthorizedHandler,
  type AdminKey,
} from '../apiClient'

/** 构造 fetch 响应 */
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

describe('登录', () => {
  it('成功时返回 token 与用户信息', async () => {
    globalThis.fetch = vi.fn(() =>
      Promise.resolve(
        jsonResponse({
          code: 200,
          message: 'success',
          data: {
            access_token: 'tok-123',
            token_type: 'bearer',
            expires_in: 3600,
            user: {
              id: 1,
              username: 'admin',
              display_name: '管理员',
              role: 'owner',
              is_platform_admin: true,
            },
            tenant: {
              id: 1,
              name: '默认团队',
              slug: 'default',
              type: 'team',
            },
          },
        }),
      ),
    ) as unknown as typeof fetch

    const result = await login({ username: 'admin', password: 'pw' })
    expect(result.access_token).toBe('tok-123')
    expect(result.user.role).toBe('owner')
    expect(result.tenant.slug).toBe('default')
  })

  it('失败时抛出带 message 与 error_code 的 ApiError', async () => {
    globalThis.fetch = vi.fn(() =>
      Promise.resolve(
        jsonResponse(
          { code: 401, message: '用户名或密码错误', data: { error_code: 'BAD_CREDENTIALS' } },
          401,
        ),
      ),
    ) as unknown as typeof fetch

    await expect(login({ username: 'x', password: 'y' })).rejects.toBeInstanceOf(ApiError)

    try {
      await login({ username: 'x', password: 'y' })
    } catch (err) {
      const apiErr = err as ApiError
      expect(apiErr.message).toBe('用户名或密码错误')
      expect(apiErr.errorCode).toBe('BAD_CREDENTIALS')
      expect(apiErr.status).toBe(401)
    }
  })

  it('网络不可达时给出明确提示而非原始异常', async () => {
    globalThis.fetch = vi.fn(() => Promise.reject(new TypeError('Failed to fetch'))) as unknown as typeof fetch

    await expect(login({ username: 'x', password: 'y' })).rejects.toThrow('无法连接后端')
  })
})

describe('模型与 Key', () => {
  it('模型列表解析正确', async () => {
    globalThis.fetch = vi.fn(() =>
      Promise.resolve(
        jsonResponse({
          code: 200,
          message: 'success',
          data: {
            items: [
              {
                id: 1,
                name: 'DeepSeek Chat',
                provider: 'deepseek',
                protocol: 'openai',
                model_name: 'deepseek-chat',
                base_url: 'https://api.deepseek.com/v1',
                capabilities: { fc: true },
                max_tokens: 8192,
                temperature: 0.7,
                context_window: 64000,
                credit_multiplier: 1,
                is_default: true,
                status: 'active',
              },
            ],
            total: 1,
          },
        }),
      ),
    ) as unknown as typeof fetch

    const models = await fetchModels('tok')
    expect(models).toHaveLength(1)
    expect(models[0]?.name).toBe('DeepSeek Chat')
  })

  it('添加 Key 时明文只出现在请求体，返回结果不含明文', async () => {
    const plaintext = 'sk-very-secret-key-1234'
    let capturedBody = ''

    globalThis.fetch = vi.fn((_url: string, init?: RequestInit) => {
      capturedBody = String(init?.body ?? '')
      return Promise.resolve(
        jsonResponse({
          code: 200,
          message: 'success',
          data: {
            id: 7,
            model_config_id: 1,
            key_hint: '1234',
            weight: 100,
            status: 'active',
            fail_count: 0,
            last_used_at: null,
          },
        }),
      )
    }) as unknown as typeof fetch

    const created = await addKey('tok', 1, { api_key: plaintext })

    // 明文必须发出（服务端需要它来加密）
    expect(capturedBody).toContain(plaintext)
    // 返回结构只含 hint，不含任何密钥字段
    expect(created.key_hint).toBe('1234')
    const serialized = JSON.stringify(created)
    expect(serialized).not.toContain(plaintext)
    expect(serialized).not.toContain('key_cipher')
    expect(serialized).not.toContain('api_key')
  })

  it('Key 列表类型不含明文与密文字段', async () => {
    globalThis.fetch = vi.fn(() =>
      Promise.resolve(
        jsonResponse({
          code: 200,
          message: 'success',
          data: {
            items: [
              {
                id: 1,
                model_config_id: 1,
                key_hint: 'abcd',
                weight: 100,
                status: 'active',
                fail_count: 0,
                last_used_at: null,
              },
            ],
            total: 1,
          },
        }),
      ),
    ) as unknown as typeof fetch

    const keys = await fetchKeys('tok', 1)
    expect(keys).toHaveLength(1)

    // 类型层面：AdminKey 不允许出现密钥字段
    const key: AdminKey = keys[0]!
    expect(Object.keys(key).sort()).toEqual([
      'fail_count',
      'id',
      'key_hint',
      'last_used_at',
      'model_config_id',
      'status',
      'weight',
    ])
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

    await expect(fetchModels('stale-token')).rejects.toBeInstanceOf(ApiError)
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it('登录接口的 401（密码错误）不触发回调', async () => {
    const handler = vi.fn()
    setUnauthorizedHandler(handler)
    globalThis.fetch = vi.fn(() =>
      Promise.resolve(jsonResponse({ code: 401, message: '密码错误', data: null }, 401)),
    ) as unknown as typeof fetch

    await expect(login({ username: 'x', password: 'y' })).rejects.toBeInstanceOf(ApiError)
    expect(handler).not.toHaveBeenCalled()
  })

  it('未注册回调时 401 只抛错，不影响其他逻辑', async () => {
    setUnauthorizedHandler(null)
    globalThis.fetch = vi.fn(() =>
      Promise.resolve(jsonResponse({ code: 401, message: 'token 已过期', data: null }, 401)),
    ) as unknown as typeof fetch

    await expect(fetchModels('stale-token')).rejects.toBeInstanceOf(ApiError)
  })
})
