/**
 * 统一响应格式与错误码。
 *
 * 与 docs/05-API规范.md §1.2 保持一致。
 */

/** 业务状态码（HTTP 语义层） */
export const ApiCode = {
  OK: 200,
  BAD_REQUEST: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  QUOTA_EXCEEDED: 402,
  RATE_LIMITED: 429,
  INTERNAL: 500,
} as const

export type ApiCodeValue = (typeof ApiCode)[keyof typeof ApiCode]

/** 业务错误码（data.error_code），供客户端做差异化处理 */
export const BizErrorCode = {
  QUOTA_EXCEEDED: 'QUOTA_EXCEEDED',
  MODEL_UNAVAILABLE: 'MODEL_UNAVAILABLE',
  KEY_EXHAUSTED: 'KEY_EXHAUSTED',
  TENANT_SUSPENDED: 'TENANT_SUSPENDED',
  TOOL_NOT_FOUND: 'TOOL_NOT_FOUND',
  TOOL_ARGUMENT_INVALID: 'TOOL_ARGUMENT_INVALID',
  TOOL_EXECUTION_FAILED: 'TOOL_EXECUTION_FAILED',
  TOOL_TIMEOUT: 'TOOL_TIMEOUT',
  CANVAS_NOT_READY: 'E_CANVAS_NOT_READY',
} as const

export type BizErrorCodeValue = (typeof BizErrorCode)[keyof typeof BizErrorCode]

/** 统一响应包装 */
export interface ApiResponse<T = unknown> {
  code: number
  message: string
  data: T
}

/** 业务错误负载 */
export interface ApiErrorData {
  error_code?: BizErrorCodeValue
  retry_after?: number
  [key: string]: unknown
}

/** 分页响应 */
export interface PaginatedData<T> {
  items: T[]
  total: number
  page: number
  page_size: number
}

/** 分页请求参数 */
export interface PageQuery {
  page?: number
  page_size?: number
}
