/**
 * 后端 API 客户端（管理端）。
 *
 * 与桌面端共用同一套后端，但只调用 /api/admin 与登录接口。
 * 安全说明：Key 明文只在新增时上传一次，任何查询都拿不到明文。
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

  /*
   * FormData 不能手动设 Content-Type：浏览器要自己补 boundary，
   * 写死 application/json 会让后端解析不出文件。这里只在非 FormData
   * 时默认加 JSON 头，其余交给调用方或浏览器。
   */
  const isFormData = typeof FormData !== 'undefined' && rest.body instanceof FormData

  let response: Response
  try {
    response = await fetch(`${apiBase}${path}`, {
      ...rest,
      headers: {
        ...(isFormData ? {} : { 'Content-Type': 'application/json' }),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
    })
  } catch {
    throw new ApiError('无法连接后端，请检查服务地址与网络', 0)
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
     * 登录 / 注册接口本身返回 401 不应触发退出登录。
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

export interface AdminModel {
  id: number
  name: string
  provider: string
  protocol: string
  model_name: string
  base_url: string
  capabilities: Record<string, unknown>
  max_tokens: number
  temperature: number
  context_window: number
  credit_multiplier: number
  /** 单次任务最大工具调用轮数（缺省 200） */
  max_iterations?: number
  /** 思考强度参数路径（点号分隔，如 reasoning_effort） */
  thinking_param?: string | null
  /** 思考强度可选值列表 */
  thinking_values?: string[]
  is_default: boolean
  status: string
  /** 是否属于当前工作区（false = 平台池模型，只读，但可挂自己的 Key） */
  owned?: boolean
}

export interface AdminKey {
  id: number
  model_config_id: number
  key_hint: string
  weight: number
  status: string
  fail_count: number
  last_used_at: string | null
}

export interface KeyHealth extends AdminKey {
  available: boolean
  total_calls: number
  success_calls: number
  success_rate: number | null
  cooldown_remaining: number
}

export interface ModelCreatePayload {
  name: string
  provider: string
  protocol: string
  model_name: string
  base_url: string
  max_tokens?: number
  temperature?: number
  context_window?: number
  credit_multiplier?: number
  max_iterations?: number
  thinking_param?: string | null
  thinking_values?: string[]
  is_default?: boolean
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

// ==================== 设备授权（浏览器登录） ====================

export interface DeviceLookup {
  user_code: string
  client_name: string
  status: 'pending' | 'approved' | 'denied' | 'consumed'
  expires_at: string
}

/** 按短码查询待授权客户端（确认页展示用） */
export async function lookupDeviceCode(userCode: string): Promise<DeviceLookup> {
  return request<DeviceLookup>(
    `/api/client/auth/device/lookup?user_code=${encodeURIComponent(userCode)}`,
  )
}

/** 确认或拒绝授权（需登录态） */
export async function authorizeDeviceCode(
  token: string,
  userCode: string,
  approve: boolean,
): Promise<{ status: 'approved' | 'denied' }> {
  return request(`/api/client/auth/device/authorize`, {
    method: 'POST',
    token,
    body: JSON.stringify({ user_code: userCode, approve }),
  })
}

// ==================== C 端注册（Console 公开区） ====================

export async function sendSmsCode(
  phone: string,
  scene: 'register' | 'reset' = 'register',
): Promise<{ sent: boolean; expires_in: number; debug_code?: string }> {
  return request('/api/client/auth/sms-code', {
    method: 'POST',
    body: JSON.stringify({ phone, scene }),
  })
}

export async function registerBySms(payload: {
  phone: string
  code: string
  password: string
  display_name?: string
}): Promise<LoginResult> {
  return request<LoginResult>('/api/client/auth/register-sms', {
    method: 'POST',
    body: JSON.stringify(payload),
  })
}

// ==================== 个人中心（余额、用量、订单） ====================

export interface AccountOverview {
  balance: number
  user: { username: string; display_name: string; email: string | null }
  subscription: { plan_id: number; plan_name: string | null; period_end: string; cancel_at_period_end: boolean } | null
  usage_30d: { calls: number; tokens: number; cost: number }
}

/**
 * 套餐权益清单的一行（对应后端 `PlanHighlight`）。
 *
 * `emphasis` 为 true 时前端用强调色渲染——参考 TRAE 订阅卡里
 * 「2,000 积分/月」是绿色的，其余权益是普通文字色。
 */
export interface PlanHighlight {
  text: string
  emphasis: boolean
}

/**
 * 套餐权益（对应后端 `PlanFeatures`）。
 *
 * 后端会做规范化，前端拿到的字段一定齐全：
 * 旧套餐没有 `highlights` 时是空数组，页面降级为只显示 `desc`。
 */
export interface PlanFeatures {
  desc: string
  support: string
  highlights: PlanHighlight[]
  /** 卡片右上角角标，如「限时优惠」；空串表示不展示 */
  badge: string
  /** 划线原价（分）；0 表示不展示划线价 */
  original_price_cents: number
}

export interface ClientPlan {
  id: number
  code: string
  name: string
  price_cents: number
  currency: string
  period: string
  quota_credits: number
  features: PlanFeatures
}

/** 订阅状态（`/api/client/account/overview` 的 subscription 字段） */
export interface ClientSubscription {
  plan_id: number
  plan_name: string
  period_end: string
  cancel_at_period_end: boolean
}

export interface ClientOrder {
  id: number
  order_no: string
  plan_id: number
  amount_cents: number
  currency: string
  status: string
  pay_channel: string | null
  paid_at: string | null
  created_at: string | null
}

export interface ClientModel {
  id: number
  name: string
  provider: string
  protocol: string
  model_name: string
  capabilities: Record<string, unknown>
  context_window: number
  credit_multiplier: number
  is_default: boolean
  billing: 'platform' | 'byok'
  owned: boolean
}

export async function fetchAccountOverview(token: string): Promise<AccountOverview> {
  return request<AccountOverview>('/api/client/account/overview', { token })
}

export async function fetchPlans(): Promise<ClientPlan[]> {
  const data = await request<{ items: ClientPlan[] }>('/api/client/plans')
  return data.items
}

export async function fetchMyOrders(token: string): Promise<ClientOrder[]> {
  const data = await request<{ items: ClientOrder[] }>('/api/client/orders', { token })
  return data.items
}

export async function createOrder(
  token: string,
  planId: number,
): Promise<{ order: ClientOrder; pay: { provider: string; order_no: string; amount_cents: number } }> {
  return request('/api/client/orders', {
    method: 'POST',
    token,
    body: JSON.stringify({ plan_id: planId }),
  })
}

export async function sandboxPay(token: string, orderNo: string): Promise<{ order: ClientOrder }> {
  return request(`/api/client/orders/${orderNo}/sandbox-pay`, { method: 'POST', token })
}

export async function fetchMyModels(token: string): Promise<ClientModel[]> {
  const data = await request<{ items: ClientModel[] }>('/api/client/models', { token })
  return data.items
}

export async function fetchModels(token: string): Promise<AdminModel[]> {
  const data = await request<{ items: AdminModel[]; total: number }>('/api/admin/models', { token })
  return data.items
}

export async function createModel(
  token: string,
  payload: ModelCreatePayload,
): Promise<AdminModel> {
  return request<AdminModel>('/api/admin/models', {
    method: 'POST',
    token,
    body: JSON.stringify(payload),
  })
}

export async function updateModel(
  token: string,
  modelId: number,
  payload: Partial<ModelCreatePayload> & { status?: string },
): Promise<AdminModel> {
  return request<AdminModel>(`/api/admin/models/${modelId}`, {
    method: 'PATCH',
    token,
    body: JSON.stringify(payload),
  })
}

export async function deleteModel(token: string, modelId: number): Promise<void> {
  await request(`/api/admin/models/${modelId}`, { method: 'DELETE', token })
}

export async function fetchKeys(token: string, modelId: number): Promise<AdminKey[]> {
  const data = await request<{ items: AdminKey[]; total: number }>(
    `/api/admin/models/${modelId}/keys`,
    { token },
  )
  return data.items
}

export async function addKey(
  token: string,
  modelId: number,
  payload: { api_key: string; weight?: number },
): Promise<AdminKey> {
  return request<AdminKey>(`/api/admin/models/${modelId}/keys`, {
    method: 'POST',
    token,
    body: JSON.stringify(payload),
  })
}

export async function deleteKey(token: string, keyId: number): Promise<void> {
  await request(`/api/admin/keys/${keyId}`, { method: 'DELETE', token })
}

export async function resetKeyCooldown(token: string, keyId: number): Promise<AdminKey> {
  return request<AdminKey>(`/api/admin/keys/${keyId}/reset-cooldown`, {
    method: 'POST',
    token,
  })
}

export async function fetchKeyHealth(token: string): Promise<KeyHealth[]> {
  const data = await request<{ items: KeyHealth[]; total: number }>('/api/admin/keys/health', {
    token,
  })
  return data.items
}

// ==================== 用量看板 ====================

export interface UsageTotal {
  calls: number
  tokens_input: number
  tokens_output: number
  tokens_total: number
  cost: number
}

export interface UsageTrendPoint {
  date: string
  calls: number
  tokens: number
  cost: number
}

export interface UsageSummary {
  total: UsageTotal
  trend: UsageTrendPoint[]
}

export interface UsageByMember {
  user_id: number | null
  username: string | null
  display_name: string | null
  calls: number
  tokens: number
  cost: number
}

export interface UsageByModel {
  model_config_id: number | null
  model_name: string | null
  calls: number
  tokens: number
  cost: number
}

export async function fetchUsageSummary(token: string, days = 30): Promise<UsageSummary> {
  return request<UsageSummary>(`/api/admin/usage/summary?days=${days}`, { token })
}

export async function fetchUsageByMember(token: string, days = 30): Promise<UsageByMember[]> {
  const data = await request<{ items: UsageByMember[] }>(
    `/api/admin/usage/by-member?days=${days}`,
    { token },
  )
  return data.items
}

export async function fetchUsageByModel(token: string, days = 30): Promise<UsageByModel[]> {
  const data = await request<{ items: UsageByModel[] }>(
    `/api/admin/usage/by-model?days=${days}`,
    { token },
  )
  return data.items
}

// ==================== 审计日志 ====================

export interface AuditLogItem {
  id: number
  action: string
  action_label: string
  user_id: number | null
  target_type: string | null
  target_id: string | null
  result: string
  ip: string | null
  created_at: string
}

export async function fetchAuditLogs(token: string, limit = 100): Promise<AuditLogItem[]> {
  const data = await request<{ items: AuditLogItem[]; total: number }>(
    `/api/admin/audit-logs?limit=${limit}`,
    { token },
  )
  return data.items
}

// ==================== 系统设置 ====================

export interface PaymentConfigItem {
  provider: string
  enabled: boolean
  app_id: string | null
  merchant_id: string | null
  notify_url: string | null
  extra: Record<string, unknown>
  secret_configured: boolean
}

export interface SmsConfigItem {
  provider: string
  enabled: boolean
  access_key_id: string | null
  sign_name: string | null
  template_code: string | null
  secret_configured: boolean
}

export interface SsoConfigItem {
  type: string
  enabled: boolean
  config: Record<string, unknown>
  secret_configured: boolean
}

export async function fetchPaymentConfigs(
  token: string,
): Promise<{ items: PaymentConfigItem[]; mode: string }> {
  return request<{ items: PaymentConfigItem[]; mode: string }>('/api/admin/settings/payment', {
    token,
  })
}

export async function savePaymentConfig(
  token: string,
  provider: string,
  payload: {
    enabled: boolean
    app_id?: string | null
    merchant_id?: string | null
    notify_url?: string | null
    extra?: Record<string, unknown>
    secret?: string
  },
): Promise<PaymentConfigItem> {
  return request<PaymentConfigItem>(`/api/admin/settings/payment/${provider}`, {
    method: 'PUT',
    token,
    body: JSON.stringify(payload),
  })
}

export async function fetchSmsConfigs(
  token: string,
): Promise<{ items: SmsConfigItem[]; mode: string }> {
  return request<{ items: SmsConfigItem[]; mode: string }>('/api/admin/settings/sms', { token })
}

export async function saveSmsConfig(
  token: string,
  provider: string,
  payload: {
    enabled: boolean
    access_key_id?: string | null
    sign_name?: string | null
    template_code?: string | null
    access_key_secret?: string
  },
): Promise<SmsConfigItem> {
  return request<SmsConfigItem>(`/api/admin/settings/sms/${provider}`, {
    method: 'PUT',
    token,
    body: JSON.stringify(payload),
  })
}

export async function fetchSsoConfigs(token: string): Promise<SsoConfigItem[]> {
  const data = await request<{ items: SsoConfigItem[] }>('/api/admin/settings/sso', { token })
  return data.items
}

export async function saveSsoConfig(
  token: string,
  ssoType: string,
  payload: { enabled: boolean; config: Record<string, unknown>; secret?: string },
): Promise<SsoConfigItem> {
  return request<SsoConfigItem>(`/api/admin/settings/sso/${ssoType}`, {
    method: 'PUT',
    token,
    body: JSON.stringify(payload),
  })
}

// ==================== 平台运营 ====================

/** 套餐（运营视角，含上下架状态） */
export interface OpsPlan {
  id: number
  code: string
  name: string
  price_cents: number
  currency: string
  period: string
  quota_credits: number
  features: Record<string, unknown>
  is_active: boolean
  sort_order: number
}

/** 订单（跨租户） */
export interface OpsOrder {
  id: number
  order_no: string
  user_id: number
  username: string | null
  tenant_id: number
  plan_id: number
  amount_cents: number
  currency: string
  status: string
  pay_channel: string | null
  paid_at: string | null
  refunded_at: string | null
  created_at: string | null
}

/** 工作区（平台运营视角） */
export interface OpsWorkspace {
  id: number
  name: string
  slug: string
  type: 'personal' | 'team'
  status: string
  license_type: string
  member_count: number
  balance: number
  created_at: string | null
}

/** 用户（平台运营视角，跨工作区） */
export interface OpsUser {
  id: number
  tenant_id: number
  username: string
  display_name: string
  email: string | null
  phone: string | null
  status: string
  role: string
  /** 是否平台运营管理员 */
  is_platform_admin: boolean
  /** 后台配置的每月免费积分（0 = 不发放） */
  quota_monthly: number
  /** 当前积分余额（账本按用户记账） */
  balance: number
  last_credit_grant_at: string | null
  created_at: string | null
}

/** 用户详情聚合 */
export interface OpsUserDetail {
  user: OpsUser & {
    last_login_at: string | null
  }
  ledger: Array<{
    id: number
    change_type: string
    amount: number
    balance_after: number
    remark: string | null
    created_at: string | null
  }>
  orders: Array<{
    order_no: string
    amount_cents: number
    status: string
    created_at: string | null
  }>
  invites: {
    invited: Array<{
      user_id: number
      username: string | null
      status: string
      created_at: string | null
    }>
    inviter: { user_id: number; username: string } | null
  }
}

/** 兑换码 */
export interface OpsRedemptionCode {
  id: number
  code: string
  credits: number
  batch_id: string
  max_uses: number
  used_count: number
  expires_at: string | null
  remark: string | null
  created_at: string | null
}

/** 收入看板 */
export interface RevenueOverview {
  days: number
  gmv_cents: number
  orders: number
  paying_users: number
  paying_workspaces: number
  arpu_cents: number
  granted_credits: number
  consumed_credits: number
  by_plan: Array<{
    plan_id: number
    plan_name: string
    orders: number
    revenue_cents: number
  }>
}

const OPS_BASE = '/api/admin/cside'

export async function fetchOpsPlans(token: string): Promise<OpsPlan[]> {
  const data = await request<{ items: OpsPlan[]; total: number }>(`${OPS_BASE}/plans`, { token })
  return data.items
}

export async function createOpsPlan(
  token: string,
  payload: Partial<OpsPlan> & { code: string; name: string },
): Promise<OpsPlan> {
  return request<OpsPlan>(`${OPS_BASE}/plans`, {
    method: 'POST',
    token,
    body: JSON.stringify(payload),
  })
}

export async function updateOpsPlan(
  token: string,
  planId: number,
  payload: Partial<OpsPlan>,
): Promise<OpsPlan> {
  return request<OpsPlan>(`${OPS_BASE}/plans/${planId}`, {
    method: 'PATCH',
    token,
    body: JSON.stringify(payload),
  })
}

export async function fetchOpsOrders(token: string, status?: string): Promise<OpsOrder[]> {
  const query = status ? `?status=${encodeURIComponent(status)}` : ''
  const data = await request<{ items: OpsOrder[]; total: number }>(
    `${OPS_BASE}/orders${query}`,
    { token },
  )
  return data.items
}

export async function refundOrder(
  token: string,
  orderNo: string,
  reason: string,
): Promise<OpsOrder> {
  return request<OpsOrder>(`${OPS_BASE}/orders/${orderNo}/refund`, {
    method: 'POST',
    token,
    body: JSON.stringify({ reason }),
  })
}

export async function fetchOpsWorkspaces(
  token: string,
  keyword?: string,
): Promise<OpsWorkspace[]> {
  const query = keyword ? `?keyword=${encodeURIComponent(keyword)}` : ''
  const data = await request<{ items: OpsWorkspace[]; total: number }>(
    `${OPS_BASE}/workspaces${query}`,
    { token },
  )
  return data.items
}

export async function adjustWorkspaceQuota(
  token: string,
  tenantId: number,
  amount: number,
  remark: string,
): Promise<{ tenant_id: number; balance: number }> {
  return request<{ tenant_id: number; balance: number }>(
    `${OPS_BASE}/workspaces/${tenantId}/quota`,
    {
      method: 'POST',
      token,
      body: JSON.stringify({ amount, remark }),
    },
  )
}

export async function updateOpsWorkspace(
  token: string,
  tenantId: number,
  payload: { status?: string },
): Promise<{ id: number; status: string }> {
  return request<{ id: number; status: string }>(
    `${OPS_BASE}/workspaces/${tenantId}`,
    {
      method: 'PATCH',
      token,
      body: JSON.stringify(payload),
    },
  )
}

export async function fetchRevenue(token: string, days = 30): Promise<RevenueOverview> {
  return request<RevenueOverview>(`${OPS_BASE}/revenue?days=${days}`, { token })
}

// ---------- 用户管理（C 端用户，账本按用户记账） ----------

export async function fetchOpsUsers(
  token: string,
  keyword?: string,
  limit = 50,
): Promise<OpsUser[]> {
  const params = new URLSearchParams({ limit: String(limit) })
  if (keyword) params.set('keyword', keyword)
  const data = await request<{ items: OpsUser[]; total: number }>(
    `${OPS_BASE}/users?${params.toString()}`,
    { token },
  )
  return data.items
}

/** 单人调整积分：正数发放，负数扣减 */
export async function adjustUserCredits(
  token: string,
  userId: number,
  amount: number,
  remark: string,
): Promise<{ user_id: number; balance: number }> {
  return request<{ user_id: number; balance: number }>(
    `${OPS_BASE}/users/${userId}/credits`,
    { method: 'POST', token, body: JSON.stringify({ amount, remark }) },
  )
}

/** 修改用户：平台管理员权限 / 启用禁用 / 重置密码（字段均可选） */
export async function updateOpsUser(
  token: string,
  userId: number,
  payload: {
    is_platform_admin?: boolean
    status?: 'active' | 'disabled'
    new_password?: string
  },
): Promise<{ id: number; is_platform_admin: boolean; status: string; password_reset: boolean }> {
  return request<{ id: number; is_platform_admin: boolean; status: string; password_reset: boolean }>(
    `${OPS_BASE}/users/${userId}`,
    { method: 'PATCH', token, body: JSON.stringify(payload) },
  )
}

/** 用户详情聚合（资料 + 流水 + 订单 + 邀请） */
export async function fetchOpsUserDetail(
  token: string,
  userId: number,
): Promise<OpsUserDetail> {
  return request<OpsUserDetail>(`${OPS_BASE}/users/${userId}/detail`, { token })
}

/** 批量发放积分：传 user_ids，或 all_users=true 给全部活跃用户 */
export async function batchGrantCredits(
  token: string,
  payload: { amount: number; remark?: string; user_ids?: number[]; all_users?: boolean },
): Promise<{ granted: number; failed: Array<{ user_id: number; reason: string }>; amount: number }> {
  return request<{ granted: number; failed: Array<{ user_id: number; reason: string }>; amount: number }>(
    `${OPS_BASE}/users/batch-credits`,
    { method: 'POST', token, body: JSON.stringify(payload) },
  )
}

// ---------- 兑换码 ----------

export async function createRedemptionCodes(
  token: string,
  payload: {
    credits: number
    count: number
    max_uses?: number
    expires_at?: string
    remark?: string
  },
): Promise<{ batch_id: string; codes: string[]; credits: number; count: number }> {
  return request<{ batch_id: string; codes: string[]; credits: number; count: number }>(
    `${OPS_BASE}/redemption-codes`,
    { method: 'POST', token, body: JSON.stringify(payload) },
  )
}

export async function fetchRedemptionCodes(
  token: string,
  batchId?: string,
): Promise<OpsRedemptionCode[]> {
  const query = batchId ? `?batch_id=${encodeURIComponent(batchId)}` : ''
  const data = await request<{ items: OpsRedemptionCode[] }>(
    `${OPS_BASE}/redemption-codes${query}`,
    { token },
  )
  return data.items
}

// ==================== 技能管理 ====================

/**
 * 技能（平台资产）。
 *
 * 与套餐、模型池同类：管理端维护一份，所有工作区的桌面端都能看到并安装。
 * 正文（content）与附加文件（files）只在详情接口返回——
 * 列表带上几十条正文会把响应撑到几 MB。
 */
export interface AdminSkillFile {
  /** 技能目录内的相对路径，如 references/api.md */
  path: string
  content: string
}

export interface AdminSkill {
  id: number
  name: string
  title: string
  description: string
  version: string
  category: string
  /** 图标 data URL；null 表示未设置 */
  icon: string | null
  is_active: boolean
  sort_order: number
  install_count: number
  created_at: string | null
  updated_at: string | null
  /** 仅详情接口返回 */
  content?: string
  /** 仅详情接口返回：references/ 下的参考文档 */
  files?: AdminSkillFile[]
}

const SKILL_BASE = '/api/admin/skills'

export async function fetchSkills(token: string, keyword?: string): Promise<AdminSkill[]> {
  const query = keyword ? `?keyword=${encodeURIComponent(keyword)}` : ''
  const data = await request<{ items: AdminSkill[]; total: number }>(
    `${SKILL_BASE}${query}`,
    { token },
  )
  return data.items
}

/**
 * 上传技能图标，返回 data URL。
 *
 * 独立于 create/update：新增流程里先传图后填表，此时技能还没 id。
 * 前端拿到返回值后暂存在表单状态里，随表单一起提交。
 */
export async function uploadSkillIcon(
  token: string,
  file: File,
): Promise<{ icon: string; mime: string; size: number }> {
  const form = new FormData()
  form.append('file', file)
  return request<{ icon: string; mime: string; size: number }>(`${SKILL_BASE}/icon`, {
    method: 'POST',
    token,
    body: form,
  })
}

/** 详情（含正文，用于编辑回填） */
export async function fetchSkill(token: string, skillId: number): Promise<AdminSkill> {
  return request<AdminSkill>(`${SKILL_BASE}/${skillId}`, { token })
}

/** zip 导入结果 */
export interface SkillImportResult extends AdminSkill {
  /** 被跳过的文件及原因（测试脚本、二进制、非法路径等） */
  skipped: string[]
  /** true = 新建；false = 覆盖了同名技能 */
  created: boolean
}

/**
 * 从 zip 包导入技能。
 *
 * 与 `createSkill` 的区别：那个传 JSON（正文 + 文件数组），适合手工微调；
 * 这个传 zip，适合把 SkillHub / Claude Skills 的现成技能包整个搬进来。
 * 解析在前端做不了（要读 frontmatter、剥外层目录、过滤测试文件），全在后端。
 */
export async function importSkillZip(
  token: string,
  file: File,
  overwrite = false,
): Promise<SkillImportResult> {
  const form = new FormData()
  form.append('file', file)
  return request<SkillImportResult>(
    `${SKILL_BASE}/import${overwrite ? '?overwrite=true' : ''}`,
    { method: 'POST', token, body: form },
  )
}

export async function createSkill(
  token: string,
  payload: {
    name: string
    title: string
    description: string
    content: string
    version?: string
    category?: string
    icon?: string | null
    is_active?: boolean
    sort_order?: number
    files?: AdminSkillFile[]
  },
): Promise<AdminSkill> {
  return request<AdminSkill>(SKILL_BASE, {
    method: 'POST',
    token,
    body: JSON.stringify(payload),
  })
}

export async function updateSkill(
  token: string,
  skillId: number,
  payload: Partial<Omit<AdminSkill, 'id' | 'install_count' | 'created_at' | 'updated_at'>>,
): Promise<AdminSkill> {
  return request<AdminSkill>(`${SKILL_BASE}/${skillId}`, {
    method: 'PATCH',
    token,
    body: JSON.stringify(payload),
  })
}

export async function deleteSkill(token: string, skillId: number): Promise<{ id: number }> {
  return request<{ id: number }>(`${SKILL_BASE}/${skillId}`, { method: 'DELETE', token })
}

