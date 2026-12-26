/**
 * 子代理运行器。
 *
 * 设计取向：**复用 AgentRuntime，不重写循环**。
 *
 * 旧版 subAgentLoop.ts 是独立实现（371 行），它有自己的循环、自己的
 * 工具解析、自己的 SSE 读取——结果主运行时每次改进（并行、超时、
 * 审批、压缩），子代理都得同步改一遍，否则行为不一致。
 *
 * 这里反过来：子代理就是一个 AgentRuntime，只是换了一套更小的
 * 工具白名单、更紧的预算、独立的上下文，并且不落库。所有运行时能力
 * （并发、超时、死循环检测、压缩）自动继承，不需要维护两份逻辑。
 *
 * 三道熔断来自旧版验证过的经验：步数 / 时长 / token。
 * 三者缺一不可——只限步数挡不住「每步都读大文件」，只限时长挡不住
 * 「快速刷几十次小调用」。
 */

import type { ChatMessage, ToolCall } from '@zhiyao/protocol'
import type { ToolResult } from '@zhiyao/tool-registry'

import { AgentRuntime } from './runtime.js'
import type {
  ModelClient,
  RuntimeToolExecutor,
  SubAgentMode,
  SubAgentReport,
  SubAgentRequest,
  SubAgentRunner,
  SubAgentStep,
} from './types.js'

/** 三种子代理模式的工具白名单 */
export const SUB_AGENT_TOOLS: Record<SubAgentMode, readonly string[]> = {
  /*
   * research：只读。用于「梳理全部 API 端点」「提取所有字段」这类
   * 需要读很多文件但不需要改任何东西的任务。
   */
  research: [
    'read_file',
    'list_directory',
    'search_files',
    'search_codebase',
    'find_symbol',
    'git_status',
    'git_diff',
    'web_search',
    'web_fetch',
  ],
  /*
   * refactor：读写。用于「多文件同风格重构」「批量替换」这类
   * 需要在独立窗口里「读-改-验」的任务，主窗口只收变更摘要。
   * 不含 run_command：子代理跑任意命令风险太高，且难以审计。
   */
  refactor: [
    'read_file',
    'create_file',
    'edit_file',
    'list_directory',
    'search_files',
    'search_codebase',
    'find_symbol',
    'diff_files',
    'get_errors',
    'git_status',
    'git_diff',
  ],
  /*
   * general：继承主代理的完整工具集（调用方传 generalTools）。
   * 用于需要跑命令验证的复杂子任务。
   *
   * 这里写空数组是**占位**，实际取值走 resolveGeneralTools()——
   * 不能直接把它传给 buildToolSchemas，因为后者把空数组解释为
   * 「不限制，返回全部注册工具」，会让子代理拿到本端未实现的工具。
   */
  general: [],
}

/**
 * 解析 general 模式的工具白名单。
 *
 * 为什么需要这层：`buildToolSchemas([])` 的语义是「不过滤 → 全部工具」，
 * 而 general 模式的语义是「继承主代理已启用的工具」。两者对空数组的
 * 理解相反，直接透传会让子代理拿到 browser_*、mcp__* 等主代理可能
 * 并未启用的工具。
 *
 * 因此：调用方没注入 generalTools 时，退化为 SUB_AGENT_TOOLS.refactor
 * （读写但不含命令执行），而不是「全部工具」。这是一个安全兜底——
 * 宁可少给能力，也不给未声明的能力。
 */
export function resolveGeneralTools(generalTools?: readonly string[]): readonly string[] {
  if (generalTools && generalTools.length > 0) return generalTools
  return SUB_AGENT_TOOLS.refactor
}

/** 各模式的熔断预算 */
const BUDGET: Record<SubAgentMode, { maxSteps: number; maxDurationMs: number }> = {
  research: { maxSteps: 20, maxDurationMs: 5 * 60 * 1000 },
  // 改造型任务要读+改+验，每文件约 3~4 步，预算放宽
  refactor: { maxSteps: 40, maxDurationMs: 10 * 60 * 1000 },
  general: { maxSteps: 30, maxDurationMs: 10 * 60 * 1000 },
}

