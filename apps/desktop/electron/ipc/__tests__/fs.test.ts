/**
 * 文件系统服务测试。
 *
 * 重点：路径逃逸防护（安全红线）。
 */

import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
  PathEscapeError,
  exists,
  list,
  readFile,
  remove,
  rename,
  resolveInRoot,
  search,
  stat,
  writeFile,
} from '../fs.js'

let root: string
let outside: string

beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'zhiyao-fs-root-'))
  outside = await fs.mkdtemp(path.join(os.tmpdir(), 'zhiyao-fs-outside-'))

  // 准备测试文件
  await fs.writeFile(path.join(root, 'hello.txt'), 'line1\nline2\nline3\n', 'utf-8')
  await fs.mkdir(path.join(root, 'src'), { recursive: true })
  await fs.writeFile(path.join(root, 'src', 'a.ts'), 'const a = 1\nexport default a\n', 'utf-8')
  await fs.writeFile(path.join(outside, 'secret.txt'), 'TOP SECRET', 'utf-8')
})

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true })
  await fs.rm(outside, { recursive: true, force: true })
})

describe('resolveInRoot — 路径逃逸防护', () => {
  it('允许根目录内的普通路径', () => {
    const result = resolveInRoot(root, 'src/a.ts')
    expect(result).toBe(path.resolve(root, 'src/a.ts'))
  })

  it('允许空路径（指向根目录）', () => {
    expect(resolveInRoot(root, '')).toBe(path.resolve(root))
  })

  it('拒绝 ../ 逃逸', () => {
    expect(() => resolveInRoot(root, '../secret.txt')).toThrow(PathEscapeError)
    expect(() => resolveInRoot(root, '../../etc/passwd')).toThrow(PathEscapeError)
  })

  it('拒绝深层 ../ 逃逸', () => {
    expect(() => resolveInRoot(root, 'src/../../../etc/passwd')).toThrow(PathEscapeError)
  })

  it('拒绝绝对路径', () => {
    expect(() => resolveInRoot(root, '/etc/passwd')).toThrow(PathEscapeError)
  })

  it('拒绝 Windows 盘符路径', () => {
    expect(() => resolveInRoot(root, 'C:\\Windows\\System32')).toThrow(PathEscapeError)
    expect(() => resolveInRoot(root, 'D:/data')).toThrow(PathEscapeError)
  })

  it('拒绝 UNC 路径', () => {
    expect(() => resolveInRoot(root, '\\\\server\\share')).toThrow(PathEscapeError)
  })

  it('拒绝未指定根目录', () => {
    expect(() => resolveInRoot('', 'a.txt')).toThrow(PathEscapeError)
  })

  it('允许看似逃逸但归一化后仍在根内的路径', () => {
    // src/../hello.txt → hello.txt，合法
    expect(resolveInRoot(root, 'src/../hello.txt')).toBe(path.resolve(root, 'hello.txt'))
  })
})

describe('readFile', () => {
  it('读取完整文件', async () => {
    const result = await readFile({ root, path: 'hello.txt' })
    expect(result.content).toBe('line1\nline2\nline3\n')
    expect(result.totalLines).toBe(4) // 末尾换行产生空行
    expect(result.offset).toBe(0)
  })

  it('支持 offset / limit 分段读取', async () => {
    const result = await readFile({ root, path: 'hello.txt', offset: 1, limit: 2 })
    expect(result.content).toBe('line2\nline3')
    expect(result.offset).toBe(1)
    expect(result.totalLines).toBe(4)
  })

  it('拒绝读取目录', async () => {
    await expect(readFile({ root, path: 'src' })).rejects.toThrow('目录')
  })

  it('拒绝读取根目录外的文件', async () => {
    await expect(readFile({ root, path: '../secret.txt' })).rejects.toThrow(PathEscapeError)
  })

  it('文件不存在时报错', async () => {
    await expect(readFile({ root, path: 'missing.txt' })).rejects.toThrow()
  })
})

describe('writeFile', () => {
  it('写入文件并自动创建父目录', async () => {
    const result = await writeFile({
      root,
      path: 'nested/deep/new.txt',
      content: 'hello',
    })

    expect(result.path).toBe('nested/deep/new.txt')
    expect(result.bytes).toBe(5)

    const onDisk = await fs.readFile(path.join(root, 'nested/deep/new.txt'), 'utf-8')
    expect(onDisk).toBe('hello')
  })

  it('拒绝写入根目录外', async () => {
    await expect(
      writeFile({ root, path: '../evil.txt', content: 'x' }),
    ).rejects.toThrow(PathEscapeError)
  })
})

