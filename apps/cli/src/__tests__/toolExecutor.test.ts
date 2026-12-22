/**
 * CLI 工具执行器测试。
 *
 * 重点：路径逃逸防护（安全红线）+ 工具语义正确性。
 */

import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { CliToolExecutor, resolveInRoot } from '../toolExecutor'

let root: string
let owner: CliToolExecutor

beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'zywork-cli-'))
  await fs.writeFile(path.join(root, 'a.txt'), 'hello\nworld\n', 'utf-8')
  await fs.mkdir(path.join(root, 'src'), { recursive: true })
  await fs.writeFile(path.join(root, 'src', 'b.ts'), 'export const x = 1\n', 'utf-8')
  owner = new CliToolExecutor({ root, output: () => undefined })
})

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true })
})

describe('resolveInRoot', () => {
  it('允许项目内相对路径', () => {
    expect(resolveInRoot(root, 'src/b.ts')).toBe(path.join(path.resolve(root), 'src', 'b.ts'))
  })

  it('拒绝绝对路径', () => {
    expect(() => resolveInRoot(root, '/etc/passwd')).toThrow('禁止使用绝对路径')
  })

  it('拒绝 Windows 盘符路径', () => {
    expect(() => resolveInRoot(root, 'C:\\Windows\\system.ini')).toThrow('禁止使用绝对路径')
  })

  it('拒绝 .. 逃逸', () => {
    expect(() => resolveInRoot(root, '../../../etc/passwd')).toThrow('路径越界')
  })
})

describe('read_file', () => {
  const ctx = { projectRoot: '/', signal: new AbortController().signal }

  it('读取文件并返回行号信息', async () => {
    const result = await owner.execute('read_file', { path: 'a.txt' }, { ...ctx, projectRoot: root })
    expect(result.success).toBe(true)
    expect(result.output).toContain('hello')
    expect(result.output).toContain('共 3 行')
  })

  it('拒绝读取目录', async () => {
    const result = await owner.execute('read_file', { path: 'src' }, { ...ctx, projectRoot: root })
    expect(result.success).toBe(false)
    expect(result.errorCode).toBe('IS_DIRECTORY')
  })

  it('拒绝路径逃逸', async () => {
    const result = await owner.execute(
      'read_file',
      { path: '../../../etc/passwd' },
      { ...ctx, projectRoot: root },
    )
    expect(result.success).toBe(false)
    expect(result.errorCode).toBe('EXEC_ERROR')
  })
})

describe('create_file / edit_file', () => {
  const ctx = { projectRoot: '/', signal: new AbortController().signal }

  it('创建文件（自动建父目录）', async () => {
    const result = await owner.execute(
      'create_file',
      { path: 'deep/dir/new.txt', content: 'abc' },
      { ...ctx, projectRoot: root },
    )
    expect(result.success).toBe(true)

    const written = await fs.readFile(path.join(root, 'deep', 'dir', 'new.txt'), 'utf-8')
    expect(written).toBe('abc')
  })

  it('文件已存在且内容不同时拒绝覆盖', async () => {
    const result = await owner.execute(
      'create_file',
      { path: 'a.txt', content: '覆盖掉原内容' },
      { ...ctx, projectRoot: root },
    )
    expect(result.success).toBe(false)
    expect(result.errorCode).toBe('FILE_EXISTS')

    // 原文件必须完好
    const original = await fs.readFile(path.join(root, 'a.txt'), 'utf-8')
    expect(original).toBe('hello\nworld\n')
  })

  it('文件已存在但内容相同时视为成功且不改动', async () => {
    const result = await owner.execute(
      'create_file',
      { path: 'a.txt', content: 'hello\nworld\n' },
      { ...ctx, projectRoot: root },
    )
    expect(result.success).toBe(true)
  })

  it('精确替换成功', async () => {
    await fs.writeFile(path.join(root, 'edit.txt'), 'foo bar baz', 'utf-8')
    const result = await owner.execute(
      'edit_file',
      { path: 'edit.txt', old_text: 'bar', new_text: 'QUX' },
      { ...ctx, projectRoot: root },
    )
    expect(result.success).toBe(true)

    const updated = await fs.readFile(path.join(root, 'edit.txt'), 'utf-8')
    expect(updated).toBe('foo QUX baz')
  })

  it('替换内容含 $ 时按字面量写入，不被当作替换模式展开', async () => {
    await fs.writeFile(path.join(root, 'dollar.txt'), 'const a = VALUE', 'utf-8')
    const result = await owner.execute(
      'edit_file',
      { path: 'dollar.txt', old_text: 'VALUE', new_text: '`x $& $1 $` y`' },
      { ...ctx, projectRoot: root },
    )
    expect(result.success).toBe(true)

    const updated = await fs.readFile(path.join(root, 'dollar.txt'), 'utf-8')
    // String.replace 会展开 $& / $1，这里必须是原文
    expect(updated).toBe('const a = `x $& $1 $` y`')
  })

  it('old_text 为空时拒绝，避免把空串替换成满屏内容', async () => {
    const result = await owner.execute(
      'edit_file',
      { path: 'edit.txt', old_text: '', new_text: 'x' },
      { ...ctx, projectRoot: root },
    )
    expect(result.success).toBe(false)
    expect(result.errorCode).toBe('BAD_ARGS')
  })

  it('替换内容不存在时失败并提示', async () => {
    const result = await owner.execute(
      'edit_file',
      { path: 'edit.txt', old_text: 'not-exist', new_text: 'x' },
      { ...ctx, projectRoot: root },
    )
    expect(result.success).toBe(false)
    expect(result.errorCode).toBe('NOT_FOUND')
  })

  it('多匹配且未指定 replace_all 时拒绝', async () => {
    await fs.writeFile(path.join(root, 'multi.txt'), 'aa aa aa', 'utf-8')
    const result = await owner.execute(
      'edit_file',
      { path: 'multi.txt', old_text: 'aa', new_text: 'b' },
      { ...ctx, projectRoot: root },
    )
    expect(result.success).toBe(false)
    expect(result.errorCode).toBe('AMBIGUOUS')
  })
})

