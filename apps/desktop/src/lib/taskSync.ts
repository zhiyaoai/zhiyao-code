/**
 * 任务同步：把本地任务结果推送到服务端，并回收移动端的审批决策。
 *
 * 对应 docs/02-架构设计.md §4.3 与 docs/01-PRD.md §4.4。
 *
 * 边界（重要）：
 * - Agent 执行在本地，服务端只保存"已同步的结果"，不做远程执行
 * - diff 只上传变更片段，不上传完整文件（隐私红线）
 * - 同步失败绝不影响本地任务完成（网络问题不该阻断开发）
 */

import { computeDiff } from '@/lib/diff'
import {
  ApiError,
  applyDecision,
  fetchPendingDecisions,
  syncTask,
  type TaskDiffHunk,
  type TaskSyncPayload,
} from '@/lib/apiClient'
import { useAuthStore } from '@/stores/useAuthStore'

/** 单次同步的片段上限（与服务端约束对齐） */
const MAX_HUNKS = 200
/** 单片段内容上限 */
const MAX_HUNK_CHARS = 20_000
/** 单文件最多上传的片段数（避免超大重构刷屏） */
const MAX_HUNKS_PER_FILE = 20

/** 生成任务 id */
export function newTaskId(): string {
  return `task-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

/**
 * 把文件快照转成可上传的 diff 片段。
 *
 * @param snapshots 路径 → 修改前内容（null 表示新建）
 * @param readCurrent 读取当前内容的函数
 */
export async function buildTaskHunks(
  snapshots: Map<string, string | null>,
  readCurrent: (path: string) => Promise<string | null>,
): Promise<TaskDiffHunk[]> {
  const hunks: TaskDiffHunk[] = []

  for (const [path, oldContent] of snapshots) {
    if (hunks.length >= MAX_HUNKS) break

    const current = await readCurrent(path)
    // 文件已被删除（当前读不到且原本存在）
    if (current === null && oldContent === null) continue

    const oldText = oldContent ?? ''
    const newText = current ?? ''

    if (oldText === newText) continue

    const diff = computeDiff(oldText, newText)
    if (diff.identical) continue

    let perFile = 0
    for (const hunk of diff.hunks) {
      if (perFile >= MAX_HUNKS_PER_FILE || hunks.length >= MAX_HUNKS) break

      const newContent = hunk.newContent.join('\n')
      const oldHunkContent = hunk.oldContent.join('\n')
      if (newContent.length > MAX_HUNK_CHARS || oldHunkContent.length > MAX_HUNK_CHARS) continue

      hunks.push({
        path,
        old_start: hunk.oldStart + 1,
        old_lines: hunk.oldLines,
        new_start: hunk.newStart + 1,
        new_lines: hunk.newLines,
        type: hunk.type,
        old_content: oldHunkContent,
        new_content: newContent,
      })
      perFile += 1
    }
  }

  return hunks
}

/**
 * 统计一轮任务的总增删行数（卡片右上角「+19 -6」用）。
 *
 * 与 buildTaskHunks 分开：那个还要做片段截断、上限控制，
 * 这里只需要汇总数字，逻辑更轻，也不受 hunk 上限影响。
 */
export async function countDiffLines(
  snapshots: Map<string, string | null>,
  readCurrent: (path: string) => Promise<string | null>,
): Promise<{ additions: number; deletions: number }> {
  let additions = 0
  let deletions = 0

  for (const [path, oldContent] of snapshots) {
    const current = await readCurrent(path)
    const oldText = oldContent ?? ''
    const newText = current ?? ''
    if (oldText === newText) continue

    const diff = computeDiff(oldText, newText)
    if (diff.identical) continue
    additions += diff.additions
    deletions += diff.deletions
  }

  return { additions, deletions }
}

/** 同步任务；失败静默（返回 null），不阻塞本地流程 */export async function pushTask(payload: TaskSyncPayload): Promise<string | null> {
  const token = useAuthStore.getState().token
  if (!token) return null

  try {
    const result = await syncTask(token, payload)
    return result.task_id
  } catch (err) {
    // 网络问题或服务端不可达时不影响本地任务
    if (err instanceof ApiError) return null
    return null
  }
}

/** 拉取并应用移动端审批决策，返回被处理的决策列表 */
export async function pullAndApplyDecisions(): Promise<
  Array<{ taskId: string; decision: string; comment: string | null }>
> {
  const token = useAuthStore.getState().token
  if (!token) return []

  let items
  try {
    items = await fetchPendingDecisions(token)
  } catch {
    return []
  }

  const handled: Array<{ taskId: string; decision: string; comment: string | null }> = []
  for (const item of items) {
    try {
      await applyDecision(token, item.id)
      handled.push({ taskId: item.task_id, decision: item.decision, comment: item.comment })
    } catch {
      // 单条失败不影响其他决策
    }
  }

  return handled
}
