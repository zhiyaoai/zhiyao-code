/**
 * 任务级交付测试。
 *
 * 重点：
 * 1. 测试命令识别（package.json 无 test 脚本时必须跳过）
 * 2. 测试输出解析（jest / pytest / go test 三种格式）
 * 3. 交付结论：测试失败时整体视为未通过
 */

import { describe, expect, it } from 'vitest'

import type { DesktopFsAPI, DesktopShellAPI, RunCommandResult } from '../../../shared/ipc.js'
import {
  buildDeliveryReport,
  formatDeliveryReport,
  parseTestOutput,
} from '../taskDelivery'
import { detectTestCommand, withTestTarget } from '../testCommand'

/** 内存文件系统假实现 */
function createFakeFs(files: Record<string, string>): DesktopFsAPI {
  const ok = <T>(data: T) => Promise.resolve({ ok: true as const, data })
  return {
    readFile: ({ path }) => {
      const content = files[path]
      if (content === undefined) {
        return Promise.resolve({ ok: false as const, error: `文件不存在: ${path}` })
      }
      return ok({ content, totalLines: content.split('\n').length, offset: 0 })
    },
    writeFile: () => ok({ path: '', bytes: 0 }),
    readImage: () => ok({ mimeType: 'image/png', data: '', bytes: 0, path: '' }),
    exists: ({ path }) => ok(path in files),
    list: () => ok([]),
    delete: () => ok({ path: '' }),
    rename: () => ok({ path: '' }),
    copy: () => ok({ path: '' }),
    search: () => ok([]),
    findFiles: () => ok([]),
    stat: () => ok({ path: '', size: 0, isDirectory: false, modifiedAt: 0 }),
    mkdir: () => ok({ path: '' }),
    watch: () => Promise.resolve(() => undefined),
  }
}

/** shell 假实现：返回预设结果并记录命令 */
function createFakeShell(result: RunCommandResult): DesktopShellAPI & { lastCommand: string } {
  const holder = {
    lastCommand: '',
    runCommand: ({ command }: { command: string }) => {
      holder.lastCommand = command
      return Promise.resolve({ ok: true as const, data: result })
    },
    openFolderDialog: () => Promise.resolve({ ok: true as const, data: null }),
    pickAttachments: () => Promise.resolve({ ok: true as const, data: [] }),
    showItemInFolder: () => Promise.resolve({ ok: true as const, data: null }),
  }
  return holder
}

describe('detectTestCommand', () => {
  it('package.json 有 test 脚本时使用 npm test', async () => {
    const fs = createFakeFs({
      'package.json': JSON.stringify({ scripts: { test: 'vitest run' } }),
    })
    expect(await detectTestCommand(fs, '/proj')).toBe('npm test --silent')
  })

  it('package.json 没有 test 脚本时跳过', async () => {
    const fs = createFakeFs({ 'package.json': JSON.stringify({ scripts: { build: 'tsc' } }) })
    expect(await detectTestCommand(fs, '/proj')).toBeNull()
  })

  it('npm 默认占位脚本也算未配置', async () => {
    const fs = createFakeFs({
      'package.json': JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }),
    })
    expect(await detectTestCommand(fs, '/proj')).toBeNull()
  })

  it('识别 Python 项目', async () => {
    const fs = createFakeFs({ 'pytest.ini': '[pytest]' })
    expect(await detectTestCommand(fs, '/proj')).toBe('python -m pytest -q')
  })

  it('识别 Go 项目', async () => {
    const fs = createFakeFs({ 'go.mod': 'module demo' })
    expect(await detectTestCommand(fs, '/proj')).toBe('go test ./...')
  })

  it('无任何测试配置时返回 null', async () => {
    expect(await detectTestCommand(createFakeFs({}), '/proj')).toBeNull()
  })
})

describe('withTestTarget', () => {
  it('npm 用 -- 分隔目标', () => {
    expect(withTestTarget('npm test --silent', 'src/a.test.ts')).toBe(
      'npm test -- src/a.test.ts',
    )
  })

  it('pytest 直接追加目标', () => {
    expect(withTestTarget('python -m pytest -q', 'tests/test_a.py')).toBe(
      'python -m pytest -q tests/test_a.py',
    )
  })

  it('go / cargo 无法安全追加目标时保持全量', () => {
    expect(withTestTarget('go test ./...', 'pkg/a')).toBe('go test ./...')
    expect(withTestTarget('cargo test --quiet', 'a')).toBe('cargo test --quiet')
  })
})

