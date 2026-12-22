/**
 * 命令风险分类与审批判定。
 *
 * 对应 docs/04-Agent运行时.md §5。
 *
 * 设计参考 Trae 的 `command_safety/is_dangerous_command.rs`（从其安装包
 * 二进制中还原出的判定维度）：
 * 1. **保护路径**：系统目录、设备文件、临时目录
 * 2. **破坏性命令**：跨平台覆盖 Unix 与 PowerShell 两套写法
 * 3. **复合命令拆分**：`cd x && rm -rf *` 必须逐段判定，不能只看首段
 * 4. **fail-closed**：判定不确定时按更危险处理，宁可多拦
 *
 * 未复刻的部分（有意为之）：
 * - LLM 评审员（Trae 的 Guardian）：需要额外一次模型调用，成本高，
 *   且当前产品是单机自用，人工审批已足够
 * - 沙箱隔离：属于进程级隔离，与当前"本地直接执行"的架构冲突
 *
 * 红线：dangerous 级别在任何审批模式下都必须确认，不允许被 full 模式跳过。
 */

import type { RiskLevel } from '@zywork/tool-registry'

/**
 * 受保护路径：对这些位置的写/删视为危险。
 *
 * 来自 Trae 的保护清单，去掉了与 IDE 无关的项（/dev/* 设备文件
 * 在 Windows 下不存在，但保留以兼容 macOS/Linux）。
 */
const PROTECTED_PATH_PATTERNS: RegExp[] = [
  /^\/$/, // 根目录本身
  /^\/\*$/, // /*
  /^\/dev([\\/]|$)/i,
  /^\/etc([\\/]|$)/i,
  /^\/usr([\\/]|$)/i,
  /^\/bin([\\/]|$)/i,
  /^\/sbin([\\/]|$)/i,
  /^\/var([\\/]|$)/i,
  /^\/tmp([\\/]|$)/i,
  /^\/var\/tmp/i,
  /^\/var\/folders/i,
  /^[a-z]:[\\/]?$/i, // C:\ 或 C: 或 C:/
  /^[a-z]:[\\/]windows([\\/]|$)/i,
  /^[a-z]:[\\/]program files([\\/]|$)/i,
  /^\\windows\\temp/i,
  /^~([\\/]|$)/, // ~ 、~/ 、~\
  /^%tmpdir%/i,
  /^%temp%/i,
]

/** 破坏性命令关键词：命中即 dangerous，不看路径 */
const DESTRUCTIVE_KEYWORDS: RegExp[] = [
  /\bmkfs\b/i,
  /\bdd\s+if=/i,
  /:\(\)\s*\{.*\};\s*:/, // fork bomb
  /\bshutdown\b/i,
  /\breboot\b/i,
  /\bformat\s+[a-z]:/i,
  /\bdrop\s+(table|database)\b/i,
  /\btruncate\s+table\b/i,
]

/**
 * 删除/移动类命令（含 PowerShell 写法）。
 *
 * 与 Trae 一致：`rm` / `del` / `Remove-Item` / `mv` / `Move-Item`
 * 都算「可能造成数据丢失」，需要进一步看目标路径。
 */
const REMOVE_COMMANDS = /\b(rm|rmdir|del|erase|Remove-Item|ri|rd|mv|Move-Item)\b/i

/**
 * 复合命令分隔符。
 *
 * 为什么必须拆分：`cd src && rm -rf *` 的首段是 `cd src`（safe），
 * 只看首段会整个放行——这是原实现最危险的漏洞。
 */
const COMMAND_SEPARATORS = /(?:&&|\|\||;|\n|\|)/

/** 修改类命令模式：auto 模式下需确认 */
const MODIFY_PATTERNS: RegExp[] = [
  /\bnpm\s+(install|uninstall|i|un|remove|update)\b/i,
  /\bpnpm\s+(install|add|remove|uninstall|update)\b/i,
  /\byarn\s+(install|add|remove|upgrade)\b/i,
  /\bpip3?\s+(install|uninstall)\b/i,
  /\bgit\s+(commit|add|checkout|switch|merge|rebase|cherry-pick|stash|tag)\b/i,
  /\bmkdir\b/i,
  /\bNew-Item\b/i,
  /\b(rm|rmdir|del|erase|Remove-Item|ri|rd|mv|Move-Item|cp|Copy-Item|touch|Set-Content|Out-File|tee)\b/i,
  /\bsed\s+-i\b/i,
  /\bchmod\b/i,
  /\bchown\b/i,
]

