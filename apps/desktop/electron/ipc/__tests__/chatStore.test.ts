/**
 * 本地会话存储测试。
 *
 * 重点：key 校验（路径穿越防护）、原子写入、损坏文件容错。
 *
 * electron 的 app.getPath 在测试环境不可用，这里 mock 成临时目录。
 */

import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

let userDataDir: string

vi.mock('electron', () => ({
  app: {
    getPath: () => userDataDir,
  },
}))

// mock 必须在 import 被测模块之前生效，因此动态导入
const loadModule = () => import('../chatStore.js')

beforeAll(async () => {
  userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zywork-chat-'))
})

afterAll(async () => {
  await fs.rm(userDataDir, { recursive: true, force: true })
})

beforeEach(async () => {
  await fs.rm(path.join(userDataDir, 'conversations'), { recursive: true, force: true })
})

describe('saveConversation / loadConversation', () => {
  it('保存后能原样读回', async () => {
    const { saveConversation, loadConversation } = await loadModule()

    await saveConversation({
      key: 'l_1700000000000',
      title: '测试会话',
      messages: [
        { role: 'user', content: '你好' },
        { role: 'assistant', content: '你好！' },
      ],
      updatedAt: 0,
    })

    const loaded = await loadConversation('l_1700000000000')
    expect(loaded).not.toBeNull()
    expect(loaded!.title).toBe('测试会话')
    expect(loaded!.messages).toHaveLength(2)
    // updatedAt 由保存时生成，不是调用方传入的 0
    expect(loaded!.updatedAt).toBeGreaterThan(0)
  })

  it('不存在的会话返回 null', async () => {
    const { loadConversation } = await loadModule()
    expect(await loadConversation('s_999')).toBeNull()
  })

  it('保留 tool_calls 与 tool_call_id', async () => {
    const { saveConversation, loadConversation } = await loadModule()

    await saveConversation({
      key: 's_1',
      title: '',
      messages: [
        { role: 'user', content: '读文件' },
        {
          role: 'assistant',
          content: null,
          tool_calls: { tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
        },
        { role: 'tool', content: '文件内容', tool_call_id: 'c1' },
      ],
      updatedAt: 0,
    })

    const loaded = await loadConversation('s_1')
    expect(loaded!.messages).toHaveLength(3)
    expect(loaded!.messages[1]!.tool_calls).toBeDefined()
    expect(loaded!.messages[2]!.tool_call_id).toBe('c1')
  })

  it('丢弃空消息', async () => {
    const { saveConversation, loadConversation } = await loadModule()

    await saveConversation({
      key: 's_2',
      title: '',
      messages: [
        { role: 'user', content: '有内容' },
        { role: 'assistant', content: '' },
      ],
      updatedAt: 0,
    })

    const loaded = await loadConversation('s_2')
    expect(loaded!.messages).toHaveLength(1)
  })
})

describe('key 校验（路径穿越防护）', () => {
  it('拒绝含路径分隔符的 key', async () => {
    const { saveConversation } = await loadModule()

    await expect(
      saveConversation({ key: '../../etc/passwd', title: '', messages: [], updatedAt: 0 }),
    ).rejects.toThrow(/非法/)
  })

  it('拒绝不符合 s_/l_ 前缀的 key', async () => {
    const { loadConversation } = await loadModule()

    await expect(loadConversation('abc')).rejects.toThrow(/非法/)
    await expect(loadConversation('s_abc')).rejects.toThrow(/非法/)
    await expect(loadConversation('s_1/../../x')).rejects.toThrow(/非法/)
  })

  it('接受合法 key 形态', async () => {
    const { loadConversation } = await loadModule()
    expect(await loadConversation('s_123')).toBeNull()
    expect(await loadConversation('l_1700000000000')).toBeNull()
  })
})

describe('deleteConversation', () => {
  it('删除后读不到，且重复删除不报错', async () => {
    const { saveConversation, loadConversation, deleteConversation } = await loadModule()

    await saveConversation({ key: 's_3', title: '', messages: [{ role: 'user', content: 'x' }], updatedAt: 0 })
    await deleteConversation('s_3')

    expect(await loadConversation('s_3')).toBeNull()
    // 幂等
    await expect(deleteConversation('s_3')).resolves.toBeNull()
  })
})

describe('listConversations', () => {
  it('列出所有会话并按更新时间倒序', async () => {
    const { saveConversation, listConversations } = await loadModule()

    await saveConversation({ key: 's_1', title: '旧', messages: [{ role: 'user', content: 'a' }], updatedAt: 0 })
    await new Promise((r) => setTimeout(r, 10))
    await saveConversation({ key: 'l_2', title: '新', messages: [{ role: 'user', content: 'b' }], updatedAt: 0 })

    const list = await listConversations()
    expect(list).toHaveLength(2)
    expect(list[0]!.key).toBe('l_2')
    expect(list[1]!.key).toBe('s_1')
  })

  it('目录不存在时返回空数组', async () => {
    const { listConversations } = await loadModule()
    expect(await listConversations()).toEqual([])
  })

  it('损坏的会话文件不影响其他条目', async () => {
    const { saveConversation, listConversations } = await loadModule()

    await saveConversation({ key: 's_1', title: '正常', messages: [{ role: 'user', content: 'a' }], updatedAt: 0 })

    // 手工写入一个坏文件
    await fs.mkdir(path.join(userDataDir, 'conversations'), { recursive: true })
    await fs.writeFile(path.join(userDataDir, 'conversations', 's_2.json'), '{broken', 'utf-8')

    const list = await listConversations()
    expect(list).toHaveLength(1)
    expect(list[0]!.key).toBe('s_1')
  })
})
