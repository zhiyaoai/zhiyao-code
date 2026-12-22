import { describe, expect, it } from 'vitest'

import type { DesktopFsAPI, FsDirEntry } from '../../../shared/ipc.js'
import { buildProjectContext } from '../projectContext'

/** 构造一个只支持 list / readFile 的假文件系统 */
function createFakeFs(tree: Record<string, string[]>, files: Record<string, string>): DesktopFsAPI {
  const ok = <T>(data: T) => Promise.resolve({ ok: true as const, data })

  const toEntries = (dirPath: string): FsDirEntry[] => {
    const names = tree[dirPath] ?? []
    return names.map((name) => {
      const childPath = dirPath ? `${dirPath}/${name}` : name
      const isDir = Array.isArray(tree[childPath])
      return {
        name,
        path: childPath,
        type: isDir ? ('dir' as const) : ('file' as const),
        size: isDir ? 0 : (files[childPath]?.length ?? 0),
      }
    })
  }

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
    exists: ({ path }) => ok(path in files || path in tree),
    list: ({ path }) => ok(toEntries(path)),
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

describe('buildProjectContext', () => {
  it('生成顶层结构，跳过 node_modules', async () => {
    const fs = createFakeFs(
      {
        '': ['src', 'node_modules', 'package.json', 'README.md'],
        src: ['index.ts', 'utils.ts'],
      },
      { 'package.json': '{}', 'README.md': '# demo' },
    )

    const ctx = await buildProjectContext({ projectRoot: '/proj', fs })

    expect(ctx.hasStructure).toBe(true)
    expect(ctx.text).toContain('src/')
    expect(ctx.text).toContain('package.json')
    // node_modules 不该出现
    expect(ctx.text).not.toContain('node_modules')
  })

  it('展开 src 这类源码目录的一层子项', async () => {
    const fs = createFakeFs(
      {
        '': ['src'],
        src: ['components', 'index.ts'],
        'src/components': [],
      },
      {},
    )

    const ctx = await buildProjectContext({ projectRoot: '/proj', fs })

    expect(ctx.text).toContain('components/')
    expect(ctx.text).toContain('index.ts')
  })

  it('读取 AGENTS.md 作为项目规则', async () => {
    const fs = createFakeFs(
      { '': ['AGENTS.md', 'src'], src: [] },
      { 'AGENTS.md': '所有函数必须写 JSDoc。' },
    )

    const ctx = await buildProjectContext({ projectRoot: '/proj', fs })

    expect(ctx.hasRules).toBe(true)
    expect(ctx.text).toContain('项目规则')
    expect(ctx.text).toContain('AGENTS.md')
    expect(ctx.text).toContain('JSDoc')
  })

  it('AGENTS.md 优先于 .cursorrules', async () => {
    const fs = createFakeFs(
      { '': ['AGENTS.md', '.cursorrules'], },
      { 'AGENTS.md': '规则来自 AGENTS', '.cursorrules': '规则来自 cursor' },
    )

    const ctx = await buildProjectContext({ projectRoot: '/proj', fs })

    expect(ctx.text).toContain('规则来自 AGENTS')
    expect(ctx.text).not.toContain('规则来自 cursor')
  })

  it('规则超预算时截断', async () => {
    const longRule = 'x'.repeat(5000)
    const fs = createFakeFs({ '': ['AGENTS.md'] }, { 'AGENTS.md': longRule })

    const ctx = await buildProjectContext({ projectRoot: '/proj', fs, rulesBudget: 100 })

    expect(ctx.text).toContain('规则已截断')
    expect(ctx.text.length).toBeLessThan(2000)
  })

  it('空项目返回空上下文而不报错', async () => {
    const fs = createFakeFs({ '': [] }, {})

    const ctx = await buildProjectContext({ projectRoot: '/proj', fs })

    expect(ctx.hasStructure).toBe(false)
    expect(ctx.hasRules).toBe(false)
    expect(ctx.text).toBe('')
  })

  it('结构超预算时截断', async () => {
    // 造 50 个目录，必然超预算
    const names = Array.from({ length: 50 }, (_, i) => `dir${i}`)
    const fs = createFakeFs({ '': names }, {})

    const ctx = await buildProjectContext({ projectRoot: '/proj', fs, structureBudget: 100 })

    expect(ctx.text).toContain('结构已截断')
  })
})