/** 判断单个路径是否为受保护位置 */
function isProtectedPath(target: string): boolean {
  const cleaned = target.trim().replace(/^["']|["']$/g, '')
  if (!cleaned) return false
  return PROTECTED_PATH_PATTERNS.some((re) => re.test(cleaned))
}

/**
 * 判定单段命令（已按分隔符拆开）。
 *
 * 顺序很重要：破坏性关键词 → 删除类 + 保护路径 → 修改类。
 */
function classifySegment(segment: string): RiskLevel {
  const seg = segment.trim()
  if (!seg) return 'safe'

  // 1. 破坏性关键词：无条件危险
  for (const re of DESTRUCTIVE_KEYWORDS) {
    if (re.test(seg)) return 'dangerous'
  }

  // 2. git 破坏性操作
  if (/\bgit\s+push\b/i.test(seg) && /--force\b/i.test(seg)) return 'dangerous'
  if (/\bgit\s+reset\s+--hard\b/i.test(seg)) return 'dangerous'
  if (/\bgit\s+clean\b/i.test(seg) && /\s-[a-z]*f/i.test(seg)) return 'dangerous'

  // 3. 删除/移动类：看目标路径
  const removeMatch = REMOVE_COMMANDS.exec(seg)
  if (removeMatch) {
    /*
     * 取命令词**之后**的参数作为目标。
     *
     * 不能用 slice(1)：命令词未必在首位——`xargs rm -rf` 里 rm 是第 2 个词。
     * 按匹配位置切分才能覆盖管道/xargs 这类间接调用。
     */
    const afterCmd = seg.slice(removeMatch.index + removeMatch[0].length)
    const tokens = afterCmd.split(/\s+/).filter(Boolean)
    // 去掉 flag（-rf / --recursive）与 PowerShell 单字母开关（/s /q）
    const targets = tokens.filter((a) => !a.startsWith('-') && !/^\/[a-z]$/i.test(a))

    /*
     * 没有任何目标（如裸 `rm`、`xargs rm -rf`）：按危险处理。
     * `rm -rf *` 同理——通配符等于"删掉匹配到的全部"，不能因为
     * 路径是相对的就放行。
     */
    if (targets.length === 0) return 'dangerous'
    if (targets.some((t) => /[*?]$/.test(t) || t === '.' || t === './' || t === '..')) {
      return 'dangerous'
    }
    if (targets.some((t) => isProtectedPath(t))) return 'dangerous'
    /*
     * 带空格的路径（`C:\Program Files`）会被 split 拆成两个 token，
     * 逐个匹配必然失败。这里剥掉 flag 后对整段再判一次。
     */
    const joinedTarget = tokens.filter((t) => !t.startsWith('-')).join(' ').trim()
    if (joinedTarget && isProtectedPath(joinedTarget)) return 'dangerous'
  }

  // 4. 修改类
  for (const re of MODIFY_PATTERNS) {
    if (re.test(seg)) return 'modify'
  }

  return 'safe'
}

/**
 * 判断命令风险等级。
 *
 * 复合命令（`a && b; c`）逐段判定，取最高风险——
 * 这与 Trae 的 fail-closed 一致：任一段危险，整条命令就危险。
 */
export function classifyCommand(command: string): RiskLevel {
  const cmd = command.trim()
  if (!cmd) return 'safe'

  /*
   * 先对**整串**做一次破坏性检查。
   *
   * fork bomb（`:(){ :|:& };:`）本身包含 `|` 和 `;`，若先拆分会被切碎，
   * 任何一段都不再像 fork bomb。同理适用于其他依赖完整语法结构的模式。
   */
  for (const re of DESTRUCTIVE_KEYWORDS) {
    if (re.test(cmd)) return 'dangerous'
  }

  const segments = cmd.split(COMMAND_SEPARATORS)
  let highest: RiskLevel = 'safe'

  for (const segment of segments) {
    const risk = classifySegment(segment)
    if (risk === 'dangerous') return 'dangerous'
    if (risk === 'modify') highest = 'modify'
  }

  return highest
}

/**
 * 根据审批模式与风险等级，判定是否需要人工确认。
 *
 * | 模式 | safe | modify | dangerous |
 * |---|---|---|---|
 * | manual | 放行 | 需确认 | 需确认 |
 * | auto | 放行 | 需确认 | 需确认 |
 * | full | 放行 | 放行 | **需确认** |
 *
 * manual 对 safe 放行：只读工具（read_file / list_directory / search_*）
 * 不产生任何副作用，弹审批只会打断流程。UI 上「手动确认」的说明也是
 * 「所有写文件与命令执行都需你确认」，与这里一致。
 */
export function needsApproval(mode: 'manual' | 'auto' | 'full', risk: RiskLevel): boolean {
  // 红线：危险操作任何模式都必须确认
  if (risk === 'dangerous') return true

  switch (mode) {
    case 'manual':
      // 只读放行，写入/变更需确认
      return risk !== 'safe'
    case 'auto':
      return risk === 'modify'
    case 'full':
      return false
  }
}

/** 生成人类可读的风险说明 */
export function describeRisk(toolName: string, risk: RiskLevel): string {
  switch (risk) {
    case 'dangerous':
      return `「${toolName}」属于危险操作，可能造成不可逆的数据丢失，请确认后再执行。`
    case 'modify':
      return `「${toolName}」会修改项目文件或执行变更命令。`
    case 'safe':
      return `「${toolName}」为只读操作。`
  }
}
