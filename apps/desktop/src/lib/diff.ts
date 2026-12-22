/**
 * 文本 diff 与逐块接受/拒绝。
 *
 * 为什么自实现而不引第三方 diff 库：
 * 1. 需要「逐块接受/拒绝」的语义，通用 diff 库只给差异，不给可操作块
 * 2. 需要与 checkpoint 快照配合，块级操作必须能精确重建内容
 * 3. 实现量可控（LCS 行级 diff 约 150 行），避免多一层依赖
 */

/** 单个差异块 */
export interface DiffHunk {
  /** 块唯一 id（用于接受/拒绝定位） */
  id: string
  /** 旧内容中的起始行（0 基） */
  oldStart: number
  /** 旧内容行数 */
  oldLines: number
  /** 新内容中的起始行 */
  newStart: number
  /** 新内容行数 */
  newLines: number
  /** 旧行内容 */
  oldContent: string[]
  /** 新行内容 */
  newContent: string[]
  /** 类型：新增 / 删除 / 修改 */
  type: 'add' | 'delete' | 'modify'
}

/** diff 结果 */
export interface DiffResult {
  hunks: DiffHunk[]
  /** 新增行数 */
  additions: number
  /** 删除行数 */
  deletions: number
  /** 是否无差异 */
  identical: boolean
}

/** 行级 LCS 最长公共子序列，返回操作序列 */
function computeLcsOps(oldLines: string[], newLines: string[]): Array<'equal' | 'add' | 'delete'> {
  const n = oldLines.length
  const m = newLines.length

  // dp[i][j] = oldLines[i..] 与 newLines[j..] 的 LCS 长度
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0))

  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      const row = dp[i]!
      const nextRow = dp[i + 1]!
      row[j] =
        oldLines[i] === newLines[j] ? nextRow[j + 1]! + 1 : Math.max(nextRow[j]!, row[j + 1]!)
    }
  }

  // 回溯生成操作序列
  const ops: Array<'equal' | 'add' | 'delete'> = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (oldLines[i] === newLines[j]) {
      ops.push('equal')
      i++
      j++
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      ops.push('delete')
      i++
    } else {
      ops.push('add')
      j++
    }
  }
  while (i < n) {
    ops.push('delete')
    i++
  }
  while (j < m) {
    ops.push('add')
    j++
  }

  return ops
}

/**
 * 计算两个文本的差异块。
 *
 * 相邻的 add/delete 会合并成一个块，便于「整块接受/拒绝」。
 */
export function computeDiff(oldText: string, newText: string): DiffResult {
  if (oldText === newText) {
    return { hunks: [], additions: 0, deletions: 0, identical: true }
  }

  const oldLines = oldText.split('\n')
  const newLines = newText.split('\n')
  const ops = computeLcsOps(oldLines, newLines)

  const hunks: DiffHunk[] = []
  let additions = 0
  let deletions = 0
  let oldIdx = 0
  let newIdx = 0
  let opIdx = 0
  let hunkSeq = 0

  while (opIdx < ops.length) {
    const op = ops[opIdx]!

    if (op === 'equal') {
      oldIdx++
      newIdx++
      opIdx++
      continue
    }

    // 收集连续的变更
    const startOld = oldIdx
    const startNew = newIdx
    const removed: string[] = []
    const added: string[] = []

    while (opIdx < ops.length && ops[opIdx] !== 'equal') {
      if (ops[opIdx] === 'delete') {
        removed.push(oldLines[oldIdx]!)
        oldIdx++
      } else {
        added.push(newLines[newIdx]!)
        newIdx++
      }
      opIdx++
    }

    additions += added.length
    deletions += removed.length

    const type: DiffHunk['type'] =
      removed.length === 0 ? 'add' : added.length === 0 ? 'delete' : 'modify'

    hunks.push({
      id: `hunk-${hunkSeq++}`,
      oldStart: startOld,
      oldLines: removed.length,
      newStart: startNew,
      newLines: added.length,
      oldContent: removed,
      newContent: added,
      type,
    })
  }

  return { hunks, additions, deletions, identical: false }
}

/**
 * 应用部分差异块。
 *
 * 用于「逐块接受」：只应用用户接受的块，其余保持旧内容。
 *
 * @param oldText 原始内容
 * @param newText 目标内容
 * @param acceptedHunkIds 接受的块 id 集合
 * @returns 应用后的内容
 */
export function applySelectedHunks(
  oldText: string,
  newText: string,
  acceptedHunkIds: Set<string>,
): string {
  const diff = computeDiff(oldText, newText)
  if (diff.identical) return oldText

  const oldLines = oldText.split('\n')
  const newLines = newText.split('\n')

  // 从后往前应用，避免行号偏移
  const result = [...oldLines]
  const sortedHunks = [...diff.hunks].sort((a, b) => b.oldStart - a.oldStart)

  for (const hunk of sortedHunks) {
    if (!acceptedHunkIds.has(hunk.id)) continue

    // 用新内容替换旧区间
    result.splice(hunk.oldStart, hunk.oldLines, ...hunk.newContent)
  }

  void newLines
  return result.join('\n')
}
