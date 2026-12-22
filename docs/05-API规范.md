# ZyWork Next · API 规范

> 版本：v1.0
> 状态：草案，待评审
> 前置文档：[02-架构设计.md](./02-架构设计.md) · [03-数据模型.md](./03-数据模型.md)

---

## 1. 通用约定

### 1.1 基础规则

| 项 | 约定 |
|---|---|
| 协议 | HTTPS（内网可 HTTP） |
| 前缀 | 客户端 `/api/client`，管理端 `/api/admin` |
| 版本 | 通过 Header `X-API-Version: 1`（首版不放在 URL） |
| 认证 | `Authorization: Bearer <JWT>` |
| 编码 | UTF-8，请求/响应均 JSON（流式接口为 SSE） |
| 时间 | ISO 8601 UTC，如 `2026-12-01T08:00:00Z` |

### 1.2 统一响应格式

```json
{
  "code": 200,
  "message": "success",
  "data": {}
}
```

**错误码规范**：

| code | 含义 | HTTP 状态 |
|---|---|---|
| 200 | 成功 | 200 |
| 400 | 参数错误 | 400 |
| 401 | 未认证 | 401 |
| 403 | 无权限 | 403 |
| 404 | 资源不存在 | 404 |
| 409 | 冲突（如重名） | 409 |
| 429 | 频率超限 | 429 |
| 500 | 服务内部错误 | 500 |

**业务错误码**（`data.error_code`）：

| 错误码 | 含义 |
|---|---|
| `QUOTA_EXCEEDED` | 额度不足 |
| `MODEL_UNAVAILABLE` | 模型不可用 |
| `KEY_EXHAUSTED` | Key 池耗尽 |
| `TENANT_SUSPENDED` | 租户被停用 |

### 1.3 分页约定

请求：`?page=1&page_size=20`（page 从 1 开始，page_size 最大 100）

响应：

```json
{
  "code": 200,
  "message": "success",
  "data": {
    "items": [],
    "total": 100,
    "page": 1,
    "page_size": 20
  }
}
```

---

## 2. 认证

### 2.1 登录

```
POST /api/client/auth/login
```

请求：
```json
{
  "tenant_slug": "acme",
  "username": "zhangsan",
  "password": "******"
}
```

响应：
```json
{
  "code": 200,
  "data": {
    "access_token": "eyJ...",
    "expires_in": 86400,
    "user": {
      "id": 1,
      "username": "zhangsan",
      "display_name": "张三",
      "role": "member",
      "tenant": { "id": 1, "name": "Acme", "slug": "acme" }
    }
  }
}
```

**JWT 载荷**：
```json
{
  "sub": "1",
  "tenant_id": 1,
  "role": "member",
  "iat": 1733011200,
  "exp": 1733097600
}
```

### 2.2 刷新与登出

```
POST /api/client/auth/refresh   # 刷新 token
POST /api/client/auth/logout    # 登出（服务端吊销 session）
GET  /api/client/auth/me        # 获取当前用户
```

### 2.3 浏览器授权登录（设备码，RFC 8628）

桌面端 / CLI 这类无法内嵌完整登录界面的客户端走此流程：
**密码只在浏览器里输入，客户端全程不接触**。

```
POST /api/client/auth/device/code       # 1. 客户端发起，拿短码
GET  /api/client/auth/device/lookup     # 2. 浏览器按短码查客户端信息（需已登录）
POST /api/client/auth/device/authorize  # 3. 浏览器确认/拒绝（需已登录）
POST /api/client/auth/device/token      # 4. 客户端轮询换取令牌
```

发起响应：
```json
{
  "code": 200,
  "data": {
    "device_code": "3nP...（仅此一次返回明文，服务端只存 SHA-256）",
    "user_code": "XNFJ-L5XT",
    "verification_uri": "http://localhost:5174/authorize",
    "verification_uri_complete": "http://localhost:5174/authorize?user_code=XNFJ-L5XT",
    "expires_in": 600,
    "interval": 5
  }
}
```

轮询响应（未确认时不是 HTTP 错误）：
```json
{ "code": 200, "data": { "status": "authorization_pending", "interval": 5 } }
```

