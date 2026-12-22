/**
 * 工具执行器测试。
 *
 * 用内存假实现替代真实 IPC，验证工具分发逻辑与参数校验。
 */

import { beforeEach, describe, expect, it } from 'vitest'

import { DesktopToolExecutor } from '../desktopToolExecutor'
import type { DesktopFsAPI, DesktopShellAPI, DesktopSkillsAPI } from '../../../shared/ipc.js'

/** 内存文件系统假实现 */
function createFakeFs(): DesktopFsAPI & { files: Map<string, string> } {
  const files = new Map<string, string>()

  const ok = <T>(data: T) => Promise.resolve({ ok: true as const, data })

  return {
    files,
    readFile: ({ path }) => {
      const content = files.get(path)
      if (content === undefined) {
        return Promise.resolve({ ok: false as const, error: `文件不存在: ${path}` })
      }
      return ok({ content, totalLines: content.split('\n').length, offset: 0 })
    },
    writeFile: ({ path, content }) => {
      files.set(path, content)
      return ok({ path, bytes: content.length })
    },
    readImage: ({ path }) => {
      const content = files.get(path)
      if (content === undefined) {
        return Promise.resolve({ ok: false as const, error: `文件不存在: ${path}` })
      }
      return ok({ mimeType: 'image/png', data: content, bytes: content.length, path })
    },
    exists: ({ path }) => ok(files.has(path)),
    list: ({ path }) => {
      const prefix = path ? `${path}/` : ''
      const entries = [...files.keys()]
        .filter((p) => p.startsWith(prefix))
        .map((p) => {
          const rest = p.slice(prefix.length)
          const isDirect = !rest.includes('/')
          return {
            name: isDirect ? rest : rest.split('/')[0]!,
            path: prefix + (isDirect ? rest : rest.split('/')[0]!),
            type: isDirect ? ('file' as const) : ('dir' as const),
            size: isDirect ? (files.get(p)?.length ?? 0) : 0,
          }
        })
      // 去重
      const seen = new Set<string>()
      return ok(entries.filter((e) => (seen.has(e.path) ? false : (seen.add(e.path), true))))
    },
    delete: ({ path }) => {
      files.delete(path)
      return ok({ path })
    },
    rename: ({ from, to }) => {
      const content = files.get(from)
      if (content !== undefined) {
        files.delete(from)
        files.set(to, content)
      }
      return ok({ path: to })
    },
    copy: ({ from, to }) => {
      const content = files.get(from)
      if (content === undefined) {
        return Promise.resolve({ ok: false as const, error: `源文件不存在: ${from}` })
      }
      files.set(to, content)
      return ok({ path: to })
    },
    search: ({ query, contextLines }) => {
      const hits = []
      const ctxN = contextLines ?? 0
      for (const [path, content] of files) {
        const lines = content.split('\n')
        for (let i = 0; i < lines.length; i++) {
          if (lines[i]!.includes(query)) {
            const hit: { path: string; line: number; text: string; context?: Array<{ line: number; text: string }> } = {
              path,
              line: i + 1,
              text: lines[i]!,
            }
            if (ctxN > 0) {
              const from = Math.max(0, i - ctxN)
              const to = Math.min(lines.length - 1, i + ctxN)
              hit.context = []
              for (let k = from; k <= to; k++) {
                if (k === i) continue
                hit.context.push({ line: k + 1, text: lines[k]! })
              }
            }
            hits.push(hit)
          }
        }
      }
      return ok(hits)
    },
    findFiles: ({ pattern }) => {
      // 简化实现：通配符转正则，无通配符按子串匹配路径
      const hasWildcard = /[*?]/.test(pattern)
      const re = hasWildcard
        ? new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`)
        : null
      const hits = [...files.keys()]
        .filter((p) => {
          const name = p.split('/').pop() ?? p
          return re ? re.test(name) : p.toLowerCase().includes(pattern.toLowerCase())
        })
        .map((p) => ({
          path: p,
          name: p.split('/').pop() ?? p,
          type: 'file' as const,
          size: files.get(p)?.length ?? 0,
          mtime: 0,
        }))
      return ok(hits)
    },
    stat: ({ path }) => {
      const content = files.get(path)
      return ok({
        path,
        size: content?.length ?? 0,
        isDirectory: content === undefined,
        modifiedAt: 0,
      })
    },
    mkdir: ({ path }) => ok({ path }),
    watch: () => Promise.resolve(() => {}),
  }
}

/** 命令执行假实现 */
function createFakeShell(): DesktopShellAPI & { calls: string[] } {
  const calls: string[] = []
  return {
    calls,
    runCommand: ({ command }) => {
      calls.push(command)
      if (command.includes('fail')) {
        return Promise.resolve({
          ok: true as const,
          data: { stdout: '', stderr: 'boom', exitCode: 1, timedOut: false },
        })
      }
      return Promise.resolve({
        ok: true as const,
        data: { stdout: 'done', stderr: '', exitCode: 0, timedOut: false },
      })
    },
    openFolderDialog: () => Promise.resolve({ ok: true as const, data: '/tmp/project' }),
    pickAttachments: () => Promise.resolve({ ok: true as const, data: [] }),
    showItemInFolder: () => Promise.resolve({ ok: true as const, data: null }),
  }
}

const ROOT = '/tmp/project'
const CTX = { projectRoot: ROOT, signal: new AbortController().signal }

/**
 * 技能 API 假实现。
 *
 * 安装/卸载/已安装记录与 read_skill 无关，测试里给空实现即可——
 * 但要补齐接口，否则类型检查会拦住「只实现一半」。
 */
function createFakeSkills(
  overrides: Partial<DesktopSkillsAPI> = {},
): DesktopSkillsAPI {
  return {
    list: () => Promise.resolve({ ok: true as const, data: [] }),
    read: () => Promise.resolve({ ok: false as const, error: '未实现' }),
    install: () => Promise.resolve({ ok: false as const, error: '未实现' }),
    uninstall: () => Promise.resolve({ ok: false as const, error: '未实现' }),
    installed: () => Promise.resolve({ ok: true as const, data: [] }),
    ...overrides,
  }
}

describe('DesktopToolExecutor', () => {
  let fs: ReturnType<typeof createFakeFs>
  let shell: ReturnType<typeof createFakeShell>
  let executor: DesktopToolExecutor

  beforeEach(() => {
    fs = createFakeFs()
    shell = createFakeShell()
    executor = new DesktopToolExecutor({ fs, shell })
  })

  describe('read_file', () => {
    it('读取存在的文件', async () => {
      fs.files.set('a.ts', 'line1\nline2')

      const result = await executor.execute('read_file', { path: 'a.ts' }, CTX)

      expect(result.success).toBe(true)
      expect(result.output).toContain('line1')
      expect(result.output).toContain('共 2 行')
    })

    it('文件不存在时返回结构化错误', async () => {
      const result = await executor.execute('read_file', { path: 'missing.ts' }, CTX)

      expect(result.success).toBe(false)
      expect(result.errorCode).toBe('FILE_READ_FAILED')
    })

    it('缺少 path 参数时报错', async () => {
      const result = await executor.execute('read_file', {}, CTX)

      expect(result.success).toBe(false)
      expect(result.errorCode).toBe('TOOL_EXECUTION_FAILED')
      expect(result.output).toContain('path')
    })
  })

  describe('read_image', () => {
    it('返回图片附件而不是把 base64 塞进 output', async () => {
      fs.files.set('shot.png', 'BASE64DATA')

      const result = await executor.execute('read_image', { path: 'shot.png' }, CTX)

      expect(result.success).toBe(true)
      expect(result.images).toEqual([
        { mimeType: 'image/png', data: 'BASE64DATA', path: 'shot.png' },
      ])
      // output 只做说明，不能包含图片数据本身
      expect(result.output).toContain('shot.png')
      expect(result.output).not.toContain('BASE64DATA')
    })

    it('文件不存在时返回结构化错误', async () => {
      const result = await executor.execute('read_image', { path: 'missing.png' }, CTX)

      expect(result.success).toBe(false)
      expect(result.errorCode).toBe('IMAGE_READ_FAILED')
    })
  })

  describe('MCP 工具路由', () => {
    it('未注入 callMcpTool 时明确报不可用', async () => {
      const result = await executor.execute('mcp__1__search', {}, CTX)

      expect(result.success).toBe(false)
      expect(result.errorCode).toBe('TOOL_NOT_FOUND')
    })

    it('注入后转给 callMcpTool', async () => {
      const calls: Array<{ name: string; args: Record<string, unknown> }> = []
      const withMcp = new DesktopToolExecutor({
        fs,
        shell,
        callMcpTool: async (name, args) => {
          calls.push({ name, args })
          return { success: true, output: 'mcp 结果' }
        },
      })

      const result = await withMcp.execute('mcp__7__create_issue', { title: 'x' }, CTX)

      expect(result.output).toBe('mcp 结果')
      expect(calls).toEqual([{ name: 'mcp__7__create_issue', args: { title: 'x' } }])
    })

    it('非 mcp__ 前缀的未知工具不转给 MCP', async () => {
      const withMcp = new DesktopToolExecutor({
        fs,
        shell,
        callMcpTool: async () => ({ success: true, output: '不应被调用' }),
      })

      const result = await withMcp.execute('read_flie', { path: 'a' }, CTX)

      expect(result.success).toBe(false)
      expect(result.errorCode).toBe('TOOL_NOT_FOUND')
    })
  })

  describe('create_file', () => {
    it('创建新文件', async () => {
      const result = await executor.execute(
        'create_file',
        { path: 'new.ts', content: 'hello' },
        CTX,
      )

      expect(result.success).toBe(true)
      expect(fs.files.get('new.ts')).toBe('hello')
    })

    it('已存在且内容相同时视为成功', async () => {
      fs.files.set('a.ts', 'same')

      const result = await executor.execute('create_file', { path: 'a.ts', content: 'same' }, CTX)

      expect(result.success).toBe(true)
      expect(result.output).toContain('无需修改')
    })

    it('已存在且内容不同时拒绝覆盖', async () => {
      fs.files.set('a.ts', 'original')

      const result = await executor.execute('create_file', { path: 'a.ts', content: 'new' }, CTX)

      expect(result.success).toBe(false)
      expect(result.errorCode).toBe('FILE_EXISTS')
      expect(fs.files.get('a.ts')).toBe('original')
    })
  })

  describe('edit_file', () => {
    it('精确替换文本', async () => {
      fs.files.set('a.ts', 'const a = 1\nconst b = 2')

      const result = await executor.execute(
        'edit_file',
        { path: 'a.ts', old_text: 'const a = 1', new_text: 'const a = 100' },
        CTX,
      )

      expect(result.success).toBe(true)
      expect(fs.files.get('a.ts')).toBe('const a = 100\nconst b = 2')
    })

    it('old_text 不存在时返回错误', async () => {
      fs.files.set('a.ts', 'const a = 1')

      const result = await executor.execute(
        'edit_file',
        { path: 'a.ts', old_text: 'not-exist', new_text: 'x' },
        CTX,
      )

      expect(result.success).toBe(false)
      expect(result.errorCode).toBe('TEXT_NOT_FOUND')
    })

    it('old_text 出现多次时拒绝（防误改）', async () => {
      fs.files.set('a.ts', 'foo\nfoo\nfoo')

      const result = await executor.execute(
        'edit_file',
        { path: 'a.ts', old_text: 'foo', new_text: 'bar' },
        CTX,
      )

      expect(result.success).toBe(false)
      expect(result.errorCode).toBe('TEXT_AMBIGUOUS')
      // 文件未被修改
      expect(fs.files.get('a.ts')).toBe('foo\nfoo\nfoo')
    })

    it('允许替换为空字符串（删除片段）', async () => {
      fs.files.set('a.ts', 'keep\nremove-me\nkeep')

      const result = await executor.execute(
        'edit_file',
        { path: 'a.ts', old_text: '\nremove-me', new_text: '' },
        CTX,
      )

      expect(result.success).toBe(true)
      expect(fs.files.get('a.ts')).toBe('keep\nkeep')
    })
  })

  describe('list_directory', () => {
    it('列出目录内容', async () => {
      fs.files.set('src/a.ts', 'x')
      fs.files.set('src/b.ts', 'y')

      const result = await executor.execute('list_directory', { path: 'src' }, CTX)

      expect(result.success).toBe(true)
      expect(result.output).toContain('a.ts')
      expect(result.output).toContain('b.ts')
    })
  })

  describe('search', () => {
    /*
     * search_files 的语义是「按文件名找文件」，不是「搜文件内容」。
     * 这两条测试对应的是修正后的行为：内容检索归 search_codebase。
     */
    it('search_files 按文件名匹配', async () => {
      fs.files.set('src/Button.tsx', 'export const Button = 1')
      fs.files.set('src/Card.tsx', 'export const Card = 1')

      const result = await executor.execute('search_files', { pattern: 'Button*' }, CTX)

      expect(result.success).toBe(true)
      expect(result.output).toContain('src/Button.tsx')
      expect(result.output).not.toContain('Card.tsx')
    })

    it('search_files 无通配符时按路径子串匹配', async () => {
      fs.files.set('src/hooks/useChatStore.ts', 'export {}')

      const result = await executor.execute('search_files', { pattern: 'useChatStore' }, CTX)

      expect(result.success).toBe(true)
      expect(result.output).toContain('src/hooks/useChatStore.ts')
    })

    it('search_files 无匹配时返回提示', async () => {
      fs.files.set('a.ts', 'nothing')

      const result = await executor.execute('search_files', { pattern: 'zzz' }, CTX)

      expect(result.success).toBe(true)
      expect(result.output).toContain('未找到')
    })

    it('search_codebase 按内容检索', async () => {
      fs.files.set('a.ts', 'const needle = 1')
      fs.files.set('b.ts', 'nothing here')

      const result = await executor.execute('search_codebase', { query: 'needle' }, CTX)

      expect(result.success).toBe(true)
      expect(result.output).toContain('a.ts:1')
    })

    it('search_codebase 返回上下文行', async () => {
      fs.files.set('a.ts', 'line1\nline2\nneedle\nline4\nline5')

      const result = await executor.execute(
        'search_codebase',
        { query: 'needle', context_lines: 1 },
        CTX,
      )

      expect(result.success).toBe(true)
      expect(result.output).toContain('line2')
      expect(result.output).toContain('line4')
    })
  })

  describe('run_command', () => {
    it('成功执行命令', async () => {
      const result = await executor.execute('run_command', { command: 'ls' }, CTX)

      expect(result.success).toBe(true)
      expect(result.output).toContain('done')
      expect(shell.calls).toContain('ls')
    })

    it('非零退出码视为失败', async () => {
      const result = await executor.execute('run_command', { command: 'fail-cmd' }, CTX)

      expect(result.success).toBe(false)
      expect(result.errorCode).toBe('COMMAND_EXIT_NONZERO')
    })

    it('拒绝含 .. 的工作目录', async () => {
      const result = await executor.execute(
        'run_command',
        { command: 'ls', cwd: '../outside' },
        CTX,
      )

      expect(result.success).toBe(false)
      expect(result.errorCode).toBe('PATH_ESCAPE')
    })

    it('缺少 command 时返回参数错误', async () => {
      const result = await executor.execute('run_command', {}, CTX)

      expect(result.success).toBe(false)
      expect(result.errorCode).toBe('TOOL_ARGUMENT_INVALID')
    })
  })

  describe('run_command 的 background 参数', () => {
    it('background=true 进终端并立即返回，不阻塞等待', async () => {
      const calls: Array<{ command: string; cwd: string }> = []
      const withTerminal = new DesktopToolExecutor({
        fs,
        shell,
        runInTerminal: (command, cwd) => {
          calls.push({ command, cwd })
          return 'term-1'
        },
      })

      const result = await withTerminal.execute(
        'run_command',
        { command: 'pnpm dev', background: true },
        CTX,
      )

      expect(result.success).toBe(true)
      expect(result.output).toContain('已在终端中后台启动')
      expect(result.meta?.tabId).toBe('term-1')
      // 关键：进了终端，没走阻塞的 shell.runCommand
      expect(calls).toEqual([{ command: 'pnpm dev', cwd: CTX.projectRoot }])
      expect(shell.calls).not.toContain('pnpm dev')
    })

    it('不传 background 时走阻塞执行并返回输出', async () => {
      const calls: string[] = []
      const withTerminal = new DesktopToolExecutor({
        fs,
        shell,
        runInTerminal: (command) => {
          calls.push(command)
          return 'term-1'
        },
      })

      const result = await withTerminal.execute('run_command', { command: 'ls' }, CTX)

      expect(result.success).toBe(true)
      expect(result.output).toContain('done')
      // 没进终端，走的是 shell
      expect(calls).toEqual([])
      expect(shell.calls).toContain('ls')
    })

    it('background=false 与不传等价，走阻塞执行', async () => {
      const withTerminal = new DesktopToolExecutor({
        fs,
        shell,
        runInTerminal: () => 'term-1',
      })

      const result = await withTerminal.execute(
        'run_command',
        { command: 'npm run build', background: false },
        CTX,
      )

      expect(result.success).toBe(true)
      expect(shell.calls).toContain('npm run build')
    })

    it('background=true 但终端不可用时明确报错', async () => {
      const result = await executor.execute(
        'run_command',
        { command: 'pnpm dev', background: true },
        CTX,
      )

      expect(result.success).toBe(false)
      expect(result.errorCode).toBe('BACKGROUND_UNAVAILABLE')
      // 不能悄悄降级成阻塞执行——那会让 dev server 卡满超时
      expect(shell.calls).not.toContain('pnpm dev')
    })
  })

  describe('未实现的工具', () => {
    it('返回 TOOL_NOT_FOUND', async () => {
      const result = await executor.execute('git_commit', { message: 'x' }, CTX)

      expect(result.success).toBe(false)
      expect(result.errorCode).toBe('TOOL_NOT_FOUND')
    })
  })

  describe('delete_file', () => {
    it('删除文件', async () => {
      fs.files.set('a.ts', 'x')

      const result = await executor.execute('delete_file', { path: 'a.ts' }, CTX)

      expect(result.success).toBe(true)
      expect(fs.files.has('a.ts')).toBe(false)
    })
  })

  describe('read_skill', () => {
    it('未注入 skills 时明确报不可用', async () => {
      const result = await executor.execute('read_skill', { name: 'demo' }, CTX)

      expect(result.success).toBe(false)
      expect(result.errorCode).toBe('TOOL_NOT_AVAILABLE')
    })

    it('注入后返回正文与参考文档清单', async () => {
      const executorWithSkills = new DesktopToolExecutor({
        fs,
        shell,
        skills: createFakeSkills({
          read: () =>
            Promise.resolve({
              ok: true as const,
              data: {
                name: 'demo',
                description: '演示',
                source: 'project' as const,
                file: 'SKILL.md',
                content: '# 演示\n步骤一',
                docs: ['references/api.md'],
                truncated: false,
              },
            }),
        }),
      })

      const result = await executorWithSkills.execute('read_skill', { name: 'demo' }, CTX)

      expect(result.success).toBe(true)
      expect(result.output).toContain('# 演示')
      expect(result.output).toContain('references/api.md')
    })

    it('缺少 name 参数时报参数错误', async () => {
      const executorWithSkills = new DesktopToolExecutor({
        fs,
        shell,
        skills: createFakeSkills({
          read: () => Promise.resolve({ ok: false as const, error: '不该被调用' }),
        }),
      })

      const result = await executorWithSkills.execute('read_skill', {}, CTX)

      expect(result.success).toBe(false)
      expect(result.errorCode).toBe('TOOL_ARGUMENT_INVALID')
    })
  })
})
