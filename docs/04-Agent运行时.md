# Zhiyao Code · Agent Core 运行时设计

> 版本：v1.0
> 状态：草案，待评审
> 前置文档：[02-架构设计.md](./02-架构设计.md)

---

## 1. 设计目标

`packages/agent-core` 是整个产品的技术核心。它必须满足：

| 目标 | 约束 |
|---|---|
| **可移植** | 纯 TypeScript，零 React / Electron / Node API 依赖 |
| **可测试** | 所有外部依赖通过接口注入，可用 mock 完整测试 ReAct 循环 |
| **可复用** | 桌面、CLI、未来移动端共用同一份运行时 |
| **可观测** | 每一步都产出结构化事件，供 UI 渲染与埋点 |

> **为什么必须独立成包**：ReAct 循环、工具分发、上下文压缩一旦写进 UI 层的 store action，就会直接操作 UI 状态，CLI 与移动端无法复用。运行时与 UI 必须彻底分离。

---

## 2. 核心抽象

### 2.1 依赖注入接口

Agent Core 不自己实现任何 IO，全部通过接口注入：

```typescript
/** 模型客户端：发起流式对话 */
export interface ModelClient {
  streamChat(params: ChatRequest): AsyncIterable<StreamEvent>
  abort(): void
}

/** 工具执行器：执行工具调用 */
export interface ToolExecutor {
  execute(call: ToolCall, ctx: ToolContext): Promise<ToolResult>
}

/** 文件系统：读写文件（桌面走 IPC，CLI 走 node:fs） */
export interface FileSystem {
  readFile(path: string): Promise<string>
  writeFile(path: string, content: string): Promise<void>
  exists(path: string): Promise<boolean>
  list(dir: string): Promise<DirEntry[]>
}

/** 事件回调：向 UI 推送状态变化 */
export interface AgentEvents {
  onMessageUpdate(msg: Message): void
  onToolStart(call: ToolCall): void
  onToolEnd(call: ToolCall, result: ToolResult): void
  onApprovalRequest(req: ApprovalRequest): Promise<ApprovalDecision>
  onError(err: AgentError): void
  onComplete(report: TaskReport): void
}

/** 审批策略 */
export interface ApprovalPolicy {
  classify(call: ToolCall): 'safe' | 'modify' | 'dangerous'
}

/** 完整运行时配置 */
export interface AgentRuntimeConfig {
  modelClient: ModelClient
  toolExecutor: ToolExecutor
  fileSystem: FileSystem
  events: AgentEvents
  approvalPolicy: ApprovalPolicy
  systemPrompt: string
  maxIterations: number
  /** 模型上下文窗口（token）：压缩触发与使用率展示的分母 */
  contextWindow: number
}
```

### 2.2 主运行时类

```typescript
export class AgentRuntime {
  private messages: Message[] = []
  private state: RuntimeState = 'idle'

  constructor(private config: AgentRuntimeConfig) {}

  /** 发送用户消息，启动 ReAct 循环 */
  async send(userInput: string): Promise<TaskReport> {
    this.messages.push({ role: 'user', content: userInput })
    return this.runReactLoop()
  }

  /** 中止当前任务 */
  abort(): void {
    this.config.modelClient.abort()
    this.state = 'aborted'
  }

  private async runReactLoop(): Promise<TaskReport> {
    let iterations = 0
    let tokensUsed = 0

    while (iterations < this.config.maxIterations) {
      iterations++

      // 1. 构建上下文
      const context = await buildContext(this.messages, this.config)

      // 2. 调用模型
      const stream = this.config.modelClient.streamChat(context)
      const { text, toolCalls, usage } = await consumeStream(stream, this.config.events)

      tokensUsed += usage.total

      // 3. 无工具调用 → 任务完成
      if (toolCalls.length === 0) {
        this.messages.push({ role: 'assistant', content: text })
        return this.buildReport(text, tokensUsed)
      }

      // 4. 有工具调用 → 执行
      this.messages.push({ role: 'assistant', content: text, toolCalls })

      for (const call of toolCalls) {
        // 审批判定
        const level = this.config.approvalPolicy.classify(call)
        if (level === 'dangerous' || (level === 'modify' && this.requiresManual())) {
          const decision = await this.config.events.onApprovalRequest({
            call, level, reason: describeRisk(call),
          })
          if (decision === 'reject') {
            this.messages.push({ role: 'tool', content: '用户拒绝执行', toolCallId: call.id })
            continue
          }
        }

        // 执行工具
        this.config.events.onToolStart(call)
        const result = await this.config.toolExecutor.execute(call, this.buildToolContext())
        this.config.events.onToolEnd(call, result)

        this.messages.push({
          role: 'tool',
          content: result.output,
          toolCallId: call.id,
        })
      }

      // 5. 迭代软收尾提示
      //
      // 注意：这里**没有 token 预算中断**。
      // 累计 token 是「账单」不是「油箱」——每轮都要重发完整上下文，
      // 累计值 ≈ 轮数 × 上下文大小，按它中断会在上下文才用掉 26% 时
      // 就把任务掐断。真正防跑飞的是 maxIterations（硬上限）+ 这里
      // 的软提示；成本控制由积分体系负责。
      if (iterations === Math.floor(this.maxIterations * 0.8)) {
        this.messages.push({
          role: 'user',
          content: `[系统提示] 已执行 ${iterations} 步，接近单次任务上限。请尽快收尾。`,
        })
      }
    }

    return this.buildReport('达到迭代上限', tokensUsed)
  }
}
```