确认后轮询返回 `status: "authorized"` 及 `access_token` / `user` / `tenant`，
与 `/auth/login` 的响应体一致。

约定：
- 授权码有效期 10 分钟，`user_code` 用易读字符集（去掉 0/O/1/I/L）
- 轮询快于 `interval` 时返回更大的 `interval`（`slow_down`）
- 令牌只发放一次，重复轮询返回 `error_code=invalid_device_code`
- 用户拒绝返回 `error_code=access_denied`，过期返回 `expired_token`

### 2.4 企业集成（P2）

```
GET  /api/client/auth/sso/authorize?redirect_uri=...
POST /api/client/auth/sso/callback
```

---

## 3. 对话（核心接口）

### 3.1 流式对话

```
POST /api/client/chat/stream
Content-Type: application/json
Accept: text/event-stream
```

请求：
```json
{
  "conversation_id": 123,
  "model_id": 5,
  "messages": [
    { "role": "system", "content": "..." },
    { "role": "user", "content": "给登录页加短信验证" }
  ],
  "tools": [ /* function calling schema */ ],
  "tool_choice": "auto",
  "temperature": 0.7,
  "enable_thinking": false,
  "save": true
}
```

SSE 事件序列：

```
event: start
data: {"conversation_id": 123, "message_id": 456}

event: text
data: {"delta": "好的，我先"}

event: thinking
data: {"delta": "需要先找到登录页..."}

event: tool_call
data: {"id": "call_1", "name": "read_file", "arguments": "{\"path\":\"src/Login.tsx\"}"}

event: usage
data: {"input": 1200, "output": 350, "cached": 800}

event: done
data: {"finish_reason": "stop", "message_id": 456}

event: keepalive
data: {}
```

**约束**：
- 每 15 秒无数据必须发 `keepalive`，防止网关断连
- `tool_call` 事件的 `arguments` 是字符串（JSON 序列化后的），由客户端解析
- 流异常时发 `event: error` 并关闭连接

### 3.2 服务端处理链路

```
1. 认证与租户校验
2. 会话归属校验（conversation_id 必须属于当前用户）
3. 模型解析（本租户内查 model_configs）
4. 工具过滤
   ├─ model.capabilities.fc == false → 清空 tools
   ├─ 模板白名单（如 Agent 指定了 enabled_tools）
   └─ MCP 前缀校验
5. 额度预检（Redis 原子计数，不足返回 402/QUOTA_EXCEEDED）
6. Key 池取 Key（Redis 分布式锁 + 加权轮询）
7. 系统提示词注入（团队规则 + 项目记忆）
8. 协议转发（openai / anthropic / google）
9. 流式返回
10. 流结束后：写 usage_logs + 更新额度 + 保存消息（独立事务）
```

### 3.3 非流式补全

```
POST /api/client/chat/completion
```

用于内联补全，请求体精简，响应非流式。

---

