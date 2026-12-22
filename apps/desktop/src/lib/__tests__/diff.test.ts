/**
 * diff 算法测试。
 *
 * 重点：逐块接受/拒绝的正确性（这是回滚安全性的基础）。
 */

import { describe, expect, it } from 'vitest'

import { applySelectedHunks, computeDiff } from '../diff'

describe('computeDiff', () => {
  it('相同文本返回 identical', () => {
    const result = computeDiff('a\nb\nc', 'a\nb\nc')
    expect(result.identical).toBe(true)
    expect(result.hunks).toHaveLength(0)
    expect(result.additions).toBe(0)
    expect(result.deletions).toBe(0)
  })

  it('识别纯新增行', () => {
    const result = computeDiff('a\nc', 'a\nb\nc')
    expect(result.identical).toBe(false)
    expect(result.additions).toBe(1)
    expect(result.deletions).toBe(0)
    expect(result.hunks[0]?.type).toBe('add')
    expect(result.hunks[0]?.newContent).toEqual(['b'])
  })

  it('识别纯删除行', () => {
    const result = computeDiff('a\nb\nc', 'a\nc')
    expect(result.deletions).toBe(1)
    expect(result.additions).toBe(0)
    expect(result.hunks[0]?.type).toBe('delete')
    expect(result.hunks[0]?.oldContent).toEqual(['b'])
  })

  it('识别修改行', () => {
    const result = computeDiff('a\nb\nc', 'a\nB\nc')
    expect(result.additions).toBe(1)
    expect(result.deletions).toBe(1)
    expect(result.hunks[0]?.type).toBe('modify')
    expect(result.hunks[0]?.oldContent).toEqual(['b'])
    expect(result.hunks[0]?.newContent).toEqual(['B'])
  })

  it('多个分离的变更产生多个块', () => {
    const oldText = 'a\nb\nc\nd\ne'
    const newText = 'a\nB\nc\nd\nE'
    const result = computeDiff(oldText, newText)
    expect(result.hunks).toHaveLength(2)
  })

  it('空文本到有内容', () => {
    const result = computeDiff('', 'a\nb')
    expect(result.additions).toBe(2)
  })
})

describe('applySelectedHunks', () => {
  it('全部接受时等于新内容', () => {
    const oldText = 'a\nb\nc'
    const newText = 'a\nB\nc'
    const diff = computeDiff(oldText, newText)
    const allIds = new Set(diff.hunks.map((h) => h.id))

    expect(applySelectedHunks(oldText, newText, allIds)).toBe(newText)
  })

  it('全部拒绝时等于旧内容', () => {
    const oldText = 'a\nb\nc'
    const newText = 'a\nB\nc'

    expect(applySelectedHunks(oldText, newText, new Set())).toBe(oldText)
  })

  it('部分接受：只应用选中的块', () => {
    const oldText = 'line1\nline2\nline3\nline4\nline5'
    const newText = 'CHANGED1\nline2\nline3\nline4\nCHANGED5'
    const diff = computeDiff(oldText, newText)
    expect(diff.hunks).toHaveLength(2)

    // 只接受第一个块
    const firstId = diff.hunks[0]!.id
    const result = applySelectedHunks(oldText, newText, new Set([firstId]))

    expect(result).toContain('CHANGED1')
    expect(result).toContain('line5')
    expect(result).not.toContain('CHANGED5')
  })

  it('接受后再次 diff 应只剩被拒绝的部分', () => {
    const oldText = 'a\nb\nc\nd'
    const newText = 'A\nb\nc\nD'
    const diff = computeDiff(oldText, newText)

    const firstId = diff.hunks[0]!.id
    const applied = applySelectedHunks(oldText, newText, new Set([firstId]))

    // 应用后与目标内容仍有差异（第二块未接受）
    const remaining = computeDiff(applied, newText)
    expect(remaining.identical).toBe(false)
    expect(remaining.hunks).toHaveLength(1)
  })
})
