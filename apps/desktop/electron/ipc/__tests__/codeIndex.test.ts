/**
 * 代码索引测试：符号抽取 + 分词 + BM25 检索。
 */

import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
  buildIndex,
  clearIndex,
  extractSymbols,
  findSymbol,
  getIndexStats,
  reindexFile,
  searchIndex,
  tokenize,
} from '../codeIndex.js'

let root: string

beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'zhiyao-index-'))

  await fs.mkdir(path.join(root, 'src'), { recursive: true })
  await fs.writeFile(
    path.join(root, 'src', 'auth.ts'),
    [
      'export interface AuthOptions {',
      '  secret: string',
      '}',
      '',
      'export class AuthService {',
      '  async login(username: string) {',
      '    return this.verifyToken(username)',
      '  }',
      '',
      '  private verifyToken(token: string) {',
      '    return token.length > 0',
      '  }',
      '}',
      '',
      'export function createAuthService(options: AuthOptions) {',
      '  return new AuthService()',
      '}',
    ].join('\n'),
    'utf-8',
  )

  await fs.writeFile(
    path.join(root, 'src', 'user.py'),
    [
      'class UserRepository:',
      '    def get_user_by_id(self, user_id):',
      '        return None',
      '',
      '    def list_users(self):',
      '        return []',
      '',
      'def build_repository():',
      '    return UserRepository()',
    ].join('\n'),
    'utf-8',
  )

  await fs.writeFile(
    path.join(root, 'README.md'),
    '# Zhiyao Code\n\n## 鉴权设计\n\n使用 JWT 令牌。\n',
    'utf-8',
  )

  // 应被忽略的目录
  await fs.mkdir(path.join(root, 'node_modules', 'pkg'), { recursive: true })
  await fs.writeFile(path.join(root, 'node_modules', 'pkg', 'x.ts'), 'export const hidden = 1\n', 'utf-8')
})

afterAll(async () => {
  clearIndex()
  await fs.rm(root, { recursive: true, force: true })
})

describe('extractSymbols', () => {
  it('抽取 TypeScript 的类、接口、函数与方法', () => {
    const code = [
      'export interface AuthOptions { secret: string }',
      'export class AuthService {',
      '  async login(name: string) { return name }',
      '}',
      'export function createAuthService() {}',
    ].join('\n')

    const symbols = extractSymbols(code, '.ts')
    const names = symbols.map((s) => s.name)

    expect(names).toContain('AuthOptions')
    expect(names).toContain('AuthService')
    expect(names).toContain('createAuthService')
    expect(symbols.find((s) => s.name === 'AuthService')?.kind).toBe('class')
    expect(symbols.find((s) => s.name === 'AuthOptions')?.kind).toBe('interface')
  })

  it('抽取 Python 的类与函数', () => {
    const code = ['class Repo:', '    def get(self):', '        pass', '', 'def build():', '    pass'].join('\n')
    const symbols = extractSymbols(code, '.py')
    const names = symbols.map((s) => s.name)

    expect(names).toContain('Repo')
    expect(names).toContain('get')
    expect(names).toContain('build')
  })

  it('抽取 Markdown 标题', () => {
    const symbols = extractSymbols('# 标题一\n正文\n## 标题二\n', '.md')
    expect(symbols.map((s) => s.name)).toEqual(['标题一', '标题二'])
    expect(symbols[0]?.kind).toBe('heading')
  })

  it('未支持的语言返回空数组', () => {
    expect(extractSymbols('anything', '.unknown')).toEqual([])
  })

  it('跳过注释行', () => {
    const symbols = extractSymbols('// function fake() {}\nfunction real() {}', '.ts')
    expect(symbols.map((s) => s.name)).toEqual(['real'])
  })
})