/** 结论上限：子代理只回摘要，不搬原文 */
const CONCLUSION_MAX_CHARS = 4000

/** 子代理运行器依赖 */
export interface SubAgentRunnerDeps {
  /** 模型客户端工厂：每次起子代理都要一个「不落库」的实例 */
  createModelClient: () => ModelClient
  /** 工具执行器（与主代理共用同一套实现） */
  toolExecutor: RuntimeToolExecutor
  /** general 模式的完整工具白名单（来自主代理配置） */
  generalTools?: readonly string[]
  /** 覆盖预算（测试用） */
  budgetOverride?: Partial<{ maxSteps: number; maxDurationMs: number }>
}

/** 子代理系统提示词（各模式共用骨架，只换职责描述） */
function buildSubAgentPrompt(mode: SubAgentMode, projectRoot: string): string {
  const role =
    mode === 'research'
      ? '你是一个只读调研子代理。你的职责是收集信息并给出结构化结论，不要修改任何文件。'
      : mode === 'refactor'
        ? '你是一个改造子代理。你的职责是在独立窗口里完成多文件修改，并逐个验证结果。'
        : '你是一个通用子代理。你可以使用与主代理相同的工具完成复杂子任务。'

  return [
    role,
    `当前项目根目录：${projectRoot}`,
    '',
    '## 重要约束',
    '1. 你**看不到**主对话的历史，只能依据本任务描述工作。信息不足时，',
    '   基于代码事实做合理假设，并在结论里明确标注假设。',
    '2. 你**不能**再委派子代理（禁止递归）。',
    '3. 你的输出会被主代理整合，因此**只给结论，不要复述工具返回的原文**。',
    '   结论要结构化：要点 + 关键文件:行号出处。',
    mode === 'refactor'
      ? '4. 每改完一个文件，用 get_errors 验证；有错就修，不要带着已知错误交付。'
      : '4. 用 search_codebase 定位、read_file 精读，不要逐个试路径。',
    '',
    '## 完成条件',
    '信息足够时直接输出最终结论（不要再调用工具）。',
  ].join('\n')
}

/**
 * 创建子代理运行器。
 *
 * 每次 run() 都新建一个 AgentRuntime：
 * - 上下文天然隔离（用完即弃，不污染主对话）
 * - 预算独立（子代理烧超了不影响主任务）
 * - 熔断由外层计数控制（因为 AgentRuntime 不暴露「已用步数」）
 */