describe('list_directory / search_files', () => {
  const ctx = { projectRoot: '/', signal: new AbortController().signal }

  it('列出目录并标记子目录', async () => {
    const result = await owner.execute('list_directory', { path: '' }, { ...ctx, projectRoot: root })
    expect(result.success).toBe(true)
    expect(result.output).toContain('[DIR] src')
  })

  it('search_files 按文件名模式匹配', async () => {
    const result = await owner.execute(
      'search_files',
      { pattern: 'b.ts' },
      { ...ctx, projectRoot: root },
    )
    expect(result.success).toBe(true)
    expect(result.output).toContain('src/b.ts')
  })

  it('search_files 支持通配符', async () => {
    const result = await owner.execute(
      'search_files',
      { pattern: '*.ts' },
      { ...ctx, projectRoot: root },
    )
    expect(result.success).toBe(true)
    expect(result.output).toContain('src/b.ts')
  })

  it('search_files 缺 pattern 时明确报错（不能静默失败）', async () => {
    const result = await owner.execute('search_files', { query: 'b.ts' }, { ...ctx, projectRoot: root })
    expect(result.success).toBe(false)
    expect(result.errorCode).toBe('BAD_ARGS')
  })

  it('search_codebase 按内容命中返回 文件:行号:内容', async () => {
    const result = await owner.execute(
      'search_codebase',
      { query: 'export const x' },
      { ...ctx, projectRoot: root },
    )
    expect(result.success).toBe(true)
    expect(result.output).toContain('src/b.ts:1:')
  })

  it('search_codebase 无命中给出明确提示', async () => {
    const result = await owner.execute(
      'search_codebase',
      { query: 'zzz-not-exist-zzz' },
      { ...ctx, projectRoot: root },
    )
    expect(result.success).toBe(true)
    expect(result.output).toContain('没有找到')
  })

  it('search_codebase 空关键词拒绝', async () => {
    const result = await owner.execute('search_codebase', { query: '' }, { ...ctx, projectRoot: root })
    expect(result.success).toBe(false)
  })
})

describe('run_command', () => {
  it('成功命令返回 exitCode 0', async () => {
    const executor = new CliToolExecutor({ root, output: () => undefined })
    const result = await executor.execute(
      'run_command',
      { command: 'echo hello' },
      { projectRoot: root, signal: new AbortController().signal },
    )
    expect(result.success).toBe(true)
    expect(result.output.toLowerCase()).toContain('hello')
  })

  it('失败命令返回非零退出码', async () => {
    const executor = new CliToolExecutor({ root, output: () => undefined })
    const result = await executor.execute(
      'run_command',
      { command: process.platform === 'win32' ? 'exit 3' : 'exit 3' },
      { projectRoot: root, signal: new AbortController().signal },
    )
    expect(result.success).toBe(false)
    expect(result.errorCode).toBe('EXIT_3')
  })

  it('空命令拒绝', async () => {
    const result = await owner.execute(
      'run_command',
      { command: '' },
      { projectRoot: root, signal: new AbortController().signal },
    )
    expect(result.success).toBe(false)
    expect(result.errorCode).toBe('BAD_ARGS')
  })
})

describe('未知工具', () => {
  it('返回 TOOL_NOT_FOUND', async () => {
    const result = await owner.execute(
      'not_a_tool',
      {},
      { projectRoot: root, signal: new AbortController().signal },
    )
    expect(result.success).toBe(false)
    expect(result.errorCode).toBe('TOOL_NOT_FOUND')
  })
})
