/**
 * 本地会话存储（主进程）。
 *
 * 对应 docs/02-架构设计.md §4.3 的「Agent 执行在本地」边界。
 *
 * 为什么由主进程而不是渲染层写：
 * 1. 渲染层只能写 localStorage（约 5MB 上限），单个会话的工具结果就可能超限
 * 2. 主进程能拿到 userData 目录，落盘路径稳定、不受浏览器存储配额限制
 * 3. 写文件需要「临时文件 + rename」的原子替换，渲染层做不到
 *
 * 存储布局：
 *   <userData>/conversations/<key>.json
 * 每个会话一个文件——单会话损坏不会波及其他会话，也便于按会话删除。
 *
 * key 而不是数字 id：
 * - 平台模型会话有服务端 id，用 `s_<id>`
 * - BYOK（自定义模型直连）不经过服务端，用 `l_<时间戳>`
 * 统一用字符串 key，两类会话才能共用同一套本地存储。
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'

import { app } from 'electron'

import type { StoredConversation, StoredChatMessage } from '../../shared/ipc.js'

/** 会话文件目录 */
function conversationsDir(): string {
  return path.join(app.getPath('userData'), 'conversations')
}

/** 会话文件路径 */
function conversationFile(key: string): string {
  return path.join(conversationsDir(), `${key}.json`)
}

/**
 * 校验 key 合法。
 *
 * 必须是 `s_数字` 或 `l_数字`，既防止路径穿越（`../`），
 * 也避免把任意文件名当会话读取。
 */
function assertValidKey(key: string): void {
  if (!/^[sl]_\d+$/.test(key)) {
    throw new Error(`非法的会话 key: ${key}`)
  }
}

/** 校验并归一化单条消息 */
function normalizeMessage(raw: unknown): StoredChatMessage | null {
  if (!raw || typeof raw !== 'object') return null
  const item = raw as Record<string, unknown>
  const role = item.role
  if (role !== 'system' && role !== 'user' && role !== 'assistant' && role !== 'tool') {
    return null
  }

  const content = typeof item.content === 'string' ? item.content : null
  const toolCalls = item.tool_calls
  const toolCallId = typeof item.tool_call_id === 'string' ? item.tool_call_id : null

  // 空消息（无正文、无工具调用、非工具结果）对回放没有意义
  if (!content && !toolCalls && !toolCallId) return null

  const msg: StoredChatMessage = { role, content }
  if (toolCalls) msg.tool_calls = toolCalls
  if (toolCallId) msg.tool_call_id = toolCallId
  return msg
}

/** 读取会话；文件不存在返回 null */
export async function loadConversation(key: string): Promise<StoredConversation | null> {
  assertValidKey(key)
  try {
    const text = await fs.readFile(conversationFile(key), 'utf-8')
    const parsed = JSON.parse(text) as StoredConversation
    if (!Array.isArray(parsed.messages)) return null
    return {
      key,
      title: typeof parsed.title === 'string' ? parsed.title : '',
      messages: parsed.messages,
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0,
    }
  } catch (err) {
    // 文件不存在是正常情况（新会话），其他错误向上抛
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
}

/** 保存（覆盖）会话，返回写入字节数 */
export async function saveConversation(
  conversation: StoredConversation,
): Promise<{ key: string; bytes: number }> {
  assertValidKey(conversation.key)

  const messages = (Array.isArray(conversation.messages) ? conversation.messages : [])
    .map(normalizeMessage)
    .filter((m): m is StoredChatMessage => m !== null)

  const payload: StoredConversation = {
    key: conversation.key,
    title: typeof conversation.title === 'string' ? conversation.title.slice(0, 200) : '',
    messages,
    updatedAt: Date.now(),
  }
  const text = JSON.stringify(payload)

  await fs.mkdir(conversationsDir(), { recursive: true })

  /*
   * 原子写入：先写临时文件再 rename。
   *
   * 直接 writeFile 时若进程在写入中途退出，会留下半截 JSON，
   * 下次读取直接解析失败，整个会话历史就丢了。
   * rename 在同一分区上是原子操作，要么是旧内容，要么是新内容。
   *
   * 临时文件名带随机后缀：同一会话并发保存时，固定名会互相覆盖
   * 导致 rename 失败或写入对方的内容。
   */
  const target = conversationFile(conversation.key)
  const temp = `${target}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`
  try {
    await fs.writeFile(temp, text, 'utf-8')
    await fs.rename(temp, target)
  } catch (err) {
    // 失败时清理临时文件，避免目录里堆积垃圾
    await fs.unlink(temp).catch(() => undefined)
    throw err
  }

  return { key: conversation.key, bytes: Buffer.byteLength(text, 'utf-8') }
}

/** 删除会话记录；不存在视为成功（幂等） */
export async function deleteConversation(key: string): Promise<null> {
  assertValidKey(key)
  try {
    await fs.unlink(conversationFile(key))
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
  return null
}

/** 列出本地已存会话（按更新时间倒序） */
export async function listConversations(): Promise<
  Array<{ key: string; title: string; updatedAt: number; messageCount: number }>
> {
  let names: string[]
  try {
    names = await fs.readdir(conversationsDir())
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw err
  }

  const result: Array<{ key: string; title: string; updatedAt: number; messageCount: number }> = []
  for (const name of names) {
    // 跳过写入中的临时文件
    if (!name.endsWith('.json')) continue
    const key = name.slice(0, -5)
    if (!/^[sl]_\d+$/.test(key)) continue

    try {
      const text = await fs.readFile(path.join(conversationsDir(), name), 'utf-8')
      const parsed = JSON.parse(text) as StoredConversation
      result.push({
        key,
        title: typeof parsed.title === 'string' ? parsed.title : '',
        updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0,
        messageCount: Array.isArray(parsed.messages) ? parsed.messages.length : 0,
      })
    } catch {
      // 单个文件损坏不影响整体列表
    }
  }

  return result.sort((a, b) => b.updatedAt - a.updatedAt)
}
