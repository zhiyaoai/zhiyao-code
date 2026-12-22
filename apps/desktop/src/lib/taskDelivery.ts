/**
 * 任务级交付。
 *
 * 对应 docs/01-PRD.md §4.1「任务级交付」与 §3.2 场景 B：
 * 交付物 = 代码 + 测试结果 + 变更说明。
 *
 * 流程：
 * 1. 识别项目的测试命令（package.json scripts.test / pytest / go test / cargo test）
 * 2. 任务完成后自动执行一次
 * 3. 解析输出为结构化结果（通过数 / 失败数 / 摘要）
 * 4. 生成交付报告，随任务同步到服务端（供移动端审阅）
 *
 * 设计取舍：
 * - 失败不自动重跑修复（那会变成不可控的自动循环，消耗用户额度）；
 *   只把失败结论明确抛给用户，由用户决定是否让 AI 继续修
 * - 没有测试命令时不阻塞交付，明确标注「未配置测试」
 */

import type { DesktopFsAPI, DesktopShellAPI } from '../../shared/ipc.js'

import { detectTestCommand } from './testCommand.js'

/** 测试结果 */
export interface DeliveryTestResult {
  /** 是否成功执行（区分"没有测试"与"测试失败"） */
  ran: boolean
  passed: number
  failed: number
  summary: string
  /** 执行命令 */
  command: string
}

/** 交付报告 */
export interface DeliveryReport {
  /** 任务是否成功（Agent 视角 + 测试视角） */
  success: boolean
  /** 耗时（毫秒） */
  durationMs: number
  /** 测试结果 */
  test: DeliveryTestResult
  /** 变更文件数 */
  changedFiles: number
  /** 变更说明（来自 Agent 的最终输出，截断） */
  summary: string
}

/** 从测试输出里解析通过 / 失败数 */
export function parseTestOutput(stdout: string, stderr: string): { passed: number; failed: number } {
  const text = `${stdout}\n${stderr}`

  // vitest / jest 会同时输出 "Test Files ... passed" 与 "Tests ... passed"，
  // 必须以用例行（Tests）为准，否则会把文件数当成用例数
  const caseLine = text
    .split('\n')
    .find((line) => /^\s*(Tests|Tests:)\s/i.test(line))
  const scope = caseLine ?? text

  const failedMatch = /(\d+)\s+failed/i.exec(scope)
  const passedMatch = /(\d+)\s+passed/i.exec(scope)

  if (failedMatch ?? passedMatch) {
    return {
      passed: passedMatch ? Number(passedMatch[1]) : 0,
      failed: failedMatch ? Number(failedMatch[1]) : 0,
    }
  }

  // go test：统计 ok / FAIL 行
  const okCount = (text.match(/^ok\s+/gm) ?? []).length
  const failCount = (text.match(/^FAIL\s+/gm) ?? []).length
  if (okCount > 0 || failCount > 0) {
    return { passed: okCount, failed: failCount }
  }

  return { passed: 0, failed: 0 }
}

/** 执行测试并汇总 */
export async function runDeliveryTests(
  fs: DesktopFsAPI,
  shell: DesktopShellAPI,
  projectRoot: string,
): Promise<DeliveryTestResult> {
  const command = await detectTestCommand(fs, projectRoot)
  if (!command) {
    return {
      ran: false,
      passed: 0,
      failed: 0,
      summary: '项目未配置测试命令，跳过自动验证',
      command: '',
    }
  }

  const result = await shell.runCommand({ cwd: projectRoot, command, timeoutMs: 300_000 })
  if (!result.ok) {
    return {
      ran: false,
      passed: 0,
      failed: 0,
      summary: `测试命令执行失败：${result.error}`,
      command,
    }
  }

  const { exitCode, stdout, stderr, timedOut } = result.data
  const { passed, failed } = parseTestOutput(stdout, stderr)

  if (timedOut) {
    return {
      ran: true,
      passed,
      failed,
      summary: `测试超时（${command}）`,
      command,
    }
  }

  const success = exitCode === 0 && failed === 0
  const summary = success
    ? passed > 0
      ? `${passed} 个测试全部通过`
      : '测试通过（未解析到用例数）'
    : `${failed} 个测试失败${passed > 0 ? `，${passed} 个通过` : ''}`

  return { ran: true, passed, failed, summary, command }
}

/** 生成交付报告 */
export async function buildDeliveryReport(params: {
  fs: DesktopFsAPI
  shell: DesktopShellAPI
  projectRoot: string
  agentSuccess: boolean
  agentSummary: string
  changedFiles: number
  durationMs: number
}): Promise<DeliveryReport> {
  const test = await runDeliveryTests(params.fs, params.shell, params.projectRoot)

  // 只要测试跑了且失败，整体交付即视为未通过（哪怕 Agent 自认为成功）
  const success = params.agentSuccess && (!test.ran || test.failed === 0)

  return {
    success,
    durationMs: params.durationMs,
    test,
    changedFiles: params.changedFiles,
    summary: params.agentSummary.slice(0, 2000),
  }
}

/** 交付报告转可读文本（用于 UI 展示与同步到服务端） */
export function formatDeliveryReport(report: DeliveryReport): string {
  const lines: string[] = [
    `结果：${report.success ? '已通过' : '未通过'}`,
    `耗时：${(report.durationMs / 1000).toFixed(1)}s`,
    `变更：${report.changedFiles} 个文件`,
    `测试：${report.test.summary}`,
  ]
  if (report.test.command) lines.push(`命令：${report.test.command}`)
  return lines.join('\n')
}
