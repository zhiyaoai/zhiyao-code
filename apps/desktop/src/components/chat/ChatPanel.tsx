/**
 * AI 对话面板（右侧栏）。
 *
 * 消费 useChatStore 的状态，渲染消息流、工具卡片与审批卡片。
 * 不实现 Agent 逻辑——那在 agent-core。
 */

import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'

import {
  Button,
  IconCheckCircleStroked,
  IconChevronDownStroked,
  IconChevronRightStroked,
  IconCrossStroked,
  IconDeleteStroked,
  IconEditStroked,
  IconFolderOpenStroked,
  IconHistory,
  IconIssueStroked,
  IconOrderedListStroked,
  IconPlusStroked,
  IconRefresh,
  IconSearchStroked,
  IconSendStroked,
  IconStop,
  IconTick,
  Select,
  TextArea,
  Toast,
} from '@/semi'
import {
  IconAgentLinear,
  IconArrowUpRightLinear,
  IconExportLinear,
  IconFileLinear,
  IconPlayLinear,
  IconTerminalLinear,
} from '@/components/icons/LinearIcons'
import {
  APPROVAL_MODE_DESC,
  APPROVAL_MODE_LABELS,
  useApprovalStore,
} from '@/stores/useApprovalStore'
import { useAuthStore } from '@/stores/useAuthStore'
import {
  buildSkillContext,
  loadDisabledSkills,
  loadSkills,
  readSkillBody,
  type SkillEntry,
} from '@/lib/skills'
import {
  useChatStore,
  type MessageBlock,
  type UiMessage,
  type UiTodo,
  type UiToolCall,
} from '@/stores/useChatStore'
import { useCheckpointStore } from '@/stores/useCheckpointStore'
import { useLayoutStore } from '@/stores/useLayoutStore'
import { useTerminalStore } from '@/stores/useTerminalStore'
import { useWorkspaceStore } from '@/stores/useWorkspaceStore'

import { ConversationList } from './ConversationList'
import { Markdown } from './Markdown'
import { ContextUsageIndicator } from './ContextUsage'
import { ModelSelector, SELECT_ARROW } from './ModelSelector'
import styles from './ChatPanel.module.css'

import type { ApprovalMode } from '@zhiyao/agent-core'
import type { ImageAttachment } from '@zhiyao/protocol'

const APPROVAL_OPTIONS: Array<{ value: ApprovalMode; label: string }> = [
  { value: 'manual', label: APPROVAL_MODE_LABELS.manual },
  { value: 'auto', label: APPROVAL_MODE_LABELS.auto },
  { value: 'full', label: APPROVAL_MODE_LABELS.full },
]

/**
 * 单张图片上限 8MB。
 *
 * 必须与主进程 `pickAttachments` 的 MAX_PICK_IMAGE_BYTES 一致：
 * 粘贴走的是渲染层（不经文件对话框），若这里不校验，
 * 就能绕过「+ 选图」的大小限制往模型塞超大图。
 */
const MAX_IMAGE_BYTES = 8 * 1024 * 1024

/**
 * 文本附件上限 1MB / 8 万字符。
 *
 * 与主进程 pickAttachments 的两个常量保持一致：
 * 粘贴走渲染层，不校验就能绕过文件对话框的限制。
 * 1MB 挡「文件本身太大」，8 万字符挡「拼进 prompt 后吃光上下文」。
 */
const MAX_TEXT_BYTES = 1024 * 1024
const MAX_TEXT_CHARS = 80_000

/**
 * 判断粘贴的 File 是否按文本读。
 *
 * 剪贴板里的文本文件 MIME 往往为空或 `application/octet-stream`
 * （从资源管理器复制时），所以不能只看 type，还要看扩展名。
 */
const TEXT_EXT_RE = /\.(ts|tsx|js|jsx|mjs|cjs|vue|py|go|rs|java|c|h|cpp|hpp|cs|rb|php|swift|kt|scala|lua|dart|html?|css|scss|sass|less|xml|svg|jsonc?|ya?ml|toml|ini|env|conf|csv|tsv|sql|graphql|gql|proto|mdx?|txt|log|rst|sh|bash|zsh|ps1|bat|cmd)$/i

function isTextMime(file: File): boolean {
  if (file.type.startsWith('text/')) return true
  if (file.type === 'application/json' || file.type === 'application/xml') return true
  // 从资源管理器复制时 type 常为空，回落看扩展名
  return TEXT_EXT_RE.test(file.name)
}

/** 待发送的文本附件（内容已由主进程读成字符串） */
interface PendingTextFile {
  path: string
  name: string
  content: string
  bytes: number
  truncated: boolean
}

/**
 * 把文本附件拼成消息前缀。
 *
 * 用 `<file path="...">` 包裹而不是直接粘贴裸内容：
 * 1. 模型能明确知道「这段是文件 src/foo.ts」，而不是把它当成用户说的话
 * 2. 多文件时边界清晰，不会两段代码糊在一起
 * 3. 与社区通用的 file-context 约定一致，模型训练语料里见过这种形态
 */
function buildFileContext(files: PendingTextFile[]): string {
  return files
    .map((f) => {
      const note = f.truncated ? '\n（内容过长，已截断）' : ''
      return `<file path="${f.path}">\n${f.content}${note}\n</file>`
    })
    .join('\n\n')
}

/** 把 File 读成 data URL（失败返回 null，不抛） */
function readAsDataUrl(file: File): Promise<string | null> {
  return new Promise((resolve) => {
    const reader = new FileReader()
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : null)
    reader.onerror = () => resolve(null)
    reader.readAsDataURL(file)
  })
}

/** 把 File 读成纯文本（失败返回 null，不抛） */
function readAsText(file: File): Promise<string | null> {
  return new Promise((resolve) => {
    const reader = new FileReader()
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : null)
    reader.onerror = () => resolve(null)
    reader.readAsText(file)
  })
}

