/**
 * 网络抓取服务（主进程）。
 *
 * 为什么放在主进程而不是渲染层：
 * 1. 渲染层有 CSP `connect-src 'self' http://localhost:*`，直连外网会被拦
 * 2. 主进程能读到最终 URL 与重定向链，SSRF 校验必须基于真实目标
 *
 * 安全红线（SSRF 防护）：
 * - 只允许 http / https
 * - 拒绝回环、私网、链路本地、组播地址（含 IPv6 与 IPv4 映射）
 * - 每次重定向都重新校验（防「公网域名 302 到 127.0.0.1」绕过）
 * - 限制响应大小与超时，防被大文件拖死
 */

import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'

/** 抓取参数 */
export interface FetchPageParams {
  url: string
  /** 超时毫秒，默认 20000 */
  timeoutMs?: number
}

/** 抓取结果 */
export interface FetchPageResult {
  /** 最终 URL（跟随重定向后） */
  url: string
  /** HTTP 状态码 */
  status: number
  /** Content-Type */
  contentType: string
  /** 正文（HTML 已转纯文本；JSON / 纯文本原样） */
  text: string
  /** 是否被截断 */
  truncated: boolean
  /** 原始字节数 */
  bytes: number
}

const DEFAULT_TIMEOUT_MS = 20_000
const MAX_BYTES = 2 * 1024 * 1024
const MAX_TEXT_CHARS = 40_000
const MAX_REDIRECTS = 5

/** 判断 IPv4 是否属于禁止访问的网段 */
function isBlockedIPv4(ip: string): boolean {
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true
  }
  const [a, b] = parts as [number, number, number, number]

  if (a === 0) return true // 0.0.0.0/8
  if (a === 10) return true // 私网
  if (a === 127) return true // 回环
  if (a === 169 && b === 254) return true // 链路本地（含云元数据 169.254.169.254）
  if (a === 172 && b >= 16 && b <= 31) return true // 私网
  if (a === 192 && b === 168) return true // 私网
  if (a === 100 && b >= 64 && b <= 127) return true // CGNAT
  if (a >= 224) return true // 组播 + 保留

  return false
}

/** 判断 IPv6 是否属于禁止访问的网段 */
function isBlockedIPv6(ip: string): boolean {
  const lower = ip.toLowerCase()
  if (lower === '::1' || lower === '::') return true

  /*
   * IPv4 映射地址要拆出来按 IPv4 判。
   *
   * 坑：URL 规范化会把 `[::ffff:127.0.0.1]` 改写成十六进制形式
   * `::ffff:7f00:1`（实测），所以只匹配点分十进制会漏掉——
   * 实测该地址当时被放行并真的发起了连接。
   * 这里两种形式都处理。
   */
  const dotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower)
  if (dotted) return isBlockedIPv4(dotted[1]!)

  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower)
  if (hex) {
    const hi = parseInt(hex[1]!, 16)
    const lo = parseInt(hex[2]!, 16)
    const v4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`
    return isBlockedIPv4(v4)
  }

  if (lower.startsWith('fc') || lower.startsWith('fd')) return true // 唯一本地
  if (lower.startsWith('fe80')) return true // 链路本地
  if (lower.startsWith('ff')) return true // 组播
  return false
}

/**
 * 校验 URL 是否允许访问。
 *
 * 域名要真正解析一次——只做字符串判断会被
 * 「用 A 记录指向 127.0.0.1 的自有域名」绕过。
 */
async function assertSafeUrl(raw: string): Promise<URL> {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error(`URL 格式非法: ${raw}`)
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`只支持 http/https，当前为 ${url.protocol}`)
  }

  const host = url.hostname.replace(/^\[|\]$/g, '')

  if (isIP(host)) {
    const blocked = isIP(host) === 6 ? isBlockedIPv6(host) : isBlockedIPv4(host)
    if (blocked) throw new Error(`禁止访问内网地址: ${host}`)
    return url
  }

  // 域名：解析后逐个校验（防 DNS 指向内网）
  let addresses: Array<{ address: string }>
  try {
    addresses = await lookup(host, { all: true })
  } catch {
    throw new Error(`域名解析失败: ${host}`)
  }
  if (addresses.length === 0) {
    throw new Error(`域名无解析结果: ${host}`)
  }
  for (const { address } of addresses) {
    const blocked = isIP(address) === 6 ? isBlockedIPv6(address) : isBlockedIPv4(address)
    if (blocked) {
      throw new Error(`域名 ${host} 解析到内网地址 ${address}，已拒绝`)
    }
  }

  return url
}

/** HTML → 纯文本（去脚本/样式/标签，压缩空白，保留基本分段） */
function htmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\/(p|div|section|article|li|tr|h[1-6]|blockquote|pre)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * 抓取网页并转为可读文本。
 *
 * 重定向手动跟随而不是交给 fetch：每一跳都要重新做 SSRF 校验，
 * 否则「公网域名 302 → 127.0.0.1」就能绕过首次检查。
 */
export async function fetchPage(params: FetchPageParams): Promise<FetchPageResult> {
  const timeoutMs = params.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)

  try {
    let current = await assertSafeUrl(params.url)
    let response: Response | null = null

    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const res = await fetch(current.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          Accept: 'text/html,application/xhtml+xml,application/json,text/plain;q=0.9,*/*;q=0.8',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        },
      })

      const location = res.headers.get('location')
      if (res.status >= 300 && res.status < 400 && location) {
        if (hop === MAX_REDIRECTS) {
          throw new Error(`重定向次数超过上限（${MAX_REDIRECTS}）`)
        }
        const next = new URL(location, current)
        current = await assertSafeUrl(next.toString())
        continue
      }

      response = res
      break
    }

    if (!response) {
      throw new Error('重定向链异常，未取到响应')
    }

    const contentType = response.headers.get('content-type') ?? ''

    // 二进制内容不抓（PDF/图片交给专用工具）
    if (/^(image|audio|video|application\/(pdf|zip|octet-stream))/i.test(contentType)) {
      throw new Error(`不支持抓取二进制内容（${contentType}），请用专用工具处理`)
    }

    const buffer = await response.arrayBuffer()
    const bytes = buffer.byteLength
    if (bytes > MAX_BYTES) {
      throw new Error(`响应过大（${(bytes / 1024 / 1024).toFixed(1)}MB），超过 2MB 上限`)
    }

    const raw = new TextDecoder('utf-8').decode(buffer)
    const isHtml = /html/i.test(contentType)
    const text = isHtml ? htmlToText(raw) : raw.trim()
    const truncated = text.length > MAX_TEXT_CHARS

    return {
      url: current.toString(),
      status: response.status,
      contentType,
      text: truncated ? `${text.slice(0, MAX_TEXT_CHARS)}\n…（内容已截断）` : text,
      truncated,
      bytes,
    }
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error(`抓取超时（${timeoutMs}ms）`)
    }
    throw err
  } finally {
    clearTimeout(timer)
  }
}