---

## 3. ReAct 循环关键设计

### 3.1 终止条件（多条件并存）

| 条件 | 阈值 | 说明 |
|---|---|---|
| 模型自主完成 | 无工具调用 | 正常结束 |
| 迭代上限 | 默认 200 | 防止无限循环 |
| 死循环检测 | 相同调用连续 3 次 | 实测有效 |
| 用户中止 | 手动 | — |
| 软提示 | 迭代 80% | 注入收尾提示 |

> **已移除「Token 预算」终止条件**：累计 token 是账单不是油箱。
> 每轮都要重发完整上下文，累计值 ≈ 轮数 × 上下文大小，按它中断会在
> 上下文仅占用 26% 时就把任务掐断（实测：36 轮、单轮最大 33K token、
> 窗口 128K，却因累计 915K 撞破 80 万预算而中止）。
> 成本控制统一由服务端积分体系负责（`quota_service` 按真实用量扣费），
> agent-core 不再持有一份重复且口径错误的预算。

### 3.2 上下文构建：稳定前缀 + 易变区

**这是上下文成本控制的关键优化。**

```
[system 主提示词]        ← 稳定，字节级不变，命中 Prompt Cache
[system 团队规则]        ← 稳定，会话内不变
[system 项目记忆]        ← 稳定，会话内不变
─────────────────────
[历史消息]               ← 增量追加
─────────────────────
[易变上下文]             ← 每轮重算（当前文件、搜索结果）
[本轮用户消息]
```

**为什么这样分层**：Anthropic 的 Prompt Caching 要求前缀字节级稳定。实测 29 轮任务中 85% 的输入是历史重发，分层后稳定前缀可命中缓存，成本按 0.1 折算。

### 3.3 上下文压缩

**触发条件**：估算 token 超过 `窗口 - 输出预留 - 安全余量`。

**压缩策略**：

| 步骤 | 动作 |
|---|---|
| 1. 保留头部 | 首条 user 消息原文保留（任务目标不能丢） |
| 2. 保留尾部 | 最近 12–20 条消息原文保留 |
| 3. 压缩中段 | 工具结果按类型做摘要，非工具消息合并摘要 |
| 4. 生成摘要 | 中段整体交给模型生成摘要 |
| 5. 标记替换 | 被压缩消息标记 `is_compressed`，摘要作为新消息插入 |

**红线**：压缩不可逆，但原始消息保留在数据库，UI 可展开查看。

### 3.4 死循环检测

```typescript
// 相同工具 + 相同参数的调用，连续 3 次视为死循环
function detectLoop(history: ToolCall[], current: ToolCall): boolean {
  const sig = (c: ToolCall) => `${c.name}:${JSON.stringify(c.args)}`
  const recent = history.slice(-3)
  return recent.length === 3 && recent.every(c => sig(c) === sig(current))
}
```

> 实测结论：纯"连续 3 次相同调用"的熔断是有效的，不要加更复杂的启发式规则。

---

## 4. 工具系统

### 4.1 工具定义（schema 与实现分离）

