import { describe, expect, it } from 'vitest'

import type { ChatMessage, StreamEvent, ToolDefinition } from '@zywork/protocol'
import type { ToolResult } from '@zywork/tool-registry'

import {
  SUB_AGENT_TOOLS,
  createSubAgentRunner,
  getSubAgentBudget,
  getSubAgentTools,
  resolveGeneralTools,
} from '../subagent.js'
import type { ModelClient, RuntimeToolExecutor } from '../types.js'

/** 可编排的假模型客户端 */
class ScriptedModel implements ModelClient {
  private index = 0
  constructor(
    private readonly script: Array<{
      text?: string
      toolCalls?: Array<{ id: string; name: string; args: string }>
    }>,
    private readonly calls: ChatMessage[][] = [],
  ) {}

  async *streamChat(params: {
    messages: ChatMessage[]
    tools: ToolDefinition[]
    signal: AbortSignal
  }): AsyncGenerator<StreamEvent> {
    this.calls.push(params.messages)
    const step = this.script[this.index] ?? { text: '（脚本结束）' }
    this.index++

    yield { type: 'start', conversation_id: 1, message_id: 1 }
    if (step.text) yield { type: 'text', delta: step.text }
    for (const tc of step.toolCalls ?? []) {
      yield {
        type: 'tool_call',
        tool_call: { id: tc.id, type: 'function', function: { name: tc.name, arguments: tc.args } },
      }
    }
    yield { type: 'usage', usage: { input: 100, output: 50, cached: 0 } }
    yield { type: 'done', finish_reason: 'stop' }
  }
}

/** 记录调用的假执行器 */
class RecordingExecutor implements RuntimeToolExecutor {
  readonly calls: Array<{ name: string; args: Record<string, unknown> }> = []
  constructor(private readonly result: ToolResult = { success: true, output: 'ok' }) {}

  async execute(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    this.calls.push({ name, args })
    return this.result
  }
}

