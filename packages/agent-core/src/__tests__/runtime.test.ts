import { describe, expect, it } from 'vitest'

import type { ChatMessage, StreamEvent, ToolDefinition } from '@zhiyao/protocol'
import type { ToolResult } from '@zhiyao/tool-registry'

import { AgentRuntime } from '../runtime.js'
import type { ModelClient, RuntimeToolExecutor } from '../types.js'

/** 可编排的假模型客户端：按脚本依次返回预设响应 */
class FakeModelClient implements ModelClient {
  private callIndex = 0

  constructor(
    private readonly script: Array<{
      text?: string
      toolCalls?: Array<{ id: string; name: string; args: string }>
      usage?: { input: number; output: number; cached: number }
    }>,
  ) {}

  async *streamChat(_params: {
    messages: ChatMessage[]
    tools: ToolDefinition[]
    signal: AbortSignal
  }): AsyncGenerator<StreamEvent> {
    const step = this.script[this.callIndex] ?? { text: '（脚本结束）' }
    this.callIndex++

    yield { type: 'start', conversation_id: 1, message_id: 1 }

    if (step.text) {
      yield { type: 'text', delta: step.text }
    }

    for (const tc of step.toolCalls ?? []) {
      yield {
        type: 'tool_call',
        tool_call: {
          id: tc.id,
          type: 'function',
          function: { name: tc.name, arguments: tc.args },
        },
      }
    }

    yield { type: 'usage', usage: step.usage ?? { input: 100, output: 50, cached: 0 } }
    yield { type: 'done', finish_reason: 'stop' }
  }
}

/** 假工具执行器 */
class FakeToolExecutor implements RuntimeToolExecutor {
  readonly calls: Array<{ name: string; args: Record<string, unknown> }> = []

  constructor(private readonly result: ToolResult = { success: true, output: 'ok' }) {}

  async execute(
    name: string,
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    this.calls.push({ name, args })
    return this.result
  }
}

function createRuntime(
  modelClient: ModelClient,
  toolExecutor: RuntimeToolExecutor,
  overrides: Partial<ConstructorParameters<typeof AgentRuntime>[0]> = {},
): AgentRuntime {
  return new AgentRuntime({
    modelClient,
    toolExecutor,
    systemPrompt: '你是编程助手',
    projectRoot: '/tmp/project',
    approvalMode: 'full',
    ...overrides,
  })
}

