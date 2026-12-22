import { describe, expect, it } from 'vitest'

import {
  ALL_TOOLS,
  TOOL_COUNT,
  buildToolSchemas,
  getTool,
  getToolRisk,
  hasTool,
  validateRegistry,
} from '../registry.js'

describe('tool registry', () => {
  it('注册表无错误', () => {
    expect(validateRegistry()).toEqual([])
  })

  it('工具数量符合预期（含文件/搜索/终端/Git/联网/浏览器/交互/Agent）', () => {
    expect(TOOL_COUNT).toBeGreaterThanOrEqual(30)
    expect(TOOL_COUNT).toBeLessThan(60)
  })

  it('按名称能查到工具', () => {
    expect(hasTool('read_file')).toBe(true)
    expect(getTool('read_file')?.meta.risk).toBe('safe')
    expect(hasTool('不存在的工具')).toBe(false)
  })

  it('未知工具的风险等级为 dangerous（保守优先）', () => {
    expect(getToolRisk('不存在的工具')).toBe('dangerous')
    expect(getToolRisk('delete_file')).toBe('dangerous')
  })

  it('白名单过滤生效', () => {
    const schemas = buildToolSchemas(['read_file', 'list_directory'])
    expect(schemas).toHaveLength(2)
    expect(schemas.map((s) => s.function.name)).toEqual(['read_file', 'list_directory'])
  })

  it('不传白名单返回全部', () => {
    expect(buildToolSchemas()).toHaveLength(TOOL_COUNT)
    expect(buildToolSchemas([])).toHaveLength(TOOL_COUNT)
  })

  it('每个工具都有完整的 function schema', () => {
    for (const entry of ALL_TOOLS) {
      const fn = entry.definition.function
      expect(entry.definition.type).toBe('function')
      expect(fn.name).toBeTruthy()
      expect(fn.description).toBeTruthy()
      expect(fn.parameters).toHaveProperty('type', 'object')
    }
  })
})

describe('浏览器工具', () => {
  /** 浏览器工具全集（与 desktop 白名单保持一致） */
  const BROWSER_TOOLS = [
    'browser_navigate',
    'browser_navigate_back',
    'browser_snapshot',
    'browser_read_page',
    'browser_console_messages',
    'browser_network_requests',
    'browser_click',
    'browser_type',
    'browser_fill_form',
    'browser_select_option',
    'browser_hover',
    'browser_scroll',
    'browser_press_key',
    'browser_wait_for',
    'browser_evaluate',
    'browser_get_attribute',
    'browser_handle_dialog',
    'browser_upload_file',
    'browser_take_screenshot',
    'browser_tabs',
  ]

  it('20 个浏览器工具全部注册', () => {
    for (const name of BROWSER_TOOLS) {
      expect(hasTool(name), `缺少工具：${name}`).toBe(true)
    }
  })

  it('浏览器工具风险等级均为 safe（操作的是应用内嵌页面）', () => {
    for (const name of BROWSER_TOOLS) {
      expect(getToolRisk(name), `${name} 应为 safe`).toBe('safe')
    }
  })

  it('必填参数声明正确', () => {
    // 缺了这些参数工具无法工作，schema 必须标为 required
    const requiredMap: Record<string, string[]> = {
      browser_navigate: ['url'],
      browser_click: ['index'],
      browser_type: ['index', 'text'],
      browser_fill_form: ['fields'],
      browser_select_option: ['index', 'values'],
      browser_hover: ['index'],
      browser_press_key: ['key'],
      browser_evaluate: ['script'],
      browser_get_attribute: ['index', 'name'],
      browser_handle_dialog: ['accept'],
      browser_upload_file: ['index', 'path'],
      browser_tabs: ['action'],
    }
    for (const [name, required] of Object.entries(requiredMap)) {
      const params = getTool(name)?.definition.function.parameters as {
        required?: string[]
      }
      expect(params.required, `${name} 的 required 声明`).toEqual(required)
    }
  })

  it('不再提供与 snapshot 冗余的单字段查询工具', () => {
    // 这些信息 snapshot 已直接返回，独立工具只会增加往返
    for (const name of [
      'browser_is_checked',
      'browser_is_enabled',
      'browser_is_visible',
      'browser_get_input_value',
      'browser_get_bounding_box',
    ]) {
      expect(hasTool(name), `${name} 不应存在`).toBe(false)
    }
  })
})
