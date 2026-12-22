/**
 * 联网检索工具定义。
 *
 * 两个工具是配套的：search 只给摘要，fetch 才能读全文。
 * 搜索出口在服务端（Key / IP 池 / 风控），抓取在主进程（SSRF 防护）。
 *
 * 共同边界：**只在本地代码无法回答时使用**。项目内已有的代码、配置、
 * 依赖版本一律用 search_codebase / read_file 查，不要联网。
 */

import type { ToolEntry } from '../types.js'

export const webTools: ToolEntry[] = [
  {
    meta: { risk: 'safe', parallelizable: true, timeoutMs: 30_000 },
    definition: {
      type: 'function',
      function: {
        name: 'web_search',
        description:
          '联网搜索公开信息（技术文档、报错原因、版本变更、竞品资料）。返回标题 + 链接 + 摘要。只在本地代码不足以回答时使用——不要用它查项目内已有代码。需要读某个结果页的全文时，再对它的 url 调 web_fetch。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '搜索关键词' },
            max_results: { type: 'number', description: '返回条数，默认 8，上限 20' },
          },
          required: ['query'],
        },
      },
    },
  },
  {
    meta: { risk: 'safe', parallelizable: true, timeoutMs: 30_000 },
    definition: {
      type: 'function',
      function: {
        name: 'web_fetch',
        description:
          '抓取网页正文并转为纯文本。web_search 只返回摘要，需要读全文（官方文档、GitHub issue、报错讨论）时用它。只支持 http/https 公网地址，内网地址会被拒绝；二进制内容（PDF/图片）不支持。不要用它抓项目内的本地文件——那用 read_file。',
        parameters: {
          type: 'object',
          properties: {
            url: { type: 'string', description: '完整网址，如 https://example.com/docs' },
          },
          required: ['url'],
        },
      },
    },
  },
]