describe('tokenize', () => {
  it('拆分驼峰与下划线', () => {
    const tokens = tokenize('getUserById')
    expect(tokens).toContain('getuserbyid')
    expect(tokens).toContain('user')
    expect(tokens).toContain('id')
  })

  it('保留原词的小写形式', () => {
    expect(tokenize('AuthService')).toContain('authservice')
  })

  it('空字符串返回空数组', () => {
    expect(tokenize('')).toEqual([])
  })
})

describe('buildIndex / searchIndex', () => {
  it('构建索引并统计文件与符号', async () => {
    const stats = await buildIndex(root)
    expect(stats.files).toBeGreaterThanOrEqual(3)
    expect(stats.symbols).toBeGreaterThan(5)
  })

  it('忽略 node_modules', async () => {
    await buildIndex(root)
    const hits = await searchIndex(root, 'hidden')
    expect(hits.some((h) => h.path.includes('node_modules'))).toBe(false)
  })

  it('按符号名检索并返回定义行', async () => {
    await buildIndex(root)
    const hits = await searchIndex(root, 'AuthService')
    expect(hits.length).toBeGreaterThan(0)
    const top = hits[0]
    expect(top?.path).toBe('src/auth.ts')
    expect(top?.symbol?.name).toBe('AuthService')
    expect(top?.line).toBeGreaterThan(0)
  })

  it('支持模糊词检索（驼峰拆分）', async () => {
    await buildIndex(root)
    const hits = await searchIndex(root, 'repository')
    expect(hits.some((h) => h.path === 'src/user.py')).toBe(true)
  })

  it('中文标题可检索', async () => {
    await buildIndex(root)
    const hits = await searchIndex(root, '鉴权')
    expect(hits.some((h) => h.path === 'README.md')).toBe(true)
  })

  it('无匹配时返回空数组', async () => {
    await buildIndex(root)
    const hits = await searchIndex(root, 'zzzz-not-exist-zzzz')
    expect(hits).toEqual([])
  })

  it('空查询返回空数组', async () => {
    await buildIndex(root)
    expect(await searchIndex(root, '')).toEqual([])
  })

  it('limit 生效', async () => {
    await buildIndex(root)
    const hits = await searchIndex(root, 'function class def', 2)
    expect(hits.length).toBeLessThanOrEqual(2)
  })
})

describe('findSymbol', () => {
  it('精确查找符号定义', async () => {
    await buildIndex(root)
    const found = findSymbol(root, 'AuthService')
    expect(found.some((f) => f.path === 'src/auth.ts' && f.symbol.kind === 'class')).toBe(true)
  })

  it('大小写不敏感', async () => {
    await buildIndex(root)
    const found = findSymbol(root, 'authservice')
    expect(found.length).toBeGreaterThan(0)
  })

  it('不存在的符号返回空数组', async () => {
    await buildIndex(root)
    expect(findSymbol(root, 'NotExistSymbol')).toEqual([])
  })
})

describe('reindexFile / getIndexStats / clearIndex', () => {
  it('单文件增量更新后新符号可检索', async () => {
    await buildIndex(root)
    await fs.writeFile(
      path.join(root, 'src', 'newmod.ts'),
      'export function brandNewFunction() {}\n',
      'utf-8',
    )
    await reindexFile(root, 'src/newmod.ts')

    const hits = await searchIndex(root, 'brandNewFunction')
    expect(hits.some((h) => h.path === 'src/newmod.ts')).toBe(true)
  })

  it('getIndexStats 返回统计信息', async () => {
    await buildIndex(root)
    const stats = getIndexStats(root)
    expect(stats).not.toBeNull()
    expect(stats?.files).toBeGreaterThan(0)
  })

  it('未构建的项目返回 null', () => {
    expect(getIndexStats(path.join(root, 'no-such-project'))).toBeNull()
  })

  it('clearIndex 后检索为空', async () => {
    await buildIndex(root)
    clearIndex(root)
    expect(await searchIndex(root, 'AuthService')).toEqual([])
  })
})