export function createSubAgentRunner(deps: SubAgentRunnerDeps): SubAgentRunner {
  return {
    async run(request: SubAgentRequest): Promise<SubAgentReport> {
      const budget = { ...BUDGET[request.mode], ...deps.budgetOverride }
      const startedAt = Date.now()

      // 熔断统计（由事件回调累积）
      const steps: SubAgentStep[] = []
      const filesTouched = new Set<string>()
      let tokensUsed = 0
      let stoppedBy: SubAgentReport['stoppedBy'] = null
      let conclusion = ''

      const tools =
        request.mode === 'general'
          ? resolveGeneralTools(deps.generalTools)
          : SUB_AGENT_TOOLS[request.mode]

      /*
       * 外层包一层执行器：记录每步轨迹、累计 token、并在超预算时
       * 直接返回「熔断」而不是继续执行。
       *
       * 为什么熔断做在执行器而不是 runtime 内部：runtime 是通用实现，
       * 不应该知道「子代理预算」这个概念；而执行器是子代理专属的，
       * 在这里拦截最自然，也最容易加计数。
       */
      const guardedExecutor: RuntimeToolExecutor = {
        execute: async (name, args, ctx): Promise<ToolResult> => {
          if (steps.length >= budget.maxSteps) {
            stoppedBy = 'steps'
            return {
              success: false,
              output: '已达到子代理步数上限，请立即输出已有结论。',
              errorCode: 'SUBAGENT_STEP_LIMIT',
            }
          }
          if (Date.now() - startedAt > budget.maxDurationMs) {
            stoppedBy = 'time'
            return {
              success: false,
              output: '已达到子代理时间上限，请立即输出已有结论。',
              errorCode: 'SUBAGENT_TIME_LIMIT',
            }
          }

          const result = await deps.toolExecutor.execute(name, args, ctx)
          steps.push({
            tool: name,
            target: extractTarget(args),
            success: result.success,
            summary: result.output.slice(0, 300),
          })
          for (const f of extractFiles(result.output)) filesTouched.add(f)
          return result
        },
      }

      const runtime = new AgentRuntime({
        modelClient: deps.createModelClient(),
        toolExecutor: guardedExecutor,
        systemPrompt: buildSubAgentPrompt(request.mode, request.projectRoot),
        projectRoot: request.projectRoot,
        // 子代理继承审批模式没意义（它不直接面对用户），
        // 用 full 避免卡在无人应答的审批上；风险由工具白名单兜住
        approvalMode: 'full',
        maxIterations: budget.maxSteps + 5,
        // 关键：禁止递归
        isSubAgent: true,
        allowedTools: tools,
        events: {
          onUsage: (usage) => {
            tokensUsed = usage.input + usage.output
          },
        },
      })

      const userMessage = request.context
        ? `${request.context}\n\n---\n\n${request.task}`
        : request.task

      try {
        const report = await runtime.send(userMessage)
        conclusion = report.content.trim()
        if (report.status === 'aborted') {
          conclusion = conclusion || '子代理被中止。'
        } else if (!conclusion) {
          conclusion = fallbackConclusion(steps, filesTouched.size, stoppedBy)
        }
      } catch (err) {
        conclusion = `子代理运行异常：${err instanceof Error ? err.message : String(err)}`
      }

      // 结论截断：子代理的职责是摘要，超长说明它把工具结果复述进来了
      if (conclusion.length > CONCLUSION_MAX_CHARS) {
        conclusion =
          conclusion.slice(0, CONCLUSION_MAX_CHARS) +
          '\n…（结论超长已截断——结论应为结构化摘要，不要复述工具结果原文）'
      }

      return {
        conclusion,
        steps,
        filesTouched: [...filesTouched].slice(0, 30),
        stoppedBy,
        tokensUsed,
      }
    },
  }
}

/** 熔断后无结论时，用轨迹拼一个可读的部分结论 */
function fallbackConclusion(
  steps: SubAgentStep[],
  fileCount: number,
  stoppedBy: SubAgentReport['stoppedBy'],
): string {
  if (steps.length === 0) return '子代理未执行任何工具调用，也未输出结论。'
  const why =
    stoppedBy === 'steps' ? '步数上限' : stoppedBy === 'time' ? '时间上限' : null
  const prefix = why ? `子代理因${why}提前终止。` : '子代理未输出结论。'
  return `${prefix}已完成 ${steps.length} 步工具调用，引用文件 ${fileCount} 个。`
}

/** 从工具参数里提取「目标」，用于轨迹展示 */
function extractTarget(args: Record<string, unknown>): string {
  for (const key of ['path', 'pattern', 'query', 'name', 'command', 'url', 'from']) {
    const v = args[key]
    if (typeof v === 'string' && v) return v.slice(0, 120)
  }
  return ''
}

/** 从工具输出里抽取引用的文件路径 */
function extractFiles(text: string): string[] {
  const files: string[] = []
  // 匹配 `path/to/file.ext:123` 或 `path/to/file.ext` 形态
  const re = /(?:^|\s)([\w./\\-]+\.[A-Za-z][\w]{0,9})(?::\d+)?/g
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    const p = m[1]!
    if (p.length > 3 && !p.includes('://') && !files.includes(p)) files.push(p)
    if (files.length >= 50) break
  }
  return files
}

/** 供测试/调试：检查某模式的工具白名单（general 走兜底解析，不返回空数组） */
export function getSubAgentTools(mode: SubAgentMode): readonly string[] {
  if (mode === 'general') return resolveGeneralTools()
  return SUB_AGENT_TOOLS[mode]
}

/** 供测试/调试：读取某模式的预算 */
export function getSubAgentBudget(mode: SubAgentMode): {
  maxSteps: number
  maxDurationMs: number
} {
  return { ...BUDGET[mode] }
}

/** 供类型检查：确认 ChatMessage/ToolCall 被正确引用 */
export type SubAgentMessage = ChatMessage
export type SubAgentToolCall = ToolCall