describe('parseTestOutput', () => {
  it('解析 vitest 风格输出', () => {
    const out = 'Test Files  1 failed | 2 passed (3)\n     Tests  3 failed | 12 passed (15)'
    expect(parseTestOutput(out, '')).toEqual({ passed: 12, failed: 3 })
  })

  it('解析 pytest 风格输出', () => {
    expect(parseTestOutput('5 passed, 1 failed in 0.42s', '')).toEqual({ passed: 5, failed: 1 })
  })

  it('解析 go test 输出', () => {
    const out = 'ok   demo/pkg1  0.1s\nok   demo/pkg2  0.2s\nFAIL demo/pkg3  0.3s'
    expect(parseTestOutput(out, '')).toEqual({ passed: 2, failed: 1 })
  })

  it('无结果信息时返回零', () => {
    expect(parseTestOutput('some unrelated output', '')).toEqual({ passed: 0, failed: 0 })
  })
})

describe('buildDeliveryReport', () => {
  const baseParams = {
    agentSuccess: true,
    agentSummary: '已重构鉴权中间件',
    changedFiles: 2,
    durationMs: 5000,
  }

  it('测试全部通过时交付成功', async () => {
    const fs = createFakeFs({ 'package.json': JSON.stringify({ scripts: { test: 'vitest run' } }) })
    const shell = createFakeShell({ stdout: 'Tests  10 passed (10)', stderr: '', exitCode: 0, timedOut: false })

    const report = await buildDeliveryReport({ ...baseParams, fs, shell, projectRoot: '/proj' })
    expect(report.success).toBe(true)
    expect(report.test.ran).toBe(true)
    expect(report.test.passed).toBe(10)
    expect(report.test.failed).toBe(0)
  })

  it('测试失败时整体交付判定为未通过', async () => {
    const fs = createFakeFs({ 'package.json': JSON.stringify({ scripts: { test: 'vitest run' } }) })
    const shell = createFakeShell({
      stdout: 'Tests  2 failed | 8 passed (10)',
      stderr: '',
      exitCode: 1,
      timedOut: false,
    })

    const report = await buildDeliveryReport({ ...baseParams, fs, shell, projectRoot: '/proj' })
    expect(report.success).toBe(false)
    expect(report.test.failed).toBe(2)
  })

  it('没有测试命令时不阻塞交付', async () => {
    const fs = createFakeFs({})
    const shell = createFakeShell({ stdout: '', stderr: '', exitCode: 0, timedOut: false })

    const report = await buildDeliveryReport({ ...baseParams, fs, shell, projectRoot: '/proj' })
    expect(report.success).toBe(true)
    expect(report.test.ran).toBe(false)
    expect(report.test.summary).toContain('未配置测试命令')
  })

  it('Agent 自身失败时交付也失败（即使测试通过）', async () => {
    const fs = createFakeFs({})
    const shell = createFakeShell({ stdout: '', stderr: '', exitCode: 0, timedOut: false })

    const report = await buildDeliveryReport({
      ...baseParams,
      agentSuccess: false,
      fs,
      shell,
      projectRoot: '/proj',
    })
    expect(report.success).toBe(false)
  })

  it('测试超时被标记', async () => {
    const fs = createFakeFs({ 'go.mod': 'module demo' })
    const shell = createFakeShell({ stdout: '', stderr: '', exitCode: 1, timedOut: true })

    const report = await buildDeliveryReport({ ...baseParams, fs, shell, projectRoot: '/proj' })
    expect(report.test.ran).toBe(true)
    expect(report.test.summary).toContain('超时')
  })
})

describe('formatDeliveryReport', () => {
  it('输出包含结果、耗时、变更与测试结论', () => {
    const text = formatDeliveryReport({
      success: true,
      durationMs: 12_300,
      test: { ran: true, passed: 8, failed: 0, summary: '8 个测试全部通过', command: 'npm test' },
      changedFiles: 3,
      summary: '重构完成',
    })

    expect(text).toContain('已通过')
    expect(text).toContain('12.3s')
    expect(text).toContain('3 个文件')
    expect(text).toContain('8 个测试全部通过')
  })
})