describe('AgentRuntime', () => {
  it('模型直接返回文本时任务完成', async () => {
    const model = new FakeModelClient([{ text: '已完成修改' }])
    const runtime = createRuntime(model, new FakeToolExecutor())

    const report = await runtime.send('改一下登录页')

    expect(report.status).toBe('completed')
    expect(report.content).toBe('已完成修改')
    expect(report.iterations).toBe(1)
    expect(report.toolCalls).toBe(0)
    expect(report.usage.input).toBe(100)
  })

  it('工具调用后继续推理，最终完成', async () => {
    const model = new FakeModelClient([
      { toolCalls: [{ id: 'c1', name: 'read_file', args: '{"path":"a.ts"}' }] },
      { text: '文件已读取，内容符合预期' },
    ])
    const executor = new FakeToolExecutor({ success: true, output: 'file content' })
    const runtime = createRuntime(model, executor)

    const report = await runtime.send('读一下 a.ts')

    expect(report.status).toBe('completed')
    expect(report.toolCalls).toBe(1)
    expect(executor.calls).toHaveLength(1)
    expect(executor.calls[0]?.name).toBe('read_file')
    expect(executor.calls[0]?.args).toEqual({ path: 'a.ts' })
  })

  it('达到迭代上限时返回 max_iterations', async () => {
    // 永远返回工具调用
    const model = new FakeModelClient(
      Array.from({ length: 10 }, (_, i) => ({
        toolCalls: [{ id: `c${i}`, name: 'read_file', args: `{"path":"f${i}.ts"}` }],
      })),
    )
    const runtime = createRuntime(model, new FakeToolExecutor(), { maxIterations: 3 })

    const report = await runtime.send('循环任务')

    expect(report.status).toBe('max_iterations')
    expect(report.iterations).toBe(3)
  })

  it('检测到重复工具调用时中止', async () => {
    // 连续相同调用
    const sameCall = { toolCalls: [{ id: 'c1', name: 'read_file', args: '{"path":"same.ts"}' }] }
    const model = new FakeModelClient([sameCall, sameCall, sameCall, sameCall])
    const runtime = createRuntime(model, new FakeToolExecutor())

    const report = await runtime.send('重复调用')

    expect(report.status).toBe('failed')
    expect(report.reason).toContain('重复的工具调用')
  })

  it('累计 token 很高也不中止（累计是账单，不是油箱）', async () => {
    // 单轮 usage 很大，但上下文本身并不超窗——旧实现会误判 budget_exhausted
    const model = new FakeModelClient([
      {
        toolCalls: [{ id: 'c1', name: 'read_file', args: '{"path":"a.ts"}' }],
        usage: { input: 600_000, output: 300_000, cached: 0 },
      },
      { text: '任务完成' },
    ])
    const runtime = createRuntime(model, new FakeToolExecutor(), { contextWindow: 128_000 })

    const report = await runtime.send('烧 token')

    // 累计 90 万 token 不再中断任务
    expect(report.status).toBe('completed')
    expect(report.content).toBe('任务完成')
  })

  it('迭代接近上限时注入软收尾提示', async () => {
    // maxIterations=5 → 第 4 步（80%）注入提示
    const steps = Array.from({ length: 4 }, (_, i) => ({
      toolCalls: [{ id: `c${i}`, name: 'read_file', args: `{"path":"f${i}.ts"}` }],
    }))
    const model = new FakeModelClient([...steps, { text: '收尾完成' }])
    const runtime = createRuntime(model, new FakeToolExecutor(), { maxIterations: 5 })

    const report = await runtime.send('长任务')

    expect(report.status).toBe('completed')
    // 第 4 步时应已注入收尾提示
    const injected = runtime.history.some(
      (m) => m.role === 'user' && (m.content ?? '').includes('接近单次任务上限'),
    )
    expect(injected).toBe(true)
  })

  it('用户拒绝审批时不执行工具', async () => {
    const model = new FakeModelClient([
      { toolCalls: [{ id: 'c1', name: 'delete_file', args: '{"path":"a.ts"}' }] },
      { text: '好的，我不删了' },
    ])
    const executor = new FakeToolExecutor()
    const runtime = createRuntime(model, executor, {
      approvalMode: 'manual',
      events: {
        onApprovalRequest: async () => 'reject',
      },
    })

    const report = await runtime.send('删掉 a.ts')

    expect(report.status).toBe('completed')
    // 工具未被执行
    expect(executor.calls).toHaveLength(0)
  })

  it('approve_all 后同类工具不再重复询问', async () => {
    let approvalCount = 0
    const model = new FakeModelClient([
      { toolCalls: [{ id: 'c1', name: 'edit_file', args: '{"path":"a.ts","old_text":"a","new_text":"b"}' }] },
      { toolCalls: [{ id: 'c2', name: 'edit_file', args: '{"path":"b.ts","old_text":"c","new_text":"d"}' }] },
      { text: '完成' },
    ])
    const runtime = createRuntime(model, new FakeToolExecutor(), {
      approvalMode: 'manual',
      events: {
        onApprovalRequest: async () => {
          approvalCount++
          return 'approve_all'
        },
      },
    })

    await runtime.send('改两个文件')

    // 第一次询问后，第二次同类工具不再询问
    expect(approvalCount).toBe(1)
  })

  it('等待审批时中止，任务能立即结束（不会永久卡住）', async () => {
    const model = new FakeModelClient([
      { toolCalls: [{ id: 'c1', name: 'run_command', args: '{"command":"rm -rf /"}' }] },
      { text: '不应执行到这里' },
    ])
    const executor = new FakeToolExecutor()
    const runtime = createRuntime(model, executor, {
      approvalMode: 'manual',
      events: {
        // 永不 resolve：模拟用户既不点同意也不点拒绝
        onApprovalRequest: () => new Promise(() => {}),
      },
    })

    const sendPromise = runtime.send('删库')

    // 等审批挂起后中止
    await new Promise((r) => setTimeout(r, 20))
    runtime.abort()

    const report = await Promise.race([
      sendPromise,
      new Promise<null>((r) => setTimeout(() => r(null), 2000)),
    ])

    // 必须能返回，而不是永远挂起
    expect(report).not.toBeNull()
    // 被中止后工具不应执行
    expect(executor.calls).toHaveLength(0)
  })

  it('等待提问时中止，任务能立即结束', async () => {
    const model = new FakeModelClient([
      { toolCalls: [{ id: 'c1', name: 'ask_user', args: '{"question":"要删哪个文件？"}' }] },
      { text: '不应执行到这里' },
    ])
    const runtime = createRuntime(model, new FakeToolExecutor(), {
      events: {
        onAskUser: () => new Promise(() => {}),
      },
    })

    const sendPromise = runtime.send('清理文件')
    await new Promise((r) => setTimeout(r, 20))
    runtime.abort()

    const report = await Promise.race([
      sendPromise,
      new Promise<null>((r) => setTimeout(() => r(null), 2000)),
    ])

    expect(report).not.toBeNull()
  })

  it('工具执行失败时错误信息回传给模型', async () => {
    const model = new FakeModelClient([
      { toolCalls: [{ id: 'c1', name: 'read_file', args: '{"path":"missing.ts"}' }] },
      { text: '文件不存在，我换个路径' },
    ])
    const executor = new FakeToolExecutor({
      success: false,
      output: '文件不存在',
      errorCode: 'ENOENT',
    })
    const runtime = createRuntime(model, executor)

    const report = await runtime.send('读文件')

    expect(report.status).toBe('completed')
    // 历史里应有失败信息
    const toolMsg = runtime.history.find((m) => m.role === 'tool')
    expect(toolMsg?.content).toContain('ENOENT')
    expect(toolMsg?.content).toContain('文件不存在')
  })

  it('参数 JSON 非法时返回解析错误而不崩溃', async () => {
    const model = new FakeModelClient([
      { toolCalls: [{ id: 'c1', name: 'read_file', args: '{非法JSON' }] },
      { text: '参数有误，重试' },
    ])
    const executor = new FakeToolExecutor()
    const runtime = createRuntime(model, executor)

    const report = await runtime.send('读文件')

    expect(report.status).toBe('completed')
    expect(executor.calls).toHaveLength(0)
    const toolMsg = runtime.history.find((m) => m.role === 'tool')
    expect(toolMsg?.content).toContain('参数解析失败')
  })

  it('abort 后任务状态为 aborted', async () => {
    const model = new FakeModelClient([
      { toolCalls: [{ id: 'c1', name: 'read_file', args: '{"path":"a.ts"}' }] },
      { text: '不应到达' },
    ])
    const runtime = createRuntime(model, new FakeToolExecutor())

    const promise = runtime.send('长任务')
    runtime.abort()
    const report = await promise

    expect(report.status).toBe('aborted')
  })

  it('中止后为未响应的 tool_calls 补齐占位 tool 消息（保证多轮历史合法）', async () => {
    // 模型返回 2 个工具调用；执行第一个时触发中止，第二个不再执行
    const model = new FakeModelClient([
      {
        toolCalls: [
          { id: 'c1', name: 'read_file', args: '{"path":"a.ts"}' },
          { id: 'c2', name: 'read_file', args: '{"path":"b.ts"}' },
        ],
      },
      { text: '不应到达' },
    ])

    // 执行第一个工具时中止运行时
    let runtimeRef: AgentRuntime | null = null
    const abortingExecutor: RuntimeToolExecutor = {
      async execute() {
        runtimeRef?.abort()
        return { success: true, output: 'ok' }
      },
    }

    const runtime = createRuntime(model, abortingExecutor)
    runtimeRef = runtime

    await runtime.send('读两个文件')

    // 历史中每个 tool_call 都必须有对应 tool 消息
    const history = runtime.history
    const assistant = history.find((m) => m.role === 'assistant' && m.tool_calls?.length)
    expect(assistant?.tool_calls).toHaveLength(2)

    const answeredIds = new Set(
      history.filter((m) => m.role === 'tool').map((m) => m.tool_call_id),
    )
    for (const call of assistant?.tool_calls ?? []) {
      expect(answeredIds.has(call.id)).toBe(true)
    }
  })

  it('只读工具并发执行（并行耗时明显小于串行累加）', async () => {
    const model = new FakeModelClient([
      {
        toolCalls: [
          { id: 'c1', name: 'read_file', args: '{"path":"a.ts"}' },
          { id: 'c2', name: 'read_file', args: '{"path":"b.ts"}' },
          { id: 'c3', name: 'read_file', args: '{"path":"c.ts"}' },
        ],
      },
      { text: '读完' },
    ])

    // 每个工具耗时 100ms；串行需 300ms，并发应接近 100ms
    const slowExecutor: RuntimeToolExecutor = {
      async execute() {
        await new Promise((r) => setTimeout(r, 100))
        return { success: true, output: 'ok' }
      },
    }

    const runtime = createRuntime(model, slowExecutor)
    const started = Date.now()
    const report = await runtime.send('并发读三个文件')
    const elapsed = Date.now() - started

    expect(report.toolCalls).toBe(3)
    // 留足余量：并发应在 250ms 内完成（串行至少 300ms）
    expect(elapsed).toBeLessThan(250)
  })

  it('并发执行时 tool 消息顺序与 tool_calls 一致', async () => {
    const model = new FakeModelClient([
      {
        toolCalls: [
          { id: 'c1', name: 'read_file', args: '{"path":"a.ts"}' },
          { id: 'c2', name: 'read_file', args: '{"path":"b.ts"}' },
        ],
      },
      { text: '完成' },
    ])

    // 故意让后发起的先完成，验证结果仍按原下标回填
    const outOfOrderExecutor: RuntimeToolExecutor = {
      async execute(_name, args) {
        const path = String((args as { path?: string }).path)
        await new Promise((r) => setTimeout(r, path === 'a.ts' ? 80 : 10))
        return { success: true, output: `content-of-${path}` }
      },
    }

    const runtime = createRuntime(model, outOfOrderExecutor)
    await runtime.send('读两个文件')

    const toolMsgs = runtime.history.filter((m) => m.role === 'tool')
    expect(toolMsgs[0]?.tool_call_id).toBe('c1')
    expect(toolMsgs[0]?.content).toBe('content-of-a.ts')
    expect(toolMsgs[1]?.tool_call_id).toBe('c2')
    expect(toolMsgs[1]?.content).toBe('content-of-b.ts')
  })

  it('工具返回图片时，图片作为独立 user 消息且不打断 tool 消息连续性', async () => {
    const model = new FakeModelClient([
      {
        toolCalls: [
          { id: 'c1', name: 'read_image', args: '{"path":"a.png"}' },
          { id: 'c2', name: 'read_file', args: '{"path":"b.ts"}' },
        ],
      },
      { text: '完成' },
    ])

    const executor: RuntimeToolExecutor = {
      async execute(name) {
        if (name === 'read_image') {
          return {
            success: true,
            output: '已读取图片 a.png',
            images: [{ mimeType: 'image/png', data: 'QUJD', path: 'a.png' }],
          }
        }
        return { success: true, output: 'file content' }
      },
    }

    const runtime = createRuntime(model, executor)
    await runtime.send('看图')

    const history = runtime.history
    const firstToolIdx = history.findIndex((m) => m.role === 'tool')
    const secondToolIdx = history.findIndex(
      (m, i) => i > firstToolIdx && m.role === 'tool',
    )
    // 两条 tool 消息必须连续，中间不能夹 user（否则协议非法）
    expect(secondToolIdx).toBe(firstToolIdx + 1)

    const imageMsg = history.find((m) => m.images?.length)
    expect(imageMsg?.role).toBe('user')
    expect(imageMsg?.images?.[0]?.data).toBe('QUJD')
    // 图片消息在最后一条 tool 之后
    expect(history.indexOf(imageMsg!)).toBeGreaterThan(secondToolIdx)
  })

  it('写类工具串行执行，不与其他工具并发', async () => {
    const model = new FakeModelClient([
      {
        toolCalls: [
          { id: 'c1', name: 'read_file', args: '{"path":"a.ts"}' },
          { id: 'c2', name: 'edit_file', args: '{"path":"a.ts","old_text":"x","new_text":"y"}' },
          { id: 'c3', name: 'read_file', args: '{"path":"b.ts"}' },
        ],
      },
      { text: '完成' },
    ])

    let concurrent = 0
    let maxConcurrent = 0
    const trackingExecutor: RuntimeToolExecutor = {
      async execute(name) {
        // 只有只读工具应并发；edit_file 是写类
        if (name === 'read_file') {
          concurrent++
          maxConcurrent = Math.max(maxConcurrent, concurrent)
          await new Promise((r) => setTimeout(r, 50))
          concurrent--
        }
        return { success: true, output: 'ok' }
      },
    }

    const runtime = createRuntime(model, trackingExecutor)
    await runtime.send('读写混合')

    // 两个 read_file 被 edit_file 隔开，不能同批并发
    expect(maxConcurrent).toBe(1)
  })

  it('工具超时后返回超时错误而不是永久挂起', async () => {
    const model = new FakeModelClient([
      { toolCalls: [{ id: 'c1', name: 'read_file', args: '{"path":"a.ts"}' }] },
      { text: '超时了，换方案' },
    ])

    const hangExecutor: RuntimeToolExecutor = {
      execute() {
        // 永不 resolve
        return new Promise(() => {})
      },
    }

    // 把默认超时压到 100ms，验证超时真的会触发并回传给模型
    const runtime = createRuntime(model, hangExecutor, { toolTimeoutMs: 100 })
    const report = await runtime.send('执行会卡住的命令')

    expect(report.status).toBe('completed')
    const toolMsg = runtime.history.find((m) => m.role === 'tool')
    expect(toolMsg?.content).toContain('执行超时')
  }, 10_000)

  describe('ask_user', () => {
    it('把用户答案作为工具结果回传给模型', async () => {
      const model = new FakeModelClient([
        {
          toolCalls: [
            {
              id: 'c1',
              name: 'ask_user',
              args: '{"question":"用哪个方案？","options":["A","B"]}',
            },
          ],
        },
        { text: '好的，按 A 做' },
      ])

      let asked: { question: string; options: string[] } | null = null
      const runtime = createRuntime(model, new FakeToolExecutor(), {
        events: {
          onAskUser: async (req) => {
            asked = req
            return { answer: 'A' }
          },
        },
      })

      const report = await runtime.send('实现一个功能')
      expect(report.status).toBe('completed')
      expect(asked).not.toBeNull()
      expect(asked!.question).toBe('用哪个方案？')
      expect(asked!.options).toEqual(['A', 'B'])

      const toolMsg = runtime.history.find((m) => m.role === 'tool')
      expect(toolMsg?.content).toBe('A')
    })

    it('用户取消时告知模型不要再重复提问', async () => {
      const model = new FakeModelClient([
        { toolCalls: [{ id: 'c1', name: 'ask_user', args: '{"question":"选哪个？"}' }] },
        { text: '那我按默认方式继续' },
      ])

      const runtime = createRuntime(model, new FakeToolExecutor(), {
        events: {
          onAskUser: async () => ({ answer: '', cancelled: true }),
        },
      })

      await runtime.send('实现功能')
      const toolMsg = runtime.history.find((m) => m.role === 'tool')
      expect(toolMsg?.content).toContain('取消')
      expect(toolMsg?.content).toContain('不要再重复提问')
    })

    it('无 onAskUser 回调时返回「不支持提问」而不是挂住', async () => {
      const model = new FakeModelClient([
        { toolCalls: [{ id: 'c1', name: 'ask_user', args: '{"question":"选哪个？"}' }] },
        { text: '好，我自己判断' },
      ])

      const runtime = createRuntime(model, new FakeToolExecutor())
      const report = await runtime.send('实现功能')

      expect(report.status).toBe('completed')
      const toolMsg = runtime.history.find((m) => m.role === 'tool')
      expect(toolMsg?.content).toContain('不支持向用户提问')
    })

    it('ask_user 不走 toolExecutor（不需要平台实现）', async () => {
      const model = new FakeModelClient([
        { toolCalls: [{ id: 'c1', name: 'ask_user', args: '{"question":"继续吗？"}' }] },
        { text: '继续' },
      ])

      const executor = new FakeToolExecutor()
      const runtime = createRuntime(model, executor, {
        events: { onAskUser: async () => ({ answer: '继续' }) },
      })

      await runtime.send('任务')
      // 执行器不应收到 ask_user 调用
      expect(executor.calls.some((c) => c.name === 'ask_user')).toBe(false)
    })
  })

  describe('call_agent', () => {
    it('委派后把子代理结论作为工具结果回传', async () => {
      const model = new FakeModelClient([
        {
          toolCalls: [
            {
              id: 'c1',
              name: 'call_agent',
              args: '{"task":"调研认证流程","mode":"research"}',
            },
          ],
        },
        { text: '子代理说认证走 JWT' },
      ])

      let received: { task: string; mode: string } | null = null
      const runtime = createRuntime(model, new FakeToolExecutor(), {
        subAgentRunner: {
          async run(req) {
            received = { task: req.task, mode: req.mode }
            return {
              conclusion: '认证走 JWT，实现在 src/auth.ts:42',
              steps: [{ tool: 'read_file', target: 'src/auth.ts', success: true, summary: 'ok' }],
              filesTouched: ['src/auth.ts'],
              stoppedBy: null,
              tokensUsed: 100,
            }
          },
        },
      })

      const report = await runtime.send('看下认证怎么做的')

      expect(report.status).toBe('completed')
      expect(received).not.toBeNull()
      expect(received!.task).toBe('调研认证流程')
      expect(received!.mode).toBe('research')

      const toolMsg = runtime.history.find((m) => m.role === 'tool')
      expect(toolMsg?.content).toContain('JWT')
      expect(toolMsg?.content).toContain('src/auth.ts')
      expect(toolMsg?.content).toContain('1 步工具调用')
    })

    it('未注入 runner 时明确告知不可用，不执行', async () => {
      const model = new FakeModelClient([
        { toolCalls: [{ id: 'c1', name: 'call_agent', args: '{"task":"x","mode":"research"}' }] },
        { text: '那我自己做' },
      ])
      const executor = new FakeToolExecutor()
      const runtime = createRuntime(model, executor)

      await runtime.send('委派任务')

      // 不应走到执行器
      expect(executor.calls.some((c) => c.name === 'call_agent')).toBe(false)
      const toolMsg = runtime.history.find((m) => m.role === 'tool')
      expect(toolMsg?.content).toContain('不支持子代理委派')
    })

    it('子代理不能再开子代理（禁止递归）', async () => {
      const model = new FakeModelClient([
        { toolCalls: [{ id: 'c1', name: 'call_agent', args: '{"task":"x","mode":"research"}' }] },
        { text: '好' },
      ])

      let runnerCalled = false
      const runtime = createRuntime(model, new FakeToolExecutor(), {
        isSubAgent: true,
        subAgentRunner: {
          async run() {
            runnerCalled = true
            return {
              conclusion: '',
              steps: [],
              filesTouched: [],
              stoppedBy: null,
              tokensUsed: 0,
            }
          },
        },
      })

      await runtime.send('委派')

      expect(runnerCalled).toBe(false)
      const toolMsg = runtime.history.find((m) => m.role === 'tool')
      expect(toolMsg?.content).toContain('不能再委派子代理')
    })

    it('缺少 task 参数时指出问题', async () => {
      const model = new FakeModelClient([
        { toolCalls: [{ id: 'c1', name: 'call_agent', args: '{"mode":"research"}' }] },
        { text: '补上参数' },
      ])
      const runtime = createRuntime(model, new FakeToolExecutor(), {
        subAgentRunner: {
          async run() {
            throw new Error('不应被调用')
          },
        },
      })

      await runtime.send('委派')

      const toolMsg = runtime.history.find((m) => m.role === 'tool')
      expect(toolMsg?.content).toContain('缺少 task 参数')
    })

    it('子代理熔断时在结论里标注', async () => {
      const model = new FakeModelClient([
        { toolCalls: [{ id: 'c1', name: 'call_agent', args: '{"task":"x","mode":"research"}' }] },
        { text: '收到' },
      ])
      const runtime = createRuntime(model, new FakeToolExecutor(), {
        subAgentRunner: {
          async run() {
            return {
              conclusion: '部分结论',
              steps: [],
              filesTouched: [],
              stoppedBy: 'steps' as const,
              tokensUsed: 100,
            }
          },
        },
      })

      await runtime.send('委派')

      const toolMsg = runtime.history.find((m) => m.role === 'tool')
      expect(toolMsg?.content).toContain('步数上限')
      expect(toolMsg?.content).toContain('可能不完整')
    })
  })
})