describe('subagent', () => {
  describe('工具白名单', () => {
    it('research 模式只给只读工具', () => {
      const tools = getSubAgentTools('research')
      expect(tools).toContain('read_file')
      expect(tools).toContain('search_codebase')
      // 写类工具不能出现在只读模式
      expect(tools).not.toContain('edit_file')
      expect(tools).not.toContain('create_file')
      expect(tools).not.toContain('delete_file')
      expect(tools).not.toContain('run_command')
    })

    it('refactor 模式可以读写，但仍不含 run_command', () => {
      const tools = getSubAgentTools('refactor')
      expect(tools).toContain('edit_file')
      expect(tools).toContain('create_file')
      expect(tools).toContain('get_errors')
      // 子代理跑任意命令风险太高，且难审计
      expect(tools).not.toContain('run_command')
    })

    it('任何模式都不含 call_agent（禁止递归）', () => {
      for (const mode of ['research', 'refactor', 'general'] as const) {
        expect(getSubAgentTools(mode)).not.toContain('call_agent')
      }
    })

    it('general 未注入白名单时兜底为 refactor，而不是全部工具', () => {
      /*
       * 空数组若直接传给 buildToolSchemas 会被解释为「不限制」，
       * 子代理会拿到 browser_* / mcp__* 等未声明能力。
       */
      expect(resolveGeneralTools()).toEqual(SUB_AGENT_TOOLS.refactor)
      expect(getSubAgentTools('general').length).toBeGreaterThan(0)
    })

    it('general 注入了白名单时按注入的来', () => {
      expect(resolveGeneralTools(['read_file', 'run_command'])).toEqual([
        'read_file',
        'run_command',
      ])
    })
  })

  describe('预算', () => {
    it('refactor 预算比 research 宽（要读+改+验）', () => {
      const research = getSubAgentBudget('research')
      const refactor = getSubAgentBudget('refactor')
      expect(refactor.maxSteps).toBeGreaterThan(research.maxSteps)
      expect(refactor.maxDurationMs).toBeGreaterThan(research.maxDurationMs)
    })
  })

  describe('执行', () => {
    it('返回结论文本，并记录工具轨迹', async () => {
      const model = new ScriptedModel([
        { toolCalls: [{ id: 'c1', name: 'read_file', args: '{"path":"src/a.ts"}' }] },
        { text: '结论：a.ts 定义了 foo 函数。' },
      ])
      const executor = new RecordingExecutor({ success: true, output: 'src/a.ts:1 export function foo()' })

      const runner = createSubAgentRunner({
        createModelClient: () => model,
        toolExecutor: executor,
      })

      const report = await runner.run({
        task: '看看 a.ts 定义了什么',
        mode: 'research',
        projectRoot: '/proj',
        signal: new AbortController().signal,
      })

      expect(report.conclusion).toContain('foo')
      expect(report.steps).toHaveLength(1)
      expect(report.steps[0]?.tool).toBe('read_file')
      expect(report.steps[0]?.target).toBe('src/a.ts')
      expect(report.filesTouched).toContain('src/a.ts')
      expect(report.stoppedBy).toBeNull()
    })

    it('把 context 拼在 task 前面作为首条用户消息', async () => {
      const calls: ChatMessage[][] = []
      const model = new ScriptedModel([{ text: '完成' }], calls)
      const runner = createSubAgentRunner({
        createModelClient: () => model,
        toolExecutor: new RecordingExecutor(),
      })

      await runner.run({
        task: '改一下按钮颜色',
        mode: 'refactor',
        projectRoot: '/proj',
        signal: new AbortController().signal,
        context: '前序决策：使用品牌色',
      })

      const userMsg = calls[0]?.find((m) => m.role === 'user')
      expect(userMsg?.content).toContain('前序决策：使用品牌色')
      expect(userMsg?.content).toContain('改一下按钮颜色')
    })

    it('系统提示词包含「禁止递归」与「只给结论」约束', async () => {
      const calls: ChatMessage[][] = []
      const model = new ScriptedModel([{ text: '完成' }], calls)
      const runner = createSubAgentRunner({
        createModelClient: () => model,
        toolExecutor: new RecordingExecutor(),
      })

      await runner.run({
        task: '任务',
        mode: 'research',
        projectRoot: '/proj',
        signal: new AbortController().signal,
      })

      const sys = calls[0]?.find((m) => m.role === 'system')
      expect(sys?.content).toContain('委派子代理')
      expect(sys?.content).toContain('只给结论')
      expect(sys?.content).toContain('看不到')
    })

    it('步数上限触发熔断，并把原因带回', async () => {
      // 模型永远返回工具调用
      const script = Array.from({ length: 20 }, (_, i) => ({
        toolCalls: [{ id: `c${i}`, name: 'read_file', args: `{"path":"f${i}.ts"}` }],
      }))
      const model = new ScriptedModel(script)
      const runner = createSubAgentRunner({
        createModelClient: () => model,
        toolExecutor: new RecordingExecutor(),
        budgetOverride: { maxSteps: 3 },
      })

      const report = await runner.run({
        task: '无限读文件',
        mode: 'research',
        projectRoot: '/proj',
        signal: new AbortController().signal,
      })

      expect(report.stoppedBy).toBe('steps')
      // 熔断后必须有可读结论，不能空着
      expect(report.conclusion.length).toBeGreaterThan(0)
    })

    it('超长结论会被截断并加提示', async () => {
      const longText = 'x'.repeat(6000)
      const model = new ScriptedModel([{ text: longText }])
      const runner = createSubAgentRunner({
        createModelClient: () => model,
        toolExecutor: new RecordingExecutor(),
      })

      const report = await runner.run({
        task: '输出超长内容',
        mode: 'research',
        projectRoot: '/proj',
        signal: new AbortController().signal,
      })

      expect(report.conclusion.length).toBeLessThan(6000)
      expect(report.conclusion).toContain('已截断')
    })
  })
})
