/**
 * 按点号路径写入请求体（BYOK 直连用）。
 *
 * 与后端 `app/utils/params.py` 一一对应：用户自己填「思考强度参数名」，
 * 这种自定义字段名最容易出漏洞，因此两端必须用同一套白名单规则。
 *
 * 安全边界（每条都对应真实攻击面）：
 * 1. 段名只允许 ASCII 标识符 → 排除引号、空格、`$`、`[` 等注入字符
 * 2. 拒绝 `__proto__` / `prototype` / `constructor` → 防原型污染
 *    （JS 特有：写进普通对象会污染 Object.prototype，必须显式拒绝）
 * 3. 限制路径深度与总长度 → 防止构造超深对象耗尽内存
 * 4. 值只允许标量 → 禁止用嵌套对象覆盖协议字段
 * 5. 只写 body：本函数拿到的永远是请求体对象，不碰 headers / url
 */

/** 单个路径段：ASCII 标识符 */
const SEGMENT_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/

/** 原型污染保留字（小写比较） */
const FORBIDDEN_SEGMENTS = new Set(['__proto__', 'prototype', 'constructor'])

/** 最大嵌套深度：四层足够覆盖 generationConfig.thinkingConfig.thinkingBudget */
const MAX_PATH_DEPTH = 4

/** 参数名总长度上限（含点号） */
const MAX_PATH_LENGTH = 200

/** 参数路径非法 */
export class InvalidParamPathError extends Error {}

/** 校验点号路径，返回分段列表；非法时抛错 */
export function validateParamPath(path: string): string[] {
  if (typeof path !== 'string') throw new InvalidParamPathError('参数名必须是字符串')
  const trimmed = path.trim()
  if (!trimmed) throw new InvalidParamPathError('参数名不能为空')
  if (trimmed.length > MAX_PATH_LENGTH) {
    throw new InvalidParamPathError(`参数名过长（最多 ${MAX_PATH_LENGTH} 字符）`)
  }

  const segments = trimmed.split('.')
  if (segments.length > MAX_PATH_DEPTH) {
    throw new InvalidParamPathError(`参数名最多 ${MAX_PATH_DEPTH} 层（用点号分隔）`)
  }

  for (const seg of segments) {
    if (!SEGMENT_RE.test(seg)) {
      throw new InvalidParamPathError(
        `参数名不合法：'${seg}'。每段只允许字母、数字、下划线，且不能以数字开头`,
      )
    }
    if (FORBIDDEN_SEGMENTS.has(seg.toLowerCase())) {
      throw new InvalidParamPathError(`参数名不允许使用保留字：'${seg}'`)
    }
  }

  return segments
}

/**
 * 把 value 写入 body 的 path 位置（原地修改）。
 *
 * 中间层不存在时自动建空对象；已存在但不是对象时抛错而不是覆盖——
 * 静默覆盖会把请求结构改坏，报错才能让用户知道参数名填错了。
 */
export function setBodyParam(
  body: Record<string, unknown>,
  path: string,
  value: string | number | boolean,
): void {
  if (value !== null && typeof value === 'object') {
    throw new InvalidParamPathError('参数值只允许字符串、数字或布尔值')
  }

  const segments = validateParamPath(path)
  let cursor: Record<string, unknown> = body

  for (const seg of segments.slice(0, -1)) {
    const existing = cursor[seg]
    if (existing === undefined) {
      const child: Record<string, unknown> = {}
      cursor[seg] = child
      cursor = child
    } else if (existing !== null && typeof existing === 'object' && !Array.isArray(existing)) {
      cursor = existing as Record<string, unknown>
    } else {
      throw new InvalidParamPathError(`路径 '${seg}' 已被占用且不是对象，无法继续写入`)
    }
  }

  cursor[segments[segments.length - 1]!] = value
}

/**
 * 把可选值文本转成合适的 JSON 类型。
 *
 * 布尔与数字要按类型发出去：Anthropic 的 budget_tokens 必须是数字，
 * 传 "1024" 字符串会被判参数错误；enable_thinking 同理必须是 true。
 */
export function coerceValue(text: string): string | number | boolean {
  const lowered = text.trim().toLowerCase()
  if (lowered === 'true') return true
  if (lowered === 'false') return false
  // 纯整数（含负号）才转数字，避免把 "1e5" / "0x10" 之类误判
  if (/^-?\d{1,9}$/.test(lowered)) return Number(lowered)
  return text
}
