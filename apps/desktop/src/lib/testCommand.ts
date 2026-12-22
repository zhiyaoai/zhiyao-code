/**
 * 测试命令识别。
 *
 * 单一来源：`run_tests` 工具与「任务级交付」都必须用同一份判断，
 * 否则同一个项目会出现「模型跑 npm test 失败、交付报告却跑 pytest 通过」
 * 这种自相矛盾的结论。
 *
 * 识别策略：按生态标志文件依次探测，命中即用该生态的标准命令。
 * 不解析依赖、不猜框架——用项目自己声明的 test script 最可靠。
 */

import type { DesktopFsAPI } from '../../shared/ipc.js'

/** 生态标志文件 → 标准测试命令 */
const TEST_COMMANDS: ReadonlyArray<{ file: string; command: string }> = [
  { file: 'package.json', command: 'npm test --silent' },
  { file: 'pytest.ini', command: 'python -m pytest -q' },
  { file: 'pyproject.toml', command: 'python -m pytest -q' },
  { file: 'go.mod', command: 'go test ./...' },
  { file: 'Cargo.toml', command: 'cargo test --quiet' },
]

/**
 * 判断 package.json 是否真的声明了 test 脚本。
 *
 * 只有存在 `scripts.test` 且不是 npm 默认的占位串时才可用，
 * 否则 `npm test` 会以 "Missing script" 退出，把「没配置测试」
 * 误报成「测试失败」。
 */
async function hasNpmTestScript(fs: DesktopFsAPI, root: string): Promise<boolean> {
  const read = await fs.readFile({ root, path: 'package.json' })
  if (!read.ok) return false
  try {
    const pkg = JSON.parse(read.data.content) as { scripts?: Record<string, string> }
    const script = pkg.scripts?.test
    return Boolean(script) && !script!.includes('no test specified')
  } catch {
    return false
  }
}

/** 识别项目的基础测试命令；找不到返回 null */
export async function detectTestCommand(
  fs: DesktopFsAPI,
  projectRoot: string,
): Promise<string | null> {
  for (const candidate of TEST_COMMANDS) {
    const exists = await fs.exists({ root: projectRoot, path: candidate.file })
    if (!exists.ok || !exists.data) continue

    if (candidate.file === 'package.json' && !(await hasNpmTestScript(fs, projectRoot))) {
      continue
    }

    return candidate.command
  }
  return null
}

/**
 * 把测试目标追加到基础命令后。
 *
 * 各生态的「只跑指定目标」语法不同：
 * - npm 需要 `--` 分隔符
 * - pytest 直接接路径
 * - go / cargo 用 `-run` / `--` 语义不同，这里只对 pytest 做直接追加，
 *   其余保持全量（宁可多跑，不要拼出非法命令）
 */
export function withTestTarget(baseCommand: string, target: string): string {
  if (baseCommand.startsWith('python -m pytest')) {
    return `${baseCommand} ${target}`
  }
  if (baseCommand.startsWith('npm test')) {
    return `${baseCommand.replace(/--silent$/, '').trim()} -- ${target}`
  }
  return baseCommand
}