```typescript
// packages/tool-registry/src/definitions/file.ts
export const fileTools: ToolDefinition[] = [
  {
    name: 'read_file',
    description: '读取文件内容。大文件请用大 limit 分段读取，不要小步连读。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '项目相对路径' },
        offset: { type: 'number', description: '起始行' },
        limit: { type: 'number', description: '读取行数，建议 ≥400' },
      },
      required: ['path'],
    },
  },
  // ...
]
```

**红线**：工具 schema 定义在 `tool-registry`，**执行实现由各端注入**。桌面走 IPC，CLI 走 `node:fs`，后端工具走 HTTP。

### 4.2 工具清单（47 个，聚焦编程域）

| 域 | 工具 | 数量 |
|---|---|---|
| 浏览器 | browser_navigate / browser_navigate_back / browser_snapshot / browser_read_page / browser_console_messages / browser_network_requests / browser_click / browser_type / browser_fill_form / browser_select_option / browser_hover / browser_scroll / browser_press_key / browser_wait_for / browser_evaluate / browser_get_attribute / browser_handle_dialog / browser_upload_file / browser_take_screenshot / browser_tabs | 20 |
| 文件 | read_file / read_image / create_file / edit_file / delete_file / list_directory / diff_files / rename_file / create_directory | 9 |
| Git | git_status / git_diff / git_stage / git_commit / git_branch | 5 |
| 交互 | todo_write / ask_user / memory / call_agent / read_skill | 5 |
| 搜索 | search_files / search_codebase / find_symbol | 3 |
| 终端 | run_command / run_tests / get_errors | 3 |
| Web | web_search / web_fetch | 2 |
| MCP | mcp__*（动态） | N |

> **工具集边界**：只保留编程域工具。画板工具（`canvas_*`）与办公文档工具（`create_pptx` 等）不进主运行时；Git 工具走真实 `git` 命令，不做内存模拟。

### 4.3 工具分发

```typescript
// packages/agent-core/src/tools/dispatcher.ts
export class ToolDispatcher {
  constructor(
    private registry: Map<string, ToolDefinition>,
    private executor: ToolExecutor,
  ) {}

  async dispatch(call: ToolCall, ctx: ToolContext): Promise<ToolResult> {
    // 1. 查表
    const def = this.registry.get(call.name)
    if (!def) {
      return { success: false, output: `未知工具: ${call.name}` }
    }

    // 2. 参数校验
    const parsed = validateArgs(def.parameters, call.args)
    if (!parsed.ok) {
      return { success: false, output: `参数错误: ${parsed.error}` }
    }

    // 3. 执行（带超时）
    try {
      return await withTimeout(
        this.executor.execute(call, ctx),
        def.timeoutMs ?? 120_000,
      )
    } catch (err) {
      return { success: false, output: `执行失败: ${(err as Error).message}` }
    }
  }
}
```

### 4.4 错误处理原则

**红线：错误必须结构化返回给模型自纠，不能静默吞掉。**

```typescript
export interface ToolResult {
  success: boolean
  output: string
  errorCode?: string   // 结构化错误码，供模型识别
  meta?: Record<string, unknown>
}
```

> 教训：MCP 桥接层若不读取 `result.isError` 字段，会出现工具调用"成功但无结果"。必须在适配器层统一处理。

---

## 5. 审批策略

### 5.1 三档模式

| 模式 | 行为 |
|---|---|
| `manual` | 所有写操作前确认 |
| `auto` | 只读与安全命令放行，modify 确认，dangerous 必确认 |
| `full` | 除黑名单外全部放行 |

### 5.2 命令分类

```typescript
export function classifyCommand(cmd: string): 'safe' | 'modify' | 'dangerous' {
  // dangerous：任何模式下都必须二次确认
  const DANGEROUS = [
    /rm\s+-rf\s+[/~]/,
    /git\s+push\s+--force/,
    /git\s+reset\s+--hard/,
    /DROP\s+TABLE/i,
    /format\s+[a-z]:/i,
  ]
  if (DANGEROUS.some(re => re.test(cmd))) return 'dangerous'

  // modify：写文件、安装依赖、git 提交
  const MODIFY = [/^npm\s+(install|uninstall)/, /^git\s+(commit|add|checkout)/, /^mkdir/, /^mv/, /^cp/]
  if (MODIFY.some(re => re.test(cmd))) return 'modify'

  // safe：只读
  return 'safe'
}
```

