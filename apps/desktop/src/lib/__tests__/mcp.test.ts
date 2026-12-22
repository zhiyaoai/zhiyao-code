/**
 * MCP 工具名编解码测试。
 *
 * 这是 MCP 接入最容易出错的一环：工具名要在「服务器 id + 原始工具名」
 * 与「全局唯一名」之间无损往返，且不能把非法名字误判成 MCP 工具。
 */

import { describe, expect, it } from 'vitest'

import { parseMcpToolName } from '../mcp'

describe('parseMcpToolName', () => {
  it('解析合法的 MCP 工具名', () => {
    expect(parseMcpToolName('mcp__7__create_issue')).toEqual({
      serverId: 7,
      toolName: 'create_issue',
    })
  })

  it('工具名本身含下划线时保留完整名字', () => {
    expect(parseMcpToolName('mcp__3__list_pull_requests')).toEqual({
      serverId: 3,
      toolName: 'list_pull_requests',
    })
  })

  it('非 MCP 前缀返回 null', () => {
    expect(parseMcpToolName('read_file')).toBeNull()
    expect(parseMcpToolName('mcp_create')).toBeNull()
  })

  it('缺少工具名或 id 非法时返回 null', () => {
    expect(parseMcpToolName('mcp__7__')).toBeNull()
    expect(parseMcpToolName('mcp__abc__tool')).toBeNull()
    expect(parseMcpToolName('mcp____tool')).toBeNull()
  })
})
