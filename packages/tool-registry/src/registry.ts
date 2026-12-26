/**
 * 工具注册表：聚合所有工具定义，提供查询与校验。
 */

import type { ToolDefinition } from '@zhiyao/protocol'

import { fileTools } from './definitions/file.js'
import { searchTools } from './definitions/search.js'
import { terminalTools } from './definitions/terminal.js'
import { gitTools } from './definitions/git.js'
import { webTools } from './definitions/web.js'
import { browserTools } from './definitions/browser.js'
import { interactionTools, agentTools } from './definitions/interaction.js'
import type { RiskLevel, ToolEntry, ToolMeta } from './types.js'

/** 全部工具（按域分组，便于维护与筛选） */
export const TOOL_GROUPS = {
  file: fileTools,
  search: searchTools,
  terminal: terminalTools,
  git: gitTools,
  web: webTools,
  browser: browserTools,
  interaction: interactionTools,
  agent: agentTools,
} as const

export type ToolGroupName = keyof typeof TOOL_GROUPS

/** 扁平化后的全部工具 */
export const ALL_TOOLS: ToolEntry[] = Object.values(TOOL_GROUPS).flat()

/** 工具总数（用于文档与测试断言） */
export const TOOL_COUNT = ALL_TOOLS.length

/** name → entry 索引 */
const toolIndex = new Map<string, ToolEntry>(ALL_TOOLS.map((t) => [t.definition.function.name, t]))

/** 按名称获取工具 */
export function getTool(name: string): ToolEntry | undefined {
  return toolIndex.get(name)
}

/** 判断工具是否存在 */
export function hasTool(name: string): boolean {
  return toolIndex.has(name)
}

/** 获取工具的元信息 */
export function getToolMeta(name: string): ToolMeta | undefined {
  return toolIndex.get(name)?.meta
}

/** 获取工具的风险等级（未知工具按 dangerous 处理，保守优先） */
export function getToolRisk(name: string): RiskLevel {
  return toolIndex.get(name)?.meta.risk ?? 'dangerous'
}

/**
 * 生成下发给模型的工具 schema 列表。
 *
 * @param allow 白名单（可选）。为空则返回全部。
 */
export function buildToolSchemas(allow?: readonly string[]): ToolDefinition[] {
  const source = allow && allow.length > 0 ? ALL_TOOLS.filter((t) => allow.includes(t.definition.function.name)) : ALL_TOOLS
  return source.map((t) => t.definition)
}

/**
 * 校验注册表完整性：名称唯一、必填字段齐全。
 *
 * 在测试中调用，防止定义出错。
 */
export function validateRegistry(): string[] {
  const errors: string[] = []
  const seen = new Set<string>()

  for (const entry of ALL_TOOLS) {
    const fn = entry.definition.function
    if (!fn.name) {
      errors.push('存在无名称的工具定义')
      continue
    }
    if (seen.has(fn.name)) {
      errors.push(`工具名称重复: ${fn.name}`)
    }
    seen.add(fn.name)

    if (!fn.description) {
      errors.push(`工具缺少描述: ${fn.name}`)
    }
    if (!entry.meta?.risk) {
      errors.push(`工具缺少风险等级: ${fn.name}`)
    }
  }

  return errors
}