export function ChatPanel() {
  const { messages, running, error, pendingApproval, pendingQuestion, send, abort, resolveApproval, answerQuestion, clear } =
    useChatStore()
  /** 外部（文件树「添加到对话」）写入的待插入文本 */
  const pendingInsert = useChatStore((s) => s.pendingInsert)
  const takePendingInsert = useChatStore((s) => s.takePendingInsert)
  const { projectRoot } = useWorkspaceStore()
  const user = useAuthStore((s) => s.user)
  const approvalMode = useApprovalStore((s) => s.mode)
  const setApprovalMode = useApprovalStore((s) => s.setMode)

  const toggleChat = useLayoutStore((s) => s.toggleChat)

  const [input, setInput] = useState('')
  /** 已选待发送的图片（发送后清空） */
  const [pendingImages, setPendingImages] = useState<ImageAttachment[]>([])
  /** 已选待发送的文本附件（内容已读成字符串，发送时拼进 prompt） */
  const [pendingFiles, setPendingFiles] = useState<PendingTextFile[]>([])
  /**
   * 已 @ 提及的技能（发送时把全文注入消息）。
   *
   * 与「自动路由」互补：自动路由依赖模型自己判断 description 是否相关，
   * 用户明确知道该用哪个技能时，@ 一下就不必赌模型的判断。
   */
  const [mentionedSkills, setMentionedSkills] = useState<SkillEntry[]>([])
  /** 可用技能清单（@ 面板数据源） */
  const [skills, setSkills] = useState<SkillEntry[]>([])
  /** @ 触发后的搜索词（null 表示 @ 面板未打开） */
  const [skillQuery, setSkillQuery] = useState<string | null>(null)
  /** @ 面板当前高亮项 */
  const [skillIndex, setSkillIndex] = useState(0)
  /** `@` 在输入文本中的位置（选中技能后据此替换） */
  const [mentionStart, setMentionStart] = useState<number | null>(null)
  /** 发送中的同步锁：读取技能正文是异步的，防止连按 Enter 重复发送 */
  const sendingRef = useRef(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  /** 消息导航浮层（参考图 5：历史任务气泡列表） */
  const [outlineOpen, setOutlineOpen] = useState(false)
  /** 当前滚动位置对应的消息 id（用于高亮导航项） */
  const [activeAnchor, setActiveAnchor] = useState<string | null>(null)
  /**
   * 输入框上方状态栏的当前面板。
   *
   * 同一时刻只显示一个（参考 Trae）：
   * - todos：任务进度
   * - files：文件审查
   * - commands：后台命令
   *
   * 默认 todos；当前面板为空时会自动切到有内容的面板（见下方 effect）。
   */
  const [statusPanel, setStatusPanel] = useState<StatusPanel>('todos')
  /** 状态栏是否展开（折叠时只留一行摘要） */
  const [statusExpanded, setStatusExpanded] = useState(false)
  const scrollRef = useRef<HTMLDivElement>(null)

  const userName = user?.displayName || user?.username || '你'

  /*
   * 加载可用技能清单（@ 面板数据源）。
   *
   * 项目根变化时拉一次；每次打开 @ 面板时再刷新一次（见 syncSkillTrigger），
   * 这样在设置里新建/启停技能后，回到对话立刻能用到。
   */
  const refreshSkills = useCallback(async () => {
    if (!projectRoot) {
      setSkills([])
      return
    }
    const list = await loadSkills(projectRoot)
    const disabled = loadDisabledSkills()
    setSkills(list.filter((s) => !disabled.includes(s.name)))
  }, [projectRoot])

  useEffect(() => {
    void refreshSkills()
  }, [refreshSkills])

  /** 按搜索词过滤后的技能（@ 面板列表） */
  const skillMatches = useMemo(() => {
    if (skillQuery === null) return []
    const q = skillQuery.trim().toLowerCase()
    const candidates = mentionedSkills.length > 0
      ? skills.filter((s) => !mentionedSkills.some((m) => m.name === s.name))
      : skills
    if (!q) return candidates
    return candidates.filter(
      (s) => s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q),
    )
  }, [skillQuery, skills, mentionedSkills])

  /**
   * 监听输入变化，识别 `@` 触发。
   *
   * 触发条件（两条同时满足）：
   * 1. `@` 位于开头或紧跟空白 —— 邮箱（a@b.com）不误弹
   * 2. `@` 之后到末尾没有空白 —— 词已经写完就不再弹
   *
   * 选中时替换的范围是「`@` 到文本末尾」，与上面两条一致，
   * 因此无论 @ 打在末尾还是句中，删除的都恰好是刚输入的查询词。
   */
  const syncSkillTrigger = (value: string) => {
    const at = value.lastIndexOf('@')
    if (at === -1) {
      setSkillQuery(null)
      setMentionStart(null)
      return
    }

    const prevChar = at > 0 ? value[at - 1]! : ''
    if (prevChar && !/\s/.test(prevChar)) {
      setSkillQuery(null)
      setMentionStart(null)
      return
    }

    const segment = value.slice(at + 1)
    if (/[\s\n]/.test(segment)) {
      setSkillQuery(null)
      setMentionStart(null)
      return
    }

    setMentionStart(at)
    setSkillQuery(segment)
    setSkillIndex(0)
    // 面板刚打开时刷新清单：用户可能刚在设置里新建或启停了技能
    if (skillQuery === null) void refreshSkills()
  }

  /** 选中一个技能：从草稿里删掉 `@关键词`，加进待发送技能 */
  const pickSkill = (skill: SkillEntry) => {
    const start = mentionStart
    if (start !== null) {
      // 删掉从 `@` 到末尾的触发文本（与 syncSkillTrigger 的判定范围一致）
      setInput((prev) => prev.slice(0, start))
    }
    setMentionedSkills((prev) => (prev.some((s) => s.name === skill.name) ? prev : [...prev, skill]))
    setSkillQuery(null)
    setMentionStart(null)
    // 光标回到删除位置之后，用户接着往下写需求
    requestAnimationFrame(() => {
      const el = document.querySelector<HTMLTextAreaElement>('[data-panel="chat"] textarea')
      if (!el) return
      el.focus()
      const pos = start ?? el.value.length
      el.setSelectionRange(pos, pos)
    })
  }

  /*
   * 消费外部写入的待插入文本（文件树「添加到对话」）。
   *
   * append 追加到现有草稿后（文件树「添加到对话」），replace 直接替换
   * （撤回后回填原文，语义是「接着改这条」）。
   * 用 requestAnimationFrame 等一帧再聚焦，确保 textarea 已挂载
   * （面板从折叠态展开时 DOM 是这一帧才出现的）。
   */
  useEffect(() => {
    if (pendingInsert === null) return
    const item = takePendingInsert()
    if (item === null) return
    const { text, mode } = item
    setInput((prev) =>
      mode === 'replace' ? text : prev.trim() ? `${prev.trimEnd()}\n${text}` : text,
    )
    requestAnimationFrame(() => {
      const el = document.querySelector<HTMLTextAreaElement>('[data-panel="chat"] textarea')
      el?.focus()
      // 光标移到末尾，符合「接着往下写」的预期
      const end = el?.value.length ?? 0
      el?.setSelectionRange(end, end)
    })
  }, [pendingInsert, takePendingInsert])

  // 智能跟底：仅在用户接近底部时自动滚动
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight
    if (distance < 120) {
      el.scrollTop = el.scrollHeight
    }
  }, [messages])

  /**
   * 滚动时更新「当前所在消息」，供导航浮层高亮。
   *
   * 判定规则：取视口顶部往下 1/3 处作为参考线，落在哪条消息的范围内，
   * 哪条就是当前项。这样即使某条消息很长，也不会因为「只露出一角」而误判。
   */
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return

    const onScroll = () => {
      const container = el.getBoundingClientRect()
      const line = container.top + container.height / 3
      const nodes = el.querySelectorAll<HTMLElement>('[data-message-id]')
      let current: string | null = null
      for (const node of nodes) {
        const rect = node.getBoundingClientRect()
        if (rect.top <= line && rect.bottom >= line) {
          current = node.dataset.messageId ?? null
          break
        }
      }
      // 都在参考线上方（已滚到底）时取最后一个
      if (!current && nodes.length > 0) {
        const last = nodes[nodes.length - 1]!
        if (last.getBoundingClientRect().bottom < line) current = last.dataset.messageId ?? null
      }
      setActiveAnchor(current)
    }

    el.addEventListener('scroll', onScroll, { passive: true })
    onScroll()
    return () => el.removeEventListener('scroll', onScroll)
  }, [messages])

  /**
   * 点击导航项：把目标消息滚到视口顶部（参考图 4 的定位行为）。
   *
   * 四个必须注意的点（都实测踩过）：
   * 1. 不用 scrollIntoView：它会连同外层滚动容器一起滚，且会被紧随其后的
   *    React 重渲染打断，表现为「点了没反应」。
   * 2. 用直接赋值 scrollTop，不用 behavior: 'smooth'：浮层卸载引发的重排会
   *    中断进行中的平滑动画，实测停在半路或完全不动。定位本身不需要动画。
   * 3. 放到 rAF 里执行：与浮层卸载错开一帧，否则浏览器重排后会把
   *    scrollTop 还原成滚动前的值。
   * 4. 定位后给目标一个短暂高亮：只滚动不给反馈时，用户会怀疑「到底跳没跳」，
   *    尤其目标消息与当前位置视觉相似时。高亮 1.2s 后自动消失。
   */
  const scrollToMessage = (messageId: string) => {
    const container = scrollRef.current
    const target = container?.querySelector<HTMLElement>(`[data-message-id="${messageId}"]`)
    if (!container || !target) return

    const delta = target.getBoundingClientRect().top - container.getBoundingClientRect().top
    const top = Math.max(0, container.scrollTop + delta - 8)
    setOutlineOpen(false)

    requestAnimationFrame(() => {
      container.scrollTop = top

      // 短暂高亮，给出「已定位到这里」的明确反馈
      target.classList.add(styles.messageFlash!)
      window.setTimeout(() => target.classList.remove(styles.messageFlash!), 1200)
    })
  }

  /** 导航项列表：只取用户消息（它们是对话的自然分界） */
  const anchors = messages
    .filter((m) => m.role === 'user')
    .map((m) => ({
      id: m.id,
      text: m.content.trim().replace(/\s+/g, ' ').slice(0, 40) || '（空消息）',
    }))

  /*
   * 正在运行的命令：两个来源合并。
   *
   * 1. 终端标签里用户手敲的命令（runningCommand）——长驻进程如 `pnpm dev`
   * 2. Agent 正在执行的 run_command / run_tests（工具块 status === 'running'）
   *
   * 为什么必须合并：只取终端会漏掉 Agent 自己跑的命令，用户看到对话里
   * 工具卡片在转圈、状态栏却说「没有运行中的命令」，这是明确的不一致。
   * 只取 Agent 又会漏掉终端里的长驻进程。两者都是「运行中的命令」。
   */
  const terminalTabs = useTerminalStore((s) => s.tabs)
  const runningCommandList: RunningCommandItem[] = [
    ...terminalTabs
      .filter((t) => t.runningCommand)
      .map((t) => ({
        id: t.id,
        label: t.runningCommand!,
        title: t.title,
        startedAt: t.commandStartedAt ?? 0,
        source: 'terminal' as const,
      })),
    ...(() => {
      const out: RunningCommandItem[] = []
      for (const m of messages) {
        for (const b of m.blocks ?? []) {
          if (
            b.kind === 'tool' &&
            b.tool.status === 'running' &&
            (b.tool.name === 'run_command' || b.tool.name === 'run_tests')
          ) {
            out.push({
              id: b.tool.id,
              label: toolCommandLabel(b.tool),
              title: 'Agent',
              startedAt: 0,
              source: 'agent' as const,
            })
          }
        }
      }
      return out
    })(),
  ]

  /*
   * 输入框上方的常驻卡片（对齐 Trae）。
   *
   * 为什么固定在这里而不是只在消息流里：
   * 消息流会不断向上滚走，任务进度和待审文件在长对话里几乎必然滚出视口，
   * 用户想确认「还剩几步」「有几个文件没审」时得反复回滚查找。
   * 固定在输入框上方，等于把「当前任务的实时状态」钉在视线范围内。
   *
   * 取「最后一条带该数据的助手消息」——任务进度以最新一份为准，
   * 文件审查同理（旧轮次的变更已经处理过了）。
   */
  const latestTodos = (() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      const blocks = messages[i]!.blocks ?? []
      for (let j = blocks.length - 1; j >= 0; j--) {
        const b = blocks[j]!
        if (b.kind === 'todos' && b.todos.length > 0) {
          return { todos: b.todos, messageId: messages[i]!.id }
        }
      }
    }
    return null
  })()

  const latestChanges = (() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      const changes = messages[i]!.changes
      // 已处理（保留/撤销）的不再固定显示
      if (changes && !changes.resolved) {
        return { changes, messageId: messages[i]!.id }
      }
    }
    return null
  })()

  /*
   * 当前面板没有内容时，自动切到有内容的面板。
   *
   * 场景：命令跑完、任务清单清空后 statusPanel 仍停在旧面板，
   * 用户看到「暂无任务」，却不知道旁边文件/命令面板里有东西。
   * 只在「当前面板为空」时切，不覆盖用户主动选的有内容面板。
   */
  const hasTodosContent = (latestTodos?.todos.length ?? 0) > 0
  const hasFilesContent = (latestChanges?.changes.files.length ?? 0) > 0
  const hasCommandsContent = runningCommandList.length > 0
  useEffect(() => {
    if (statusPanel === 'todos' && !hasTodosContent) {
      if (hasCommandsContent) setStatusPanel('commands')
      else if (hasFilesContent) setStatusPanel('files')
    } else if (statusPanel === 'files' && !hasFilesContent) {
      if (hasCommandsContent) setStatusPanel('commands')
      else if (hasTodosContent) setStatusPanel('todos')
    } else if (statusPanel === 'commands' && !hasCommandsContent) {
      if (hasTodosContent) setStatusPanel('todos')
      else if (hasFilesContent) setStatusPanel('files')
    }
  }, [statusPanel, hasTodosContent, hasFilesContent, hasCommandsContent])

  /**
   * 选择附件（图片 / 代码 / 文本）。
   *
   * 走主进程的系统文件对话框（shell.pickAttachments），而不是 <input type=file>：
   * Electron 渲染进程里 file input 拿到的 File 对象需要再读成 ArrayBuffer
   * 才能转 base64，多一层异步且没有格式校验；主进程侧可以直接复用
   * 与 fs.readImage 相同的 MIME 表与大小限制。
   *
   * 三种结果分流处理：
   * - image   → 缩略图预览，走多模态附件
   * - text    → 读成字符串，发送时拼进 prompt（不进缩略图区，用文件条展示）
   * - rejected→ Toast 明确提示原因，不静默丢弃
   */
  const handlePickAttachments = async () => {
    const api = window.desktopAPI?.shell
    if (!api) {
      Toast.warning('文件上传仅支持桌面端')
      return
    }
    const result = await api.pickAttachments()
    if (!result.ok) {
      Toast.error(result.error)
      return
    }
    if (result.data.length === 0) return

    const images = result.data.filter((a) => a.kind === 'image')
    const texts = result.data.filter((a) => a.kind === 'text')
    const rejected = result.data.filter((a) => a.kind === 'rejected')

    if (images.length > 0) {
      setPendingImages((prev) => {
        // 按绝对路径去重：同一个文件选两次没有意义
        const seen = new Set(prev.map((p) => p.path))
        const added = images
          .filter((p) => !seen.has(p.path))
          .map((p) => ({ mimeType: p.mimeType, data: p.data, path: p.path }))
        return [...prev, ...added]
      })
    }

    if (texts.length > 0) {
      setPendingFiles((prev) => {
        const seen = new Set(prev.map((p) => p.path))
        const added = texts
          .filter((p) => !seen.has(p.path))
          .map((p) => ({
            path: p.path,
            name: p.name,
            content: p.content,
            bytes: p.bytes,
            truncated: p.truncated,
          }))
        return [...prev, ...added]
      })
      // 有文件被截断时明确告知，否则用户会以为模型只读了一部分「莫名其妙」
      const truncated = texts.filter((t) => t.truncated)
      if (truncated.length > 0) {
        Toast.warning(`${truncated.map((t) => t.name).join('、')} 内容过长，已截断`)
      }
    }

    // 拒绝项逐条提示原因（二进制 / 过大）
    for (const item of rejected) {
      Toast.error(`${item.name}：${item.reason}`)
    }
  }

  const handleSend = () => {
    if (sendingRef.current) return
    const text = input.trim()
    // 只有附件或只 @ 了技能也允许发送（「用这个技能处理一下」是完整意图）
    if (
      (!text &&
        pendingImages.length === 0 &&
        pendingFiles.length === 0 &&
        mentionedSkills.length === 0) ||
      running
    ) {
      return
    }

    const images = pendingImages
    const files = pendingFiles
    const skillsToInject = mentionedSkills

    /*
     * 文本附件拼进消息正文，而不是走 images 字段：
     * 多模态协议只认图片，文本必须作为 prompt 的一部分模型才读得懂。
     * 拼在用户输入之前——先给「这是哪些文件」，再给「我的问题是什么」，
     * 与人类阅读习惯一致。
     */
    const fileContext = files.length > 0 ? buildFileContext(files) : ''

    setInput('')
    setPendingImages([])
    setPendingFiles([])
    setMentionedSkills([])
    setSkillQuery(null)
    setMentionStart(null)

    sendingRef.current = true
    void (async () => {
      try {
        /*
         * @ 提及的技能：把全文作为前缀注入本轮消息。
         *
         * 为什么注入消息而不是塞进系统提示：系统提示是构造期固定值，
         * 改动它必须重建运行时（会丢上下文）；而「这一轮要用这个技能」
         * 是单轮语义，放进用户消息才与语义一致。
         */
        let skillContext = ''
        if (skillsToInject.length > 0 && projectRoot) {
          const bodies = await Promise.all(
            skillsToInject.map(async (s) => {
              const body = await readSkillBody(projectRoot, s.name)
              return body ? buildSkillContext(s.name, body.content) : null
            }),
          )
          const loaded = bodies.filter((b): b is string => b !== null)
          if (loaded.length < skillsToInject.length) {
            Toast.warning('部分技能读取失败，已跳过')
          }
          if (loaded.length > 0) {
            /*
             * 加一句指令而不是只贴正文：技能正文是「手册」，
             * 只贴手册模型可能读完就总结一遍，不知道用户要它做事。
             * 用户没写文字时（只 @ 了技能）要它先问清楚诉求，
             * 否则它会凭空猜一个任务开始执行。
             */
            skillContext = [
              loaded.join('\n\n'),
              text
                ? '请严格按上述技能的说明完成用户请求。'
                : '用户只指定了技能、没有说明具体诉求：先按技能要求确认必要信息（缺什么就问），不要自行假设任务。',
            ].join('\n\n')
          }
        }

        const prefix = [skillContext, fileContext].filter(Boolean).join('\n\n')
        const finalText = prefix ? (text ? `${prefix}\n\n${text}` : prefix) : text
        await send(finalText, images.length > 0 ? images : undefined)
      } finally {
        sendingRef.current = false
      }
    })()
  }

  /**
   * 粘贴附件（截图后 Ctrl+V，或从资源管理器复制文件）。
   *
   * 为什么必须单独处理：textarea 只接受纯文本，浏览器会把文件项
   * 直接从剪贴板里丢掉——所以「粘贴了但什么都没发生」。
   * 这里主动从 clipboardData.items 里取文件项：
   * - image/* → base64，走多模态
   * - 文本类 → 读成字符串，走 pendingFiles
   *
   * 关键细节：
   * 1. 只有真的取到文件才 preventDefault。剪贴板里同时有文件和文字时
   *    （比如从 Word 复制），若一律阻止默认行为，文字就贴不进去了。
   * 2. 与主进程 pickAttachments 保持同一套限制（MIME 白名单 + 8MB），
   *    否则粘贴能绕过文件对话框的大小校验。
   */
  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = e.clipboardData?.items
    if (!items) return

    const files: File[] = []
    for (const item of Array.from(items)) {
      if (item.kind !== 'file') continue
      const file = item.getAsFile()
      if (file) files.push(file)
    }
    if (files.length === 0) return

    // 确实有文件：阻止默认行为，避免把文件名之类的文本塞进输入框
    e.preventDefault()

    const images: File[] = []
    const texts: File[] = []
    for (const file of files) {
      if (file.type.startsWith('image/')) {
        images.push(file)
      } else if (isTextMime(file)) {
        texts.push(file)
      } else {
        Toast.error(`${file.name || '该文件'}：不支持二进制文件`)
      }
    }

    if (images.length > 0) {
      void Promise.all(
        images.map(async (file): Promise<ImageAttachment | null> => {
          if (file.size > MAX_IMAGE_BYTES) {
            Toast.error(
              `图片过大（${(file.size / 1024 / 1024).toFixed(1)}MB），单张上限 ${MAX_IMAGE_BYTES / 1024 / 1024}MB`,
            )
            return null
          }
          const dataUrl = await readAsDataUrl(file)
          if (!dataUrl) {
            Toast.error('读取粘贴的图片失败')
            return null
          }
          // dataUrl 形如 data:image/png;base64,xxxx
          const comma = dataUrl.indexOf(',')
          return {
            mimeType: file.type || 'image/png',
            data: comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl,
            // 粘贴的图片没有磁盘路径，用文件名做去重键
            path: `paste:${file.name || Date.now()}`,
          }
        }),
      ).then((picked) => {
        const valid = picked.filter((p): p is ImageAttachment => p !== null)
        if (valid.length === 0) return
        setPendingImages((prev) => {
          const seen = new Set(prev.map((p) => p.path))
          return [...prev, ...valid.filter((p) => !seen.has(p.path))]
        })
      })
    }

    if (texts.length > 0) {
      void Promise.all(
        texts.map(async (file): Promise<PendingTextFile | null> => {
          if (file.size > MAX_TEXT_BYTES) {
            Toast.error(
              `${file.name} 过大（${(file.size / 1024 / 1024).toFixed(1)}MB），文本上限 ${MAX_TEXT_BYTES / 1024 / 1024}MB`,
            )
            return null
          }
          const raw = await readAsText(file)
          if (raw === null) {
            Toast.error(`读取 ${file.name} 失败`)
            return null
          }
          const truncated = raw.length > MAX_TEXT_CHARS
          return {
            path: `paste:${file.name || Date.now()}`,
            name: file.name || '粘贴的文件',
            content: truncated ? raw.slice(0, MAX_TEXT_CHARS) : raw,
            bytes: file.size,
            truncated,
          }
        }),
      ).then((picked) => {
        const valid = picked.filter((p): p is PendingTextFile => p !== null)
        if (valid.length === 0) return
        setPendingFiles((prev) => {
          const seen = new Set(prev.map((p) => p.path))
          return [...prev, ...valid.filter((p) => !seen.has(p.path))]
        })
      })
    }
  }

  /** 导出会话为 Markdown 文件（Blob 下载，不造假元数据） */
  const exportConversation = () => {
    const lines: string[] = ['# Zhiyao Code 会话导出', '', `导出时间：${new Date().toLocaleString()}`, '']
    for (const m of messages) {
      const who = m.role === 'user' ? userName : m.role === 'assistant' ? '助手' : '系统'
      lines.push(`## ${who}`, '', m.content || '（无文本内容）', '')
    }
    const blob = new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `zhiyao-code-会话-${new Date().toISOString().slice(0, 10)}.md`
    a.click()
    URL.revokeObjectURL(url)
  }

  return (
    <div className={styles.container} data-panel="chat">
      <div className={styles.header}>
        <span className={styles.title}>AI 助手</span>
        <div className={styles.headerActions}>
          <button
            type="button"
            className={styles.iconButton}
            title="导出会话（Markdown）"
            aria-label="导出会话"
            disabled={messages.length === 0}
            onClick={exportConversation}
          >
            <IconExportLinear size="small" />
          </button>
          <button
            type="button"
            className={styles.iconButton}
            title="历史会话"
            aria-label="历史会话"
            aria-expanded={historyOpen}
            onClick={() => {
              setHistoryOpen((open) => !open)
              setOutlineOpen(false)
            }}
          >
            <IconHistory size="small" />
          </button>
          {/* 消息导航（参考图 5）：点击展开本会话内的用户消息列表，可跳转定位 */}
          <button
            type="button"
            className={`${styles.iconButton} ${outlineOpen ? styles.iconButtonActive : ''}`}
            title="消息导航"
            aria-label="消息导航"
            aria-expanded={outlineOpen}
            disabled={anchors.length === 0}
            onClick={() => {
              setOutlineOpen((open) => !open)
              setHistoryOpen(false)
            }}
          >
            <IconOrderedListStroked size="small" />
          </button>
          <button
            type="button"
            className={styles.iconButton}
            title="新对话"
            aria-label="新对话"
            onClick={() => {
              clear()
              setHistoryOpen(false)
            }}
            disabled={running || messages.length === 0}
          >
            <IconPlusStroked size="small" />
          </button>
          {running && (
            <button
              type="button"
              className={`${styles.iconButton} ${styles.iconButtonDanger}`}
              title="停止生成"
              aria-label="停止生成"
              onClick={abort}
            >
              <IconStop size="small" />
            </button>
          )}
          <button
            type="button"
            className={styles.iconButton}
            title="折叠面板"
            aria-label="折叠面板"
            onClick={toggleChat}
          >
            <IconChevronRightStroked size="small" />
          </button>
        </div>
      </div>

      {historyOpen && <ConversationList onClose={() => setHistoryOpen(false)} />}

      {/*
       * 消息导航浮层（参考图 5）。
       * 只列出用户消息——它们是对话的自然分界，比列出每条助手消息更易扫读。
       * 点击平滑滚动到对应位置（图 4 的锚点定位），不修改任何内容。
       */}
      {outlineOpen && (
        <div className={styles.outline} role="dialog" aria-label="消息导航">
          <div className={styles.outlineHead}>
            <span className={styles.outlineTitle}>消息导航</span>
            <button
              type="button"
              className={styles.iconButton}
              title="关闭"
              aria-label="关闭消息导航"
              onClick={() => setOutlineOpen(false)}
            >
              <IconCrossStroked size="small" />
            </button>
          </div>
          <div className={styles.outlineBody}>
            {anchors.length === 0 && <div className={styles.outlineEmpty}>还没有消息</div>}
            {anchors.map((a, index) => (
              <button
                key={a.id}
                type="button"
                className={`${styles.outlineItem} ${
                  a.id === activeAnchor ? styles.outlineItemActive : ''
                }`}
                onClick={() => scrollToMessage(a.id)}
                title={a.text}
              >
                <span className={styles.outlineIndex}>{index + 1}</span>
                <span className={styles.outlineText}>{a.text}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      <div className={styles.messages} ref={scrollRef}>
        {messages.length === 0 && (
          /*
           * 空态（参考图 1）：品牌色方块图标 + 「Agent」标题 + 一行副标题 +
           * 三条带勾选的要点。整体垂直居中、水平居中，大量留白。
           *
           * 为什么保留要点列表而不是只留标题：
           * 对话栏是空白起点，用户需要知道「这个助手能做什么」。
           * 三条要点是能力声明，不是操作引导（操作引导在输入框占位符里）。
           */
          <div className={styles.emptyState}>
            <div className={styles.emptyBrand}>
              <span className={styles.emptyLogo}>
                <IconAgentLinear size="default" />
              </span>
              <span className={styles.emptyName}>Agent</span>
            </div>
            <p className={styles.emptyTagline}>轻松应对复杂项目开发</p>
            <ul className={styles.emptyFeatures}>
              <li>擅长项目迭代、问题修复与架构重构</li>
              <li>智能任务规划，确认后精准推进执行</li>
              <li>自主编排智能体，AI 专家团队协同开发</li>
            </ul>
            {!projectRoot && (
              <p className={styles.emptyHint}>先在左侧打开一个项目文件夹</p>
            )}
          </div>
        )}

        {messages.map((msg) => (
          <MessageBubble key={msg.id} message={msg} />
        ))}

        {/*
          上下文使用率指示器：固定在对话流末尾右下角。
          语义是「本次对话此刻占用了多少上下文」——它是状态量而非历史事件，
          所以只保留一个实例，新消息追加时跟着往下走。
          运行中也显示（数值随每轮 usage 刷新），避免出现/消失的跳动。
        */}
        {messages.length > 0 && <ContextUsageIndicator />}

        {error && (
          <div className={styles.error}>
            <IconIssueStroked size="small" />
            <span>{error}</span>
          </div>
        )}
      </div>

      {pendingQuestion && (
        <QuestionCard
          question={pendingQuestion.request.question}
          options={pendingQuestion.request.options}
          onAnswer={answerQuestion}
        />
      )}

      {pendingApproval && (
        <div className={styles.approval}>
          {/* 审批卡片：与提问卡片同结构（标题 / 说明 / 操作行），
              仅标题色与浅底色不同（警示色 = 敏感操作），
              用户一眼就能区分「要信息」和「要放行」。 */}
          <div className={styles.approvalTitle}>需要确认</div>
          <div className={styles.approvalReason}>{pendingApproval.request.reason}</div>
          <div className={styles.approvalActions}>
            <Button size="small" theme="borderless" type="tertiary" onClick={() => resolveApproval('reject')}>
              拒绝
            </Button>
            <Button size="small" theme="borderless" type="tertiary" onClick={() => resolveApproval('approve_all')}>
              全部放行
            </Button>
            <Button size="small" theme="solid" type="primary" onClick={() => resolveApproval('approve')}>
              允许
            </Button>
          </div>
        </div>
      )}

      {/*
        输入框上方的状态栏（参考图 1/2/3）。
        一行：左侧有内容的面板图标，右侧当前面板摘要 + 展开箭头。
        三个面板同一时刻只显示一个，避免堆叠把输入框顶出屏幕。
      */}
      {(latestTodos || latestChanges || runningCommandList.length > 0) && (
        <StatusBar
          panel={statusPanel}
          onPanelChange={(p) => {
            setStatusPanel(p)
            // 切换面板时保持当前展开态：用户已经展开就继续看新面板，
            // 折叠态就只换摘要文案，不突然弹出一个浮层
          }}
          expanded={statusExpanded}
          onToggleExpanded={() => setStatusExpanded((v) => !v)}
          todos={latestTodos}
          changes={latestChanges}
          commands={runningCommandList}
          onJump={(item) => {
            setStatusExpanded(false)
            if (item.source === 'terminal') {
              // 切到终端面板并激活对应标签
              useLayoutStore.getState().setTerminalVisible(true)
              useTerminalStore.getState().activate(item.id)
              return
            }
            // Agent 命令：滚动到对应工具块并高亮
            const el = scrollRef.current?.querySelector<HTMLElement>(
              `[data-tool-id="${item.id}"]`,
            )
            if (!el) return
            requestAnimationFrame(() => {
              el.scrollIntoView({ block: 'center', behavior: 'smooth' })
              el.classList.add(styles.messageFlash!)
              window.setTimeout(() => el.classList.remove(styles.messageFlash!), 1200)
            })
          }}
        />
      )}

      <div className={styles.inputArea}>
        {/* 输入卡片：对齐 Trae —— 一个整体浅灰圆角容器，
            上方文本区，下方一排无边框控件 + 品牌色方形发送钮 */}
        <div className={styles.inputCard}>
          {/* @ 面板：选中后该技能全文会在发送时注入本轮消息 */}
          {skillQuery !== null && (
            <div className={styles.skillPanel} role="listbox" aria-label="选择技能">
              <div className={styles.skillPanelHead}>
                <span className={styles.skillPanelTitle}>选择技能</span>
                <span className={styles.skillPanelHint}>↑↓ 选择 · Enter 确认 · Esc 关闭</span>
              </div>
              {skillMatches.length === 0 ? (
                <div className={styles.skillPanelEmpty}>
                  {skills.length === 0
                    ? '当前没有可用技能。在「设置 → 技能」里新建，或把技能放到项目的 .zhiyao/skills 下。'
                    : '没有匹配的技能'}
                </div>
              ) : (
                skillMatches.map((skill, i) => (
                  <button
                    key={skill.id}
                    type="button"
                    role="option"
                    aria-selected={i === skillIndex}
                    className={`${styles.skillItem} ${i === skillIndex ? styles.skillItemActive : ''}`}
                    // 用 onMouseDown 而不是 onClick：失焦早于 click，会先关掉面板
                    onMouseDown={(e) => {
                      e.preventDefault()
                      pickSkill(skill)
                    }}
                    onMouseEnter={() => setSkillIndex(i)}
                  >
                    <span className={styles.skillItemName}>{skill.name}</span>
                    {skill.source === 'project' && <span className={styles.skillItemTag}>项目</span>}
                    <span className={styles.skillItemDesc}>{skill.description || '（无描述）'}</span>
                  </button>
                ))
              )}
            </div>
          )}

          {/* 待发送附件区：图片缩略图 + 文本文件条 + 已提及技能 */}
          {(pendingImages.length > 0 || pendingFiles.length > 0 || mentionedSkills.length > 0) && (
            <div className={styles.imageTray}>
              {mentionedSkills.map((skill) => (
                <div key={`skill-${skill.id}`} className={styles.fileChip} title={skill.description}>
                  <IconAgentLinear size="small" className={styles.fileChipIcon} />
                  <span className={styles.fileChipName}>{skill.name}</span>
                  <span className={styles.fileChipSize}>技能</span>
                  <button
                    type="button"
                    className={styles.fileChipRemove}
                    title="移除"
                    aria-label={`移除技能 ${skill.name}`}
                    onClick={() => setMentionedSkills((prev) => prev.filter((s) => s.id !== skill.id))}
                  >
                    <IconCrossStroked size="extra-small" />
                  </button>
                </div>
              ))}
              {pendingImages.map((img, i) => (
                <div key={`${img.path ?? ''}-${i}`} className={styles.imageThumb}>
                  <img
                    src={`data:${img.mimeType};base64,${img.data}`}
                    alt="待发送图片"
                    className={styles.imageThumbImg}
                  />
                  <button
                    type="button"
                    className={styles.imageThumbRemove}
                    title="移除"
                    aria-label="移除这张图片"
                    onClick={() => setPendingImages((prev) => prev.filter((_, idx) => idx !== i))}
                  >
                    <IconCrossStroked size="extra-small" />
                  </button>
                </div>
              ))}

              {/*
                文本附件用「文件条」而不是缩略图：
                代码文件没有可看的图像，展示文件名 + 大小才有信息量。
                truncated 时标出「已截断」，避免用户以为模型读了全文。
              */}
              {pendingFiles.map((file, i) => (
                <div
                  key={`${file.path}-${i}`}
                  className={styles.fileChip}
                  title={`${file.path}${file.truncated ? '（内容过长，已截断）' : ''}`}
                >
                  <IconFileLinear size="small" className={styles.fileChipIcon} />
                  <span className={styles.fileChipName}>{file.name}</span>
                  <span className={styles.fileChipSize}>
                    {(file.bytes / 1024).toFixed(1)}KB
                    {file.truncated && ' · 已截断'}
                  </span>
                  <button
                    type="button"
                    className={styles.fileChipRemove}
                    title="移除"
                    aria-label={`移除 ${file.name}`}
                    onClick={() => setPendingFiles((prev) => prev.filter((_, idx) => idx !== i))}
                  >
                    <IconCrossStroked size="extra-small" />
                  </button>
                </div>
              ))}
            </div>
          )}
          <TextArea
            borderless
            value={input}
            onChange={(value) => {
              setInput(value)
              /*
               * Semi 的 onChange 不提供光标位置，因此按「文本末尾」判断
               * @ 触发。用户几乎总是从末尾继续输入，这样能覆盖正常场景；
               * 在文本中间插 @ 时不弹面板（可接受的降级，也避免误触发）。
               */
              syncSkillTrigger(value)
            }}
            placeholder="描述需求，Enter 发送，Shift+Enter 换行，@ 引用技能"
            /*
             * rows 必须与 autosize.minRows 一致。
             *
             * Semi 的 rows 默认是 4，而 autosize 首次测量走
             * `throttle(resizeTextarea, 10)`——挂载后 10ms 才把高度收到
             * minRows。若不传 rows，输入框先按 4 行渲染再跳成 2 行，
             * 表现为「点进输入框时高度突然变矮」。
             * 两者对齐后，初始高度就是目标高度，不再跳动。
             */
            rows={2}
            autosize={{ minRows: 2, maxRows: 8 }}
            disabled={running}
            onPaste={handlePaste}
            onKeyDown={(e) => {
              // @ 面板打开时，方向键与 Enter 优先给面板，不发送消息
              if (skillQuery !== null && skillMatches.length > 0) {
                if (e.key === 'ArrowDown') {
                  e.preventDefault()
                  setSkillIndex((i) => (i + 1) % skillMatches.length)
                  return
                }
                if (e.key === 'ArrowUp') {
                  e.preventDefault()
                  setSkillIndex((i) => (i - 1 + skillMatches.length) % skillMatches.length)
                  return
                }
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault()
                  const target = skillMatches[skillIndex]
                  if (target) pickSkill(target)
                  return
                }
                if (e.key === 'Escape') {
                  e.preventDefault()
                  setSkillQuery(null)
                  setMentionStart(null)
                  return
                }
              }
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                handleSend()
              }
            }}
          />
          {/*
            底部控件行：+ 附件 / 审批模式 / 模型 / 发送。
            顺序对齐参考图 1：低频的审批贴左侧「+」，模型名靠右贴着发送键。
            之前模型在前且 flex: 1 占满剩余空间，把审批挤到最右端，
            与「+」之间空出一大片，视觉上像是两组不相干的东西。
          */}
          <div className={styles.actionBar}>
            <button
              type="button"
              className={styles.toolButton}
              title="添加文件（图片 / 代码 / 文本）"
              aria-label="添加文件"
              disabled={running}
              onClick={() => void handlePickAttachments()}
            >
              <IconPlusStroked size="small" />
            </button>
            <div className={styles.approvalPicker} title={APPROVAL_MODE_DESC[approvalMode]}>
              <Select<ApprovalMode>
                size="small"
                borderless
                value={approvalMode}
                onChange={(value) => {
                  // Semi 的 onChange 在非多选时也可能返回数组，这里做收窄
                  const next = Array.isArray(value) ? value[0] : value
                  if (next) setApprovalMode(next)
                }}
                optionList={APPROVAL_OPTIONS}
                style={{ width: '100%' }}
                arrowIcon={SELECT_ARROW}
                /* 与模型选择器同一策略：固定向上展开、4px 间距，见 ModelSelector 注释 */
                position="top"
                spacing={4}
                autoAdjustOverflow={false}
                /* 浮层不跟随触发器宽度（104px 会把「完全自动」截断） */
                dropdownMatchSelectWidth={false}
                dropdownStyle={{ minWidth: 140 }}
              />
            </div>
            {/* margin-left: auto 把模型选择器推到右侧，紧贴发送键 */}
            <div className={styles.modelPicker} title="选择模型">
              <ModelSelector />
            </div>
            {/*
              运行中：同一个按钮变成「停止」，而不是禁用发送按钮。
              之前运行时发送键只是置灰，用户找不到暂停入口（停止键藏在
              header 的小图标里，几乎发现不了）。同一个位置切换语义，
              既符合聊天产品的肌肉记忆，也不需要多占一个按钮位。
            */}
            {running ? (
              <button
                type="button"
                className={`${styles.sendButton} ${styles.stopButton}`}
                title="停止生成"
                aria-label="停止生成"
                onClick={abort}
              >
                <IconStop size="small" />
              </button>
            ) : (
              <button
                type="button"
                className={styles.sendButton}
                title="发送（Enter）"
                aria-label="发送"
                onClick={handleSend}
                disabled={
                  !input.trim() &&
                  pendingImages.length === 0 &&
                  pendingFiles.length === 0 &&
                  mentionedSkills.length === 0
                }
              >
                <IconSendStroked size="small" />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

/**
 * 消息块：用户是右对齐气泡，助手是按时间顺序展开的内容块时间线。
 *
 * 用 memo 包裹：流式输出时 store 每收到一个 delta 就换掉 messages 数组引用，
 * 父组件 ChatPanel 随之重渲染。若不 memo，所有历史消息都会被重新渲染，
 * 每条消息里的 ReactMarkdown 都要重新解析整段 Markdown——
 * 50 条消息 × 每秒几十个 delta = 每秒数千次 Markdown 解析，这是卡顿主因。
 *
 * message 对象按 id 稳定（store 只替换正在流式的那条），因此 memo
 * 能让历史消息完全跳过重渲染。
 */
const MessageBubble = memo(function MessageBubble({ message }: { message: UiMessage }) {
  const isUser = message.role === 'user'
  const running = useChatStore((s) => s.running)
  const rewindTo = useChatStore((s) => s.rewindTo)
  const [confirming, setConfirming] = useState(false)

  /*
   * 系统提示（撤回记录等）：居中的一行浅色说明，不带头像与气泡。
   *
   * 它不是对话内容，而是「这段时间线发生了什么」的注解，
   * 所以视觉上要弱于消息、又不能像错误一样刺眼。
   */
  if (message.role === 'system') {
    return (
      <div className={styles.systemNotice} role="status">
        <IconRefresh size="extra-small" />
        <span>{message.content}</span>
      </div>
    )
  }

  // 用户消息：右对齐气泡，不显示头像（对齐 Trae / 主流聊天产品）
  //
  // 必须带 data-message-id：消息导航（参考图 4）以用户消息为锚点，
  // 点击导航项靠这个属性查找 DOM 节点。缺了它导航点了没反应。
  if (isUser) {
    return (
      <div
        className={`${styles.message} ${styles.messageUser}`}
        id={`msg-${message.id}`}
        data-message-id={message.id}
      >
        <div className={styles.userBubble}>
          {message.images && message.images.length > 0 && (
            <div className={styles.bubbleImages}>
              {message.images.map((img, i) => (
                <img
                  key={`${img.path ?? ''}-${i}`}
                  src={`data:${img.mimeType};base64,${img.data}`}
                  alt={img.path ? `图片：${img.path}` : '用户上传的图片'}
                  className={styles.bubbleImage}
                />
              ))}
            </div>
          )}
          {message.content}
        </div>

        {/*
          回滚入口：悬停用户消息时出现在气泡下方。
          二次确认是必须的——这一步会删除这条提问及之后的所有对话，
          不可撤销，误点代价很大。
        */}
        <div className={styles.rewindRow}>
          {confirming ? (
            <>
              <span className={styles.rewindHint}>撤回这条提问及之后的对话？</span>
              <button
                type="button"
                className={`${styles.rewindBtn} ${styles.rewindBtnDanger}`}
                onClick={() => {
                  rewindTo(message.id)
                  setConfirming(false)
                }}
              >
                确认撤回
              </button>
              <button
                type="button"
                className={styles.rewindBtn}
                onClick={() => setConfirming(false)}
              >
                取消
              </button>
            </>
          ) : (
            <button
              type="button"
              className={styles.rewindBtn}
              title="撤回这条提问及其后的对话，原问题回填到输入框（AI 已改的文件保留）"
              disabled={running}
              onClick={() => setConfirming(true)}
            >
              <IconRefresh size="extra-small" />
              撤回此处
            </button>
          )}
        </div>

        {message.error && <div className={styles.msgError}>{message.error}</div>}
      </div>
    )
  }

  // 助手消息：按 blocks 顺序渲染（文本 → 工具 → 文本 → …），
  // 保证「先说什么、再做什么」的顺序与真实执行一致。
  // 没有 blocks 的历史消息（从后端回放的纯文本）退化为单段 Markdown。
  const blocks = message.blocks ?? []
  const hasBlocks = blocks.length > 0

  return (
    <div className={styles.message} id={`msg-${message.id}`} data-message-id={message.id}>
      <div className={styles.role}>
        <span className={`${styles.avatar} ${styles.avatarAssistant}`}>
          <IconAgentLinear size="small" />
        </span>
        <span className={styles.roleName}>zhiyao</span>
      </div>

      {hasBlocks ? (
        <div className={styles.timeline}>
          {blocks.map((block) => (
            <MessageBlockView key={block.id} block={block} />
          ))}
        </div>
      ) : (
        <>
          {message.thinking && (
            <details className={styles.thinking}>
              <summary>
                <IconChevronRightStroked size="small" className={styles.thinkingChevron} />
                思考过程
              </summary>
              <pre>{message.thinking}</pre>
            </details>
          )}
          {message.content && <Markdown content={message.content} />}
        </>
      )}

      {message.streaming && !hasBlocks && !message.content && (
        <div className={styles.streaming}>正在思考…</div>
      )}

      {/*
        文件审查卡片与任务进度卡片不在这里渲染——它们固定在输入框上方
        （见 ChatPanel 的 pinnedCards）。消息流里再画一份会造成同一信息
        在一屏内出现两次，用户分不清哪份是最新状态。
      */}

      {message.delivery && <DeliveryCard delivery={message.delivery} />}

      {message.error && <div className={styles.msgError}>{message.error}</div>}
    </div>
  )
})

/**
 * AI 提问卡片（参考图 1 的形态）。
 *
 * 交互与旧版的关键区别：**先选中，再提交**。
 * 旧版点选项即立即回答，用户点错就没有反悔余地；参考图是
 * 「单选高亮 + 底部提交」，选错可以改，也支持最后一项「其他」自由输入。
 *
 * 结构：
 *   标题行（AI 需要你补充信息 + 跳转图标）
 *   问题文本
 *   选项列表（序号圆圈 + 文案；最后一项固定是「其他」输入框）
 *   底部：跳过 | 提交
 *
 * 为什么「其他」总是作为最后一项而不是单独的输入框：
 * 参考图 1 里选项和自由输入是同一个列表的延续，用户不需要先判断
 * 「这个问题有没有我要的选项」——找不到就选最后一项直接写。
 * 只有 options 为空（纯自由提问）时才不渲染选项列表，只留输入框。
 */
function QuestionCard({
  question,
  options,
  onAnswer,
}: {
  question: string
  options: string[]
  onAnswer: (answer: string, cancelled?: boolean) => void
}) {
  /** 选中的选项下标；-1 表示未选 */
  const [selected, setSelected] = useState(-1)
  /** 「其他」自由输入的草稿 */
  const [otherText, setOtherText] = useState('')
  const otherRef = useRef<HTMLInputElement>(null)

  /** 「其他」是选项列表的最后一格（有选项时才追加） */
  const otherIndex = options.length
  const isOther = selected === otherIndex
  const hasOptions = options.length > 0

  /** 当前是否可提交：选中了某个选项，或「其他」里有非空文本 */
  const answer = isOther ? otherText.trim() : (options[selected] ?? '')
  const canSubmit = answer.length > 0

  const submit = () => {
    if (!canSubmit) return
    onAnswer(answer)
  }

  const pick = (index: number) => {
    setSelected(index)
    // 选中「其他」时把焦点移到输入框，省去用户再点一次
    if (index === otherIndex) {
      requestAnimationFrame(() => otherRef.current?.focus())
    }
  }

  return (
    <div className={styles.question}>
      <div className={styles.questionHead}>
        <span className={styles.questionTitle}>AI 需要你补充信息</span>
      </div>

      <div className={styles.questionText}>{question}</div>

      {hasOptions && (
        <div className={styles.questionOptions} role="radiogroup">
          {options.map((opt, index) => (
            <button
              key={opt}
              type="button"
              role="radio"
              aria-checked={selected === index}
              className={`${styles.questionOption} ${
                selected === index ? styles.questionOptionActive : ''
              }`}
              onClick={() => pick(index)}
              onDoubleClick={() => onAnswer(opt)}
            >
              <span className={styles.questionIndex}>{index + 1}</span>
              <span className={styles.questionOptionText}>{opt}</span>
            </button>
          ))}

          {/* 最后一格固定是「其他」：选中后展开为输入框 */}
          <button
            type="button"
            role="radio"
            aria-checked={isOther}
            className={`${styles.questionOption} ${
              isOther ? styles.questionOptionActive : ''
            }`}
            onClick={() => pick(otherIndex)}
          >
            <span className={styles.questionIndex}>{otherIndex + 1}</span>
            {isOther ? (
              <input
                ref={otherRef}
                className={styles.questionOtherInput}
                value={otherText}
                placeholder="请输入"
                // 阻止冒泡：输入框内的点击不应重新触发外层按钮
                onClick={(e) => e.stopPropagation()}
                onChange={(e) => setOtherText(e.target.value)}
                onKeyDown={(e) => {
                  e.stopPropagation()
                  if (e.key === 'Enter') submit()
                }}
              />
            ) : (
              <span className={styles.questionOptionText}>其他</span>
            )}
            {isOther && (
              <span className={styles.questionOtherCount}>{otherText.length}/500</span>
            )}
          </button>
        </div>
      )}

      {!hasOptions && (
        <input
          ref={otherRef}
          className={styles.questionFreeInput}
          value={otherText}
          placeholder="输入回答…"
          onChange={(e) => setOtherText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') submit()
          }}
        />
      )}

      <div className={styles.questionActions}>
        <button
          type="button"
          className={styles.questionSkip}
          onClick={() => onAnswer('', true)}
        >
          跳过
        </button>
        <button
          type="button"
          className={styles.questionSubmit}
          disabled={!canSubmit}
          onClick={submit}
        >
          提交
        </button>
      </div>
    </div>
  )
}

/**
 * 单个内容块的分发渲染。
 *
 * memo 的理由与 MessageBubble 相同：流式追加只改动最后一个 text 块，
 * 前面的工具块、思考块对象引用不变，memo 可直接跳过。
 */
const MessageBlockView = memo(function MessageBlockView({ block }: { block: MessageBlock }) {
  switch (block.kind) {
    case 'text':
      return <Markdown content={block.text} />
    case 'thinking':
      return (
        <details className={styles.thinking}>
          <summary>
            <IconChevronRightStroked size="small" className={styles.thinkingChevron} />
            思考过程
          </summary>
          <pre>{block.text}</pre>
        </details>
      )
    case 'tool':
      return <ToolStep tool={block.tool} />
    case 'todos':
      /*
       * 任务进度不在消息流里画：它固定在输入框上方（pinnedCards），
       * 这里返回 null，只保留时间线上的位置（不渲染内容）。
       * 之所以仍保留这个块类型，是因为它标记了「此刻更新过进度」，
       * 未来若要在这里放一行「已更新进度」的轻提示可直接复用。
       */
      return null
    default:
      return null
  }
})

/** 任务级交付报告卡片 */
function DeliveryCard({ delivery }: { delivery: UiMessage['delivery'] }) {
  if (!delivery) return null

  return (
    <div className={`${styles.delivery} ${delivery.success ? styles.deliveryOk : styles.deliveryFail}`}>
      <div className={styles.deliveryHeader}>
        {delivery.success ? (
          <IconCheckCircleStroked size="small" />
        ) : (
          <IconIssueStroked size="small" />
        )}
        <span>交付报告</span>
        <span className={styles.deliveryMeta}>
          {(delivery.durationMs / 1000).toFixed(1)}s · {delivery.changedFiles} 个文件
        </span>
      </div>
      <div className={styles.deliveryRow}>测试：{delivery.test.summary}</div>
      {delivery.test.command && (
        <div className={styles.deliveryCmd}>{delivery.test.command}</div>
      )}
    </div>
  )
}

/**
 * 工具名 → 中文动作词。
 *
 * 用于把「read_file / run_command」这类内部名字翻译成用户能读懂的一句话。
 */
const TOOL_LABELS: Record<string, { verb: string; unit: string }> = {
  read_file: { verb: '读取', unit: '个文件' },
  read_image: { verb: '查看', unit: '张图片' },
  list_directory: { verb: '浏览', unit: '个目录' },
  search_files: { verb: '搜索', unit: '个文件' },
  search_codebase: { verb: '检索', unit: '次代码库' },
  run_command: { verb: '执行', unit: '条命令' },
  run_tests: { verb: '运行', unit: '次测试' },
  create_file: { verb: '创建', unit: '个文件' },
  edit_file: { verb: '编辑', unit: '个文件' },
  delete_file: { verb: '删除', unit: '个文件' },
  read_skill: { verb: '读取技能', unit: '个' },
}

/**
 * 工具名 → 图标（参考图 2：不同操作配不同图标）。
 *
 * 为什么按「工具类型」而不是「执行状态」给图标：
 * 状态（成功/失败/进行中）是**每一行都会变**的临时信息，
 * 类型（读/写/执行）才是这一行「是什么」的稳定信息。
 * 之前每行都是同一个对勾，一屏十几行看起来完全一样，
 * 用户必须逐行读文字才知道做了什么；换成类型图标后可以扫读。
 *
 * 状态改由颜色表达（见 .stepHeadRunning / .stepHeadFailed）。
 * 图标来源：Semi 有线性版的用 Semi，没有的（终端/运行）用自绘。
 */
const TOOL_ICONS: Record<string, (props: { size?: 'small' }) => JSX.Element> = {
  read_file: (p) => <IconFileLinear {...p} />,
  read_image: (p) => <IconFileLinear {...p} />,
  list_directory: (p) => <IconFolderOpenStroked {...p} />,
  search_files: (p) => <IconSearchStroked {...p} />,
  search_codebase: (p) => <IconSearchStroked {...p} />,
  run_command: (p) => <IconTerminalLinear {...p} />,
  run_tests: (p) => <IconPlayLinear {...p} />,
  create_file: (p) => <IconPlusStroked {...p} />,
  edit_file: (p) => <IconEditStroked {...p} />,
  delete_file: (p) => <IconDeleteStroked {...p} />,
  read_skill: (p) => <IconAgentLinear {...p} />,
}

/** 从工具参数里取出人类可读的目标（路径 / 命令），用于单行摘要 */
function toolTarget(tool: UiToolCall): string | null {
  try {
    const args = JSON.parse(tool.args) as Record<string, unknown>
    if (typeof args.path === 'string' && args.path) return args.path
    if (typeof args.command === 'string' && args.command) return args.command
    if (typeof args.query === 'string' && args.query) return args.query
    return null
  } catch {
    return null
  }
}

/**
 * 单个工具步骤（时间线里的一行）。
 *
 * 与旧 ToolFlow 的区别：旧版把所有工具聚合成「已读取 2 个文件」挂在消息末尾，
 * 丢失了执行顺序。这里每个工具是时间线上独立的一步，位置就是它发生的时刻，
 * 点击可展开参数与输出（参考图 1 的 `已读取 2 个文件 ⌄` 单步形态）。
 */
function ToolStep({ tool }: { tool: UiToolCall }) {
  const [expanded, setExpanded] = useState(false)
  const label = TOOL_LABELS[tool.name]
  const target = toolTarget(tool)
  const ToolIcon = TOOL_ICONS[tool.name] ?? ((p: { size?: 'small' }) => <IconFileLinear {...p} />)

  const verb = label ? `${label.verb}` : tool.name
  const summary = target ? `${verb} ${target}` : verb

  return (
    <div className={styles.step} data-tool-id={tool.id}>
      <button
        type="button"
        className={`${styles.stepHead} ${
          tool.status === 'failed'
            ? styles.stepHeadFailed
            : tool.status === 'running'
              ? styles.stepHeadRunning
              : ''
        }`}
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
      >
        <span className={styles.stepStatus}>
          <ToolIcon size="small" />
        </span>
        <span
          className={`${styles.stepText} ${tool.status === 'failed' ? styles.stepTextFail : ''}`}
          title={summary}
        >
          {summary}
        </span>
        {tool.durationMs !== undefined && (
          <span className={styles.stepDuration}>{tool.durationMs}ms</span>
        )}
        <span className={styles.stepChevron}>
          {expanded ? <IconChevronDownStroked size="small" /> : <IconChevronRightStroked size="small" />}
        </span>
      </button>

      {expanded && (
        <div className={styles.stepBody}>
          <pre className={styles.stepPre}>{tool.args}</pre>
          {tool.output && <pre className={styles.stepPre}>{tool.output}</pre>}
          {/*
            工具产生的图片（截图 / 读图）。
            必须渲染出来：AI 能看到这些图（runtime 会另起一条 user 消息
            发给模型），用户也应该能看到——否则「已截取当前页面」之后
            是一片空白，用户无法判断 AI 到底看到了什么。
          */}
          {tool.images && tool.images.length > 0 && (
            <div className={styles.stepImages}>
              {tool.images.map((img, i) => (
                <img
                  key={`${img.path ?? 'shot'}-${i}`}
                  className={styles.stepImage}
                  src={`data:${img.mimeType};base64,${img.data}`}
                  alt={img.path ? `图片：${img.path}` : '工具截图'}
                />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

/**
 * 从工具调用参数里取「命令文本」。
 *
 * run_command 取 command，run_tests 取 script/command（不同执行器字段略有差异）。
 * 取不到时回退工具名，保证条目不空。
 */
function toolCommandLabel(tool: UiToolCall): string {
  try {
    const args = JSON.parse(tool.args) as Record<string, unknown>
    const raw = args.command ?? args.script ?? args.cmd
    if (typeof raw === 'string' && raw.trim()) return raw.trim()
  } catch {
    // 参数不是合法 JSON（流式未收完）时忽略，走回退
  }
  return tool.name === 'run_tests' ? '运行测试' : '执行命令'
}

/** 状态栏面板标识 */
type StatusPanel = 'todos' | 'files' | 'commands'

/**
 * 状态栏「运行中的命令」条目。
 *
 * 两个来源合并后共用一种形态：
 * - terminal：用户在集成终端里手敲的命令，点行可跳到该终端标签
 * - agent：Agent 通过 run_command / run_tests 执行的命令，点行跳到对应工具块
 */
interface RunningCommandItem {
  /** 终端标签 id 或工具调用 id */
  id: string
  /** 命令原文 */
  label: string
  /** 来源展示名（终端 1 / Agent） */
  title: string
  /** 开始时间戳（毫秒）；Agent 命令没有可靠时间，记 0 */
  startedAt: number
  source: 'terminal' | 'agent'
}

/**
 * 输入框上方状态栏（参考图 1/2/3）。
 *
 * 形态：
 *   [≡] [📄] [⌨]      ● 任务已完成，文件需要审查        ⌃
 *   └─ 有内容的图标才显示    └─ 当前面板摘要           └─ 展开/折叠
 *
 * 交互：
 * - 点图标：切换面板（只在多个图标时才有意义）
 * - 点右侧文案：向下弹出面板列表（浮层，不推挤布局）
 * - 命令面板里点某一行：跳转到对应位置（终端标签 / 工具块）
 *
 * 两条硬规则（用户明确要求）：
 * 1. **只有某个面板有内容时才显示对应图标**——没有待办就不显示清单图标，
 *    避免用户点开一个永远是「暂无任务」的空面板。
 * 2. **展开是向下弹出浮层**，不是把状态栏往上撑高——向上撑高会让
 *    图标行跟着位移，看起来像「列表往上拉」。
 */
function StatusBar({
  panel,
  onPanelChange,
  expanded,
  onToggleExpanded,
  todos,
  changes,
  commands,
  onJump,
}: {
  panel: StatusPanel
  onPanelChange: (p: StatusPanel) => void
  expanded: boolean
  onToggleExpanded: () => void
  todos: { todos: UiTodo[]; messageId: string } | null
  changes: { changes: NonNullable<UiMessage['changes']>; messageId: string } | null
  commands: RunningCommandItem[]
  onJump: (item: RunningCommandItem) => void
}) {
  const rootRef = useRef<HTMLDivElement>(null)
  /** 浮层自身，用于「点击外部关闭」时排除 */
  const bodyRef = useRef<HTMLDivElement>(null)
  /**
   * 浮层坐标（fixed，相对视口）。
   *
   * 浮层**向上弹出**（贴在状态栏上沿），不遮挡输入框——这是用户明确要求的方向：
   * 状态栏紧贴输入框，向下弹会盖住用户正在打字的区域。
   *
   * 为什么用 fixed 而不是 absolute：状态栏所在的 .container 是
   * `overflow: hidden`，absolute 溢出会被容器裁剪（规范 §8.14）。
   * fixed 直接贴视口，不受任何祖先裁剪。
   *
   * 用 bottom 定位而非 top：浮层高度随内容变化，bottom 固定能让它
   * 始终贴着状态栏上沿向上生长，不会因为内容多少而上下跳动。
   */
  const [pos, setPos] = useState<{
    left: number
    bottom: number
    width: number
    maxHeight: number
  } | null>(null)

  const placePopover = () => {
    const el = rootRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    /*
     * gap = 0：浮层底边必须与状态栏上沿严丝合缝。
     *
     * 留缝会让两者看起来是「两块独立的东西」——参考图要求的是同一个
     * 连续容器，靠中间那条 1px 分割线区分，不能有间隙。
     */
    const gap = 0
    // 浮层底边贴状态栏上沿：视口底部到状态栏上沿的距离
    const bottom = window.innerHeight - rect.top + gap
    // 上方可用空间，预留 12px 顶部空隙
    const maxHeight = Math.max(120, rect.top - gap - 12)
    setPos({ left: rect.left, bottom, width: rect.width, maxHeight })
  }

  useEffect(() => {
    if (!expanded) return
    placePopover()
    const reposition = () => placePopover()
    window.addEventListener('resize', reposition)
    // 捕获阶段监听滚动：面板内滚动容器滚动时浮层要跟着走
    window.addEventListener('scroll', reposition, true)
    return () => {
      window.removeEventListener('resize', reposition)
      window.removeEventListener('scroll', reposition, true)
    }
  }, [expanded])

  const doneCount = todos?.todos.filter((t) => t.status === 'completed').length ?? 0
  const allDone = todos !== null && todos.todos.length > 0 && doneCount === todos.todos.length
  const fileCount = changes?.changes.files.length ?? 0

  const hasTodos = (todos?.todos.length ?? 0) > 0
  const hasFiles = fileCount > 0
  const hasCommands = commands.length > 0

  /*
   * 展开态点击外部关闭。
   *
   * 浮层向上弹出会盖住消息区；不关会一直挡着用户看对话。
   * Esc 也关——与菜单、消息导航浮层的交互保持一致。
   * 浮层本身用 fixed 定位，已不在 rootRef 的 DOM 子树里，要单独判断。
   */
  useEffect(() => {
    if (!expanded) return
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node
      if (rootRef.current?.contains(target)) return
      if (bodyRef.current?.contains(target)) return
      onToggleExpanded()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onToggleExpanded()
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [expanded, onToggleExpanded])

  /** 右侧摘要文案：按当前面板给出最有信息量的一句话 */
  const summary = (() => {
    if (panel === 'todos') {
      if (!todos) return '暂无任务'
      if (allDone) return '任务已完成'
      const inProgress = todos.todos.some((t) => t.status === 'in_progress')
      return inProgress
        ? `${doneCount}/${todos.todos.length} 个任务已完成`
        : `${todos.todos.length} 个任务待执行`
    }
    if (panel === 'files') {
      return fileCount > 0 ? `${fileCount} 个文件待审查` : '暂无文件变更'
    }
    return commands.length > 0 ? `${commands.length} 个命令运行中` : '没有运行中的命令'
  })()

  /** 右侧状态点：完成用绿、进行中用品牌色、空闲用灰 */
  const dotLevel = (() => {
    if (panel === 'todos') return allDone ? 'done' : hasTodos ? 'active' : 'idle'
    if (panel === 'files') return hasFiles ? 'active' : 'idle'
    return hasCommands ? 'active' : 'idle'
  })()

  /**
   * 图标 tab 列表：**只保留有内容的面板**。
   *
   * 三个都空时父组件不会渲染 StatusBar，所以这里至少有一项。
   */
  const tabs: Array<{ key: StatusPanel; title: string; icon: JSX.Element }> = []
  if (hasTodos) {
    tabs.push({ key: 'todos', title: '任务进度', icon: <IconOrderedListStroked size="small" /> })
  }
  if (hasFiles) {
    tabs.push({ key: 'files', title: '文件变更', icon: <IconFileLinear size="small" /> })
  }
  if (hasCommands) {
    tabs.push({ key: 'commands', title: '后台命令', icon: <IconTerminalLinear size="small" /> })
  }

  return (
    <div
      className={`${styles.statusBar} ${expanded ? styles.statusBarExpanded : ''}`}
      ref={rootRef}
    >
      {/* 有内容才显示图标；只剩一个时它就是当前面板，不需要切换 */}
      {tabs.length > 1 && (
        <div className={styles.statusIcons} role="tablist">
          {tabs.map((tab) => (
            <button
              key={tab.key}
              type="button"
              role="tab"
              aria-selected={panel === tab.key}
              className={`${styles.statusIcon} ${panel === tab.key ? styles.statusIconActive : ''}`}
              title={tab.title}
              onClick={() => onPanelChange(tab.key)}
            >
              {tab.icon}
            </button>
          ))}
        </div>
      )}
      {/* 只有一个面板时，用它的图标作静态标识，保持「图标 + 文案」的形态 */}
      {tabs.length === 1 && (
        <span className={styles.statusIconStatic} title={tabs[0]!.title}>
          {tabs[0]!.icon}
        </span>
      )}

      {/* 右侧摘要：点击向上弹出/收起当前面板 */}
      <button
        type="button"
        className={styles.statusSummary}
        aria-expanded={expanded}
        onClick={onToggleExpanded}
        title={expanded ? '收起' : '展开'}
      >
        <span className={`${styles.statusSummaryDot} ${styles[`statusDot_${dotLevel}`]}`} aria-hidden />
        <span className={styles.statusSummaryText}>{summary}</span>
        <span className={styles.statusChevron}>
          {/* 折叠时箭头向上（提示「点开会向上展开」）；展开时翻转向下（提示「点一下收起」） */}
          <IconChevronDownStroked
            size="small"
            style={{ transform: expanded ? undefined : 'rotate(180deg)' }}
          />
        </span>
      </button>

      {expanded && pos && (
        <div
          ref={bodyRef}
          className={styles.statusBody}
          style={{
            left: pos.left,
            bottom: pos.bottom,
            width: pos.width,
            maxHeight: pos.maxHeight,
          }}
        >
          {panel === 'todos' &&
            (todos ? (
              <TodoList todos={todos.todos} />
            ) : (
              <div className={styles.statusEmpty}>本轮还没有任务清单</div>
            ))}

          {panel === 'files' &&
            (changes ? (
              <FileReviewBody changes={changes.changes} messageId={changes.messageId} />
            ) : (
              <div className={styles.statusEmpty}>本轮没有文件变更</div>
            ))}

          {panel === 'commands' &&
            (commands.length > 0 ? (
              <ul className={styles.statusCmdList}>
                {commands.map((c) => (
                  <li key={c.id}>
                    <button
                      type="button"
                      className={styles.statusCmdRow}
                      title={
                        c.source === 'terminal'
                          ? `在终端中查看：${c.label}`
                          : `跳转到该命令：${c.label}`
                      }
                      onClick={() => onJump(c)}
                    >
                      <IconTerminalLinear size="extra-small" />
                      <span className={styles.statusCmdText}>{c.label}</span>
                      <span className={styles.statusCmdTab}>{c.title}</span>
                      <IconArrowUpRightLinear size="extra-small" />
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <div className={styles.statusEmpty}>没有运行中的命令</div>
            ))}
        </div>
      )}
    </div>
  )
}

/**
 * 任务进度列表（状态栏内的纯列表，不带外层卡片）。
 */
function TodoList({ todos }: { todos: UiTodo[] }) {
  return (
    <ul className={styles.todoList}>
      {todos.map((todo) => (
        <li key={todo.id} className={styles.todoItem}>
          <span
            className={`${styles.todoMark} ${
              todo.status === 'completed'
                ? styles.todoMarkDone
                : todo.status === 'in_progress'
                  ? styles.todoMarkActive
                  : styles.todoMarkPending
            }`}
            aria-hidden
          >
            {todo.status === 'completed' ? <IconTick size="small" /> : null}
          </span>
          <span
            className={`${styles.todoText} ${todo.status === 'completed' ? styles.todoTextDone : ''}`}
          >
            {todo.content}
          </span>
        </li>
      ))}
    </ul>
  )
}

/** 操作徽标（A/M/D） */
const OP_LETTER: Record<'add' | 'mod' | 'del', string> = { add: 'A', mod: 'M', del: 'D' }

/**
 * 文件审查主体（状态栏面板内渲染）。
 *
 * 不含外层卡片容器——状态栏里已经有自己的容器，
 * 再套一层会出现「卡中卡」的双重边框。
 */
function FileReviewBody({
  changes,
  messageId,
}: {
  changes: NonNullable<UiMessage['changes']>
  messageId: string
}) {
  const openFile = useWorkspaceStore((s) => s.openFile)
  const startReview = useCheckpointStore((s) => s.startReview)
  const discard = useCheckpointStore((s) => s.discard)
  const resolveChanges = useChatStore((s) => s.resolveChanges)

  const [busy, setBusy] = useState(false)

  // 已处理：折叠成一行结论
  if (changes.resolved) {
    return (
      <div className={styles.reviewResolved}>
        {changes.resolved === 'kept' ? <IconCheckCircleStroked size="small" /> : <IconRefresh size="small" />}
        <span>
          {changes.resolved === 'kept' ? '已保留' : '已撤销'} {changes.files.length} 个文件的修改
        </span>
      </div>
    )
  }

  /** 全部撤销：按 checkpoint 恢复旧内容 */
  const handleRevert = async () => {
    const api = window.desktopAPI?.fs
    const projectRoot = useWorkspaceStore.getState().projectRoot
    const checkpoint = useCheckpointStore.getState().get(changes.checkpointId)
    if (!api || !projectRoot || !checkpoint) return

    setBusy(true)
    try {
      for (const file of checkpoint.files) {
        if (file.content === null) {
          await api.delete({ root: projectRoot, path: file.path })
        } else {
          await api.writeFile({ root: projectRoot, path: file.path, content: file.content })
        }
      }
      Toast.success(`已撤销 ${changes.files.length} 个文件的修改`)
      discard(changes.checkpointId)
      resolveChanges(messageId, 'reverted')
      await useWorkspaceStore.getState().refreshTree()
    } finally {
      setBusy(false)
    }
  }

  const handleKeep = () => {
    discard(changes.checkpointId)
    resolveChanges(messageId, 'kept')
  }

  return (
    <>
      <div className={styles.reviewHead}>
        <IconFileLinear size="small" />
        <span className={styles.reviewTitle}>{changes.files.length} 个文件待审查</span>
        {/* 总增删行数（参考图 2 的 +19 -6） */}
        {(changes.additions > 0 || changes.deletions > 0) && (
          <span className={styles.reviewDiffStat}>
            <span className={styles.diffAdd}>+{changes.additions}</span>
            <span className={styles.diffDel}>-{changes.deletions}</span>
          </span>
        )}
        <span className={styles.reviewSpacer} />
        <div className={styles.reviewActions}>
          <button
            type="button"
            className={styles.reviewBtn}
            onClick={() => void handleRevert()}
            disabled={busy}
            title="把文件恢复到本轮修改之前"
          >
            全部撤销
          </button>
          <button
            type="button"
            className={`${styles.reviewBtn} ${styles.reviewBtnPrimary}`}
            onClick={handleKeep}
            disabled={busy}
            title="保留修改，丢弃回滚快照"
          >
            全部保留
          </button>
        </div>
      </div>

      <ul className={styles.fileList}>
        {changes.files.map((file) => (
          <li key={file.path} className={styles.fileRow}>
            <button
              type="button"
              className={styles.fileItem}
              title={`打开 ${file.path}`}
              onClick={() => void openFile(file.path)}
            >
              <span className={`${styles.opBadge} ${styles[`op_${file.op}`]}`}>
                {OP_LETTER[file.op]}
              </span>
              <span className={styles.fileName}>{basename(file.path)}</span>
              <span className={styles.filePath}>{file.path}</span>
            </button>
            {/* 逐文件跳转箭头：与 Trae 一致，明确「点这里能打开」 */}
            <button
              type="button"
              className={styles.fileOpen}
              title={`在编辑器中打开 ${file.path}`}
              aria-label={`打开 ${file.path}`}
              onClick={() => void openFile(file.path)}
            >
              <IconArrowUpRightLinear size="extra-small" />
            </button>
          </li>
        ))}
      </ul>

      <div className={styles.reviewFooter}>
        <button
          type="button"
          className={styles.reviewLink}
          onClick={() => startReview(changes.checkpointId)}
        >
          逐块审阅 diff →
        </button>
      </div>
    </>
  )
}

/** 从路径取文件名（用于卡片里「文件名 + 路径」两级展示） */
function basename(path: string): string {
  const idx = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  return idx >= 0 ? path.slice(idx + 1) : path
}