> **红线**：`dangerous` 级别在任何审批模式下都必须弹窗确认，不允许被 `full` 模式跳过。

### 5.3 审批请求流程

```
工具调用
  → classifyCommand
  → 判定是否需要审批
  → 需要：events.onApprovalRequest() → 等待用户决策
      ├─ approve：执行
      ├─ reject：跳过，回填"用户拒绝"
      └─ approve_all：本次会话内同类不再询问
  → 不需要：直接执行
```

---

## 6. 子代理

### 6.1 设计

子代理用于隔离复杂子任务，避免污染主上下文。

```typescript
export class SubAgentRuntime {
  static readonly MAX_STEPS = 8
  static readonly MAX_DURATION_MS = 5 * 60 * 1000
  static readonly MAX_TOKENS = 200_000
  static readonly REPORT_MAX_CHARS = 4000

  static readonly READONLY_TOOLS = [
    'read_file', 'list_directory', 'search_codebase', 'search_files',
  ]
  static readonly EDIT_TOOLS = [
    ...SubAgentRuntime.READONLY_TOOLS, 'edit_file', 'create_file',
  ]
  // 红线：子代理不可用 run_command / call_agent（禁止递归）
}
```

### 6.2 约束

| 约束 | 值 | 理由 |
|---|---|---|
| 最大步数 | 8 | 防止子任务失控 |
| 最大时长 | 5 分钟 | 用户体验 |
| Token 上限 | 200K | 成本 |
| 报告长度 | 4000 字 | 回填主上下文不能太长 |
| 工具白名单 | 不含命令执行与递归 | 安全 |

---

## 7. 事件流（供 UI 消费）

```typescript
export type AgentEvent =
  | { type: 'message_start'; messageId: string }
  | { type: 'text_delta'; messageId: string; delta: string }
  | { type: 'thinking_delta'; messageId: string; delta: string }
  | { type: 'tool_start'; call: ToolCall }
  | { type: 'tool_end'; call: ToolCall; result: ToolResult; durationMs: number }
  | { type: 'approval_request'; req: ApprovalRequest }
  | { type: 'usage'; usage: Usage }
  | { type: 'compressed'; droppedCount: number; summaryLength: number }
  | { type: 'error'; error: AgentError }
  | { type: 'complete'; report: TaskReport }
```

**设计原则**：事件是**纯数据**，不含任何 UI 概念。UI 层自行决定如何渲染（桌面渲染为消息流，CLI 渲染为终端输出）。

---

## 8. 测试策略

| 测试类型 | 覆盖 | 方式 |
|---|---|---|
| 单元测试 | ReAct 循环终止条件、压缩逻辑、死循环检测、审批分类 | Mock ModelClient / ToolExecutor |
| 集成测试 | 完整任务流程（含工具调用） | Fake 实现 + 真实事件断言 |
| 契约测试 | 工具 schema 与执行器的一致性 | 校验每个工具都有对应实现 |

**红线**：agent-core 的测试覆盖率要求 ≥ 80%，因为它是最核心、最需要稳定的模块。

---

## 9. 模块划分

| 模块 | 文件 | 职责 |
|---|---|---|
| 主运行时 | `agent-core/src/runtime.ts` | `AgentRuntime`：ReAct 循环、上下文构建、压缩触发、工具执行编排 |
| 类型契约 | `agent-core/src/types.ts` | `ModelClient` / `RuntimeToolExecutor` / `AgentEvents` / `SubAgent*` 等接口 |
| 上下文压缩 | `agent-core/src/compression.ts` | `compressMessages` 渐进丢弃 + `groupAtomic` 消息组原子性 |
| 子代理 | `agent-core/src/subagent.ts` | `createSubAgentRunner`：复用 `AgentRuntime`，换更小工具白名单与预算 |
| 审批分类 | `agent-core/src/approval.ts` | `classifyCommand` / `needsApproval` / `describeRisk` |
| 工具 schema | `tool-registry/src/definitions/*.ts` | 按域拆分的工具定义（browser / file / git / interaction / search / terminal / web） |
| 平台执行 | `apps/*/src/adapters/*` | 各端 `ToolExecutor` 实现：桌面走 IPC，CLI 走 `node:fs` |