## 4. 会话管理

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/client/conversations` | 列表（分页） |
| GET | `/api/client/conversations/{id}` | 详情（含消息树） |
| POST | `/api/client/conversations` | 创建 |
| PATCH | `/api/client/conversations/{id}` | 改名 |
| DELETE | `/api/client/conversations/{id}` | 删除 |
| GET | `/api/client/conversations/{id}/messages?leaf_id=` | 按分支加载消息 |
| POST | `/api/client/conversations/{id}/branch` | 从指定消息创建分支 |

---

## 4A. 任务同步与审批（支撑移动端）

> **背景**：Agent 在客户端本地执行，服务端不持有执行状态。桌面端需在任务完成后主动同步结果，移动端才能查看与审批。详见 [02-架构设计.md §4.3](./02-架构设计.md)。

### 4A.1 同步任务结果

```
POST /api/client/tasks/sync
```

请求：
```json
{
  "task_id": "tsk_abc123",
  "conversation_id": 123,
  "title": "给登录页加短信验证",
  "status": "completed",
  "duration_ms": 45200,
  "model_id": 5,
  "diff": [
    { "path": "src/pages/Login.tsx", "hunks": [{ "oldStart": 12, "newStart": 12, "lines": ["+ ..."] }] }
  ],
  "test_result": { "passed": 24, "failed": 0, "summary": "全部通过" },
  "risk_assessment": "仅修改登录流程，未触及鉴权核心逻辑"
}
```

**约束**：
- `diff` 只同步变更片段，**不同步完整文件内容**
- 路径只允许相对路径，服务端校验并拒绝绝对路径
- 同一 `task_id` 重复同步为幂等更新

### 4A.2 拉取待审批任务

```
GET /api/client/tasks?status=pending&page=1&page_size=20
```

响应：
```json
{
  "code": 200,
  "data": {
    "items": [
      {
        "task_id": "tsk_abc123",
        "title": "给登录页加短信验证",
        "status": "pending_approval",
        "duration_ms": 45200,
        "model_name": "Claude Sonnet 4.5",
        "test_result": { "passed": 24, "failed": 0 },
        "synced_at": "2026-12-01T08:00:00Z"
      }
    ],
    "total": 3
  }
}
```

### 4A.3 提交审批决策

```
POST /api/client/tasks/{task_id}/decision
```

请求：
```json
{ "decision": "approve", "comment": "没问题" }
```

`decision` 枚举：`approve` | `reject` | `request_changes`

### 4A.4 拉取待应用的决策（桌面端轮询）

```
GET /api/client/tasks/pending-decisions
```

桌面端每 30 秒轮询一次，拿到决策后应用到本地 checkpoint。

**响应**：
```json
{
  "code": 200,
  "data": {
    "items": [
      { "task_id": "tsk_abc123", "decision": "approve", "comment": "没问题", "decided_at": "..." }
    ]
  }
}
```

> **为什么用轮询**：审批是低频操作（一天数次），30 秒轮询足够，实现简单无长连接维护成本。P3 如需实时性可升级为 WebSocket。

---

## 5. 模型

```
GET /api/client/models           # 本租户可用模型列表
GET /api/client/models/default   # 默认模型
```

响应：
```json
{
  "code": 200,
  "data": {
    "items": [
      {
        "id": 5,
        "name": "Claude Sonnet 4.5",
        "provider": "anthropic",
        "protocol": "anthropic",
        "capabilities": { "fc": true, "vision": true, "thinking": true },
        "context_window": 200000,
        "is_default": true
      }
    ]
  }
}
```

> **红线**：客户端**永远不返回** `api_key` 或 `base_url`（除非明确允许 BYOK 直连模式）。

---

## 5A. 自助注册、订阅与支付

> 所有工作区共用。私有化部署若不开在线付费，不配置支付渠道即可（下单会走沙箱通道或由管理员线下发放额度）。

### 5A.1 自助注册（手机号 + 验证码）

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/client/auth/sms-code` | 发送验证码（短信通道由后台配置，未配置时返回 `debug_code`） |
| POST | `/api/client/auth/register-sms` | 手机号 + 验证码注册 |
| POST | `/api/client/auth/register` | 账号名 + 密码注册（私有化/内网常用） |

请求：
```json
{
  "phone": "13700001111",
  "code": "123456",
  "password": "******"
}
```

**服务端行为**：
1. 校验验证码
2. 创建 `personal` 工作区（`slug='u{phone}'`）
3. 创建用户（`role='owner'`）
4. 发放免费额度（写 `quota_ledger`，`change_type='grant'`）
5. 返回 JWT

> **关键**：注册自动创建一个 1 席工作区，与团队工作区**共用同一套权限与计费模型**
> （详见 [03-数据模型.md §2.0](./03-数据模型.md)）。买团队套餐后原地升级，不迁数据。

