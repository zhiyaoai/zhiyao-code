/**
 * 参数路径写入器的安全测试（与后端 app/utils/params.py 同规则）。
 *
 * 重点覆盖自定义字段名最容易出的四类问题：
 * 1. 原型污染（__proto__ / prototype / constructor）
 * 2. 注入字符（引号、空格、$、括号）
 * 3. 超深 / 超长路径
 * 4. 值类型越界（嵌套对象覆盖请求结构）
 */

import { describe, expect, it } from 'vitest'

import {
  InvalidParamPathError,
  coerceValue,
  setBodyParam,
  validateParamPath,
} from '../paramPath'

describe('validateParamPath', () => {
  it('单段与多段合法路径', () => {
    expect(validateParamPath('reasoning_effort')).toEqual(['reasoning_effort'])
    expect(validateParamPath('generationConfig.thinkingConfig.thinkingBudget')).toEqual([
      'generationConfig',
      'thinkingConfig',
      'thinkingBudget',
    ])
  })

  it('拒绝原型污染保留字', () => {
    for (const bad of ['__proto__', 'prototype', 'constructor', 'a.__proto__.b']) {
      expect(() => validateParamPath(bad)).toThrow(InvalidParamPathError)
    }
  })

  it('拒绝注入字符', () => {
    for (const bad of [
      'a"; DROP TABLE users;--',
      'a b',
      'a$b',
      'a[b]',
      'a-b',
      '1abc',
      'a..b',
      '.a',
      'a.',
    ]) {
      expect(() => validateParamPath(bad)).toThrow(InvalidParamPathError)
    }
  })

  it('拒绝超深与超长路径', () => {
    expect(() => validateParamPath('a.b.c.d.e')).toThrow(InvalidParamPathError)
    expect(() => validateParamPath('a'.repeat(201))).toThrow(InvalidParamPathError)
  })

  it('拒绝空路径', () => {
    for (const bad of ['', '   ']) {
      expect(() => validateParamPath(bad)).toThrow(InvalidParamPathError)
    }
  })
})

describe('setBodyParam', () => {
  it('单段写入', () => {
    const body: Record<string, unknown> = {}
    setBodyParam(body, 'reasoning_effort', 'high')
    expect(body).toEqual({ reasoning_effort: 'high' })
  })

  it('多段写入自动建中间层', () => {
    const body: Record<string, unknown> = {}
    setBodyParam(body, 'generationConfig.thinkingConfig.thinkingBudget', 1024)
    expect(body).toEqual({
      generationConfig: { thinkingConfig: { thinkingBudget: 1024 } },
    })
  })

  it('不破坏已有同级字段', () => {
    const body: Record<string, unknown> = {
      model: 'm',
      generationConfig: { temperature: 0.7 },
    }
    setBodyParam(body, 'generationConfig.thinkingConfig.thinkingBudget', 2048)
    expect(body.model).toBe('m')
    expect((body.generationConfig as Record<string, unknown>).temperature).toBe(0.7)
  })

  it('中间层被标量占用时报错', () => {
    const body: Record<string, unknown> = { system: '你是助手' }
    expect(() => setBodyParam(body, 'system.thinking', 'high')).toThrow(InvalidParamPathError)
  })

  it('拒绝嵌套对象值', () => {
    const body: Record<string, unknown> = {}
    expect(() =>
      // 故意绕过类型检查，验证运行时防御
      setBodyParam(body, 'reasoning', { effort: 'high' } as unknown as string),
    ).toThrow(InvalidParamPathError)
  })

  it('原型污染不生效', () => {
    const body: Record<string, unknown> = {}
    expect(() => setBodyParam(body, '__proto__.polluted', 'yes')).toThrow(InvalidParamPathError)
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
  })

  it('允许布尔与数字', () => {
    const body: Record<string, unknown> = {}
    setBodyParam(body, 'enable_thinking', true)
    setBodyParam(body, 'thinking.budget_tokens', 1024)
    expect(body).toEqual({ enable_thinking: true, thinking: { budget_tokens: 1024 } })
  })
})

describe('coerceValue', () => {
  it('布尔', () => {
    expect(coerceValue('true')).toBe(true)
    expect(coerceValue('False')).toBe(false)
  })

  it('整数', () => {
    expect(coerceValue('1024')).toBe(1024)
    expect(coerceValue('-5')).toBe(-5)
  })

  it('字符串保持原样', () => {
    expect(coerceValue('low')).toBe('low')
    // 非十进制数字不误判
    expect(coerceValue('0x10')).toBe('0x10')
    expect(coerceValue('1e5')).toBe('1e5')
  })
})