describe('exists', () => {
  it('存在的文件返回 true', async () => {
    expect(await exists(root, 'hello.txt')).toBe(true)
  })

  it('不存在的文件返回 false', async () => {
    expect(await exists(root, 'nope.txt')).toBe(false)
  })
})

describe('list', () => {
  it('列出目录，目录在前', async () => {
    const entries = await list(root, '')
    const names = entries.map((e) => e.name)

    expect(names).toContain('src')
    expect(names).toContain('hello.txt')

    // 第一个应是目录
    expect(entries[0]?.type).toBe('dir')
  })

  it('返回相对路径', async () => {
    const entries = await list(root, 'src')
    const aTs = entries.find((e) => e.name === 'a.ts')
    expect(aTs?.path).toBe('src/a.ts')
  })

  it('拒绝列根目录外', async () => {
    await expect(list(root, '..')).rejects.toThrow(PathEscapeError)
  })
})

describe('remove', () => {
  it('删除文件', async () => {
    await writeFile({ root, path: 'temp.txt', content: 'x' })
    await remove(root, 'temp.txt')
    expect(await exists(root, 'temp.txt')).toBe(false)
  })

  it('拒绝删除非空目录', async () => {
    await expect(remove(root, 'src')).rejects.toThrow('目录非空')
  })

  it('拒绝删除根目录', async () => {
    await expect(remove(root, '')).rejects.toThrow(PathEscapeError)
  })
})

describe('rename', () => {
  it('重命名文件', async () => {
    await writeFile({ root, path: 'old.txt', content: 'data' })
    const result = await rename({ root, from: 'old.txt', to: 'new.txt' })

    expect(result.path).toBe('new.txt')
    expect(await exists(root, 'old.txt')).toBe(false)
    expect(await exists(root, 'new.txt')).toBe(true)
  })

  it('拒绝跨根目录移动', async () => {
    await writeFile({ root, path: 'a.txt', content: 'x' })
    await expect(rename({ root, from: 'a.txt', to: '../escaped.txt' })).rejects.toThrow(
      PathEscapeError,
    )
  })
})

describe('stat', () => {
  it('返回文件元信息', async () => {
    const info = await stat(root, 'hello.txt')
    expect(info.isDirectory).toBe(false)
    expect(info.size).toBeGreaterThan(0)
    expect(info.path).toBe('hello.txt')
  })

  it('识别目录', async () => {
    const info = await stat(root, 'src')
    expect(info.isDirectory).toBe(true)
  })
})

describe('search', () => {
  it('按关键字搜索并返回行号', async () => {
    const hits = await search({ root, query: 'line2' })
    expect(hits.length).toBeGreaterThan(0)
    expect(hits[0]?.path).toBe('hello.txt')
    expect(hits[0]?.line).toBe(2)
  })

  it('支持 glob 过滤', async () => {
    const hits = await search({ root, query: 'const', glob: '*.ts' })
    expect(hits.every((h) => h.path.endsWith('.ts'))).toBe(true)
    expect(hits.length).toBeGreaterThan(0)
  })

  it('支持正则搜索', async () => {
    const hits = await search({ root, query: '/line[0-9]/' })
    expect(hits.length).toBeGreaterThanOrEqual(3)
  })

  it('尊重 limit 上限', async () => {
    const hits = await search({ root, query: 'line', limit: 1 })
    expect(hits).toHaveLength(1)
  })

  it('跳过 node_modules 等目录', async () => {
    await fs.mkdir(path.join(root, 'node_modules', 'pkg'), { recursive: true })
    await fs.writeFile(
      path.join(root, 'node_modules', 'pkg', 'index.js'),
      'const needle = 1',
      'utf-8',
    )

    const hits = await search({ root, query: 'needle' })
    expect(hits.every((h) => !h.path.includes('node_modules'))).toBe(true)
  })

  it('拒绝搜索根目录外', async () => {
    await expect(search({ root, query: 'x', path: '..' })).rejects.toThrow(PathEscapeError)
  })
})