### 5A.2 套餐与订阅

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/client/plans` | 套餐列表（公开，无需登录） |
| GET | `/api/client/subscription` | 当前订阅 |
| POST | `/api/client/subscription/cancel` | 取消续费（到期失效） |

### 5A.3 下单与支付

```
POST /api/client/orders
```

请求：
```json
{ "plan_id": 3, "pay_channel": "wechat" }
```

响应：
```json
{
  "code": 200,
  "data": {
    "order_no": "ORD20261201001",
    "amount_cents": 3900,
    "pay_params": { "prepay_id": "...", "qr_code_url": "..." }
  }
}
```

```
POST /api/client/orders/{order_no}/query      # 主动查询支付状态
POST /api/pay/callback/{channel}              # 第三方支付回调（无 JWT，验签）
```

**支付回调处理**：
1. 验签（各渠道密钥从 `payment_configs` 解密）
2. 幂等校验（同一 `pay_trade_no` 不重复入账）
3. 更新订单状态为 `paid`
4. 发放额度（写 `quota_ledger`）
5. 创建/续期 `subscriptions`

> **红线**：额度发放必须在支付回调的同一事务内完成，不能"先返回成功再异步发额度"。

### 5A.4 工作区额度与账单

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/client/account/usage` | 我的用量（按日/按模型） |
| GET | `/api/client/account/quota` | 当前额度余额与到期时间 |
| GET | `/api/client/account/orders` | 我的订单 |
| GET | `/api/client/account/ledger` | 额度流水 |

### 5A.5 计费判定与额度预检

**每次 `/api/client/chat/stream` 请求前，服务端按以下顺序执行**：

```
1. 解析模型：自有模型优先，回落平台池（resolve_model）
2. 解析 Key：自有 Key → BYOK；无自有 Key 但平台池有 Key → PLATFORM
   （都找不到 → 400 该模型未配置 API Key）
3. billing == 'byok'
   └─ 跳过额度预检，放行（但仍记 usage_logs）
4. billing == 'platform'
   ├─ 查工作区余额（quota_ledger 最后一条 balance_after）
   ├─ 估算本次请求 token 数
   └─ 余额 < 估算值 → 402 / QUOTA_EXCEEDED
```

**响应**：
```json
{
  "code": 402,
  "message": "额度不足",
  "data": {
    "error_code": "QUOTA_EXCEEDED",
    "balance": 12000,
    "required_estimate": 45000
  }
}
```

> **与旧版的关键差异**：
> ① 计费方式按**单次调用的 Key 归属**判定，同一工作区可混合；租户级 `model_source` 字段已整体删除（表达不了模型级事实）；
> ② 旧版允许透支到负数，`PLATFORM` 计费**绝对不允许**——Token 成本由平台承担，透支就是直接亏损；
> ③ `BYOK` 不扣额度，但**必须记 `usage_logs`**，否则成本看板与按成员分账就断了。

---

## 6. 团队资产

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/client/team-rules` | 团队规则列表 |
| POST | `/api/client/team-rules` | 创建（需 admin 权限） |
| PATCH | `/api/client/team-rules/{id}` | 修改 |
| DELETE | `/api/client/team-rules/{id}` | 删除 |
| GET | `/api/client/agent-templates` | Agent 模板列表 |
| POST | `/api/client/agent-templates` | 创建 |
| POST | `/api/client/agent-templates/{id}/share` | 分发给成员 |

---

## 7. 管理端接口

### 7.1 成员管理

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/admin/members` | 成员列表（分页、筛选） |
| POST | `/api/admin/members` | 创建成员 |
| PATCH | `/api/admin/members/{id}` | 修改（含启用/禁用、额度） |
| DELETE | `/api/admin/members/{id}` | 删除（软删） |
| POST | `/api/admin/members/{id}/reset-password` | 重置密码 |
| POST | `/api/admin/members/{id}/force-logout` | 强制下线 |

### 7.2 模型与 Key

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/admin/models` | 模型列表 |
| POST | `/api/admin/models` | 新增模型 |
| PATCH | `/api/admin/models/{id}` | 修改 |
| DELETE | `/api/admin/models/{id}` | 删除 |
| GET | `/api/admin/models/{id}/keys` | Key 列表（**仅返回 hint**） |
| POST | `/api/admin/models/{id}/keys` | 添加 Key |
| DELETE | `/api/admin/keys/{id}` | 删除 Key |
| POST | `/api/admin/keys/{id}/reset-cooldown` | 手动解除熔断 |
| GET | `/api/admin/keys/health` | Key 健康看板数据 |

> **安全红线**：Key 相关接口**永远不返回明文**，只返回 `key_hint`（末 4 位）。新增 Key 后不可查看，只能删除重建。

### 7.3 用量与审计

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/admin/usage/summary?from=&to=` | 用量汇总 |
| GET | `/api/admin/usage/by-member` | 按成员下钻 |
| GET | `/api/admin/usage/by-model` | 按模型下钻 |
| GET | `/api/admin/audit-logs` | 审计日志（筛选） |

### 7.4 系统设置

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/admin/settings` | 读取设置 |
| PATCH | `/api/admin/settings` | 修改设置（敏感项写审计） |
| GET | `/api/admin/settings/payment` | 支付渠道配置（**不回传密钥明文**） |
| PATCH | `/api/admin/settings/payment` | 配置微信/支付宝/短信凭证，保存即启用 |
| GET | `/api/admin/system/health` | 健康检查 |
| POST | `/api/admin/system/backup` | 触发备份 |

### 7.5 平台运营（`/api/admin/cside/*`）

**保护方式**：`require_platform_admin`，从**数据库**校验 `users.is_platform_admin` 且 `status='active'`（不信 JWT，避免降权后旧令牌仍有效）。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/admin/cside/plans` | 套餐列表（含下架） |
| POST | `/api/admin/cside/plans` | 新建套餐（价格、额度、`features.seats`、`features.team`） |
| PATCH | `/api/admin/cside/plans/{id}` | 修改套餐（改价、上下架） |
| GET | `/api/admin/cside/orders` | 订单列表（按状态/工作区筛选） |
| POST | `/api/admin/cside/orders/{order_no}/refund` | 退款（写 `quota_ledger` 负数冲销） |
| GET | `/api/admin/cside/workspaces` | 工作区列表（**个人与团队都在同一个列表**，`type` 仅作展示） |
| POST | `/api/admin/cside/workspaces/{id}/quota` | 手动调整额度 |
| PATCH | `/api/admin/cside/workspaces/{id}` | 修改工作区（`status` / `max_seats`） |
| GET | `/api/admin/cside/revenue` | 收入看板（GMV / 付费工作区 / ARPU / 套餐分布） |

> **命名说明**：前缀 `cside` 是历史命名，语义是「平台侧运营」，**覆盖所有工作区**而不是只服务个人用户。
> 列表接口**不得按 `type` 过滤**——团队客户才是最该被运营看到的那批。

---

## 8. 限流

| 接口类型 | 限制 | 实现 |
|---|---|---|
| `/chat/stream` | 每用户 3 并发 + 2 次/秒新建 | Redis 计数器 |
| 其他写接口 | 60 次/分 | Redis 计数器 |
| 登录接口 | 5 次/分/IP | Redis 计数器 |

**超限响应**：
```json
{
  "code": 429,
  "message": "请求过于频繁，请稍后再试",
  "data": { "retry_after": 30 }
}
```

> **与旧版差异**：旧版限流在进程内存，硬约束 `--workers 1`；新版用 Redis，支持多实例。

---

## 9. 安全约束

| 约束 | 实现 |
|---|---|
| 租户隔离 | JWT 中 `tenant_id` + 数据访问层强制过滤 |
| 越权防护 | 所有资源查询校验 `tenant_id` 与 `user_id` 归属 |
| 密钥加密 | Fernet 对称加密，密钥从环境变量读取 |
| 密码存储 | bcrypt（cost ≥ 12） |
| 路径逃逸 | 文件操作工具校验路径必须在项目根目录内 |
| 审计 | 敏感操作（删除、改额度、改配置）写审计日志 |
| 异常脱敏 | 全局异常处理只返回"服务器内部错误"，堆栈仅进日志 |

---

## 10. 接口设计红线

1. **禁止在响应中返回敏感信息**：API Key、密码哈希、内部堆栈
2. **禁止跨租户查询不写审计**
3. **禁止流式接口无心跳**（必须 15s keepalive）
4. **禁止工具调用结果静默失败**（必须返回结构化错误码）
5. **禁止业务代码直接使用原始 session**（必须通过 TenantSession）
