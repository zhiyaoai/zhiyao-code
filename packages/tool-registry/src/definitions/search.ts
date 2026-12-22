/**
 * 搜索工具定义。
 *
 * 三个工具是三种检索，不要混用：
 * - search_files：按**文件名/路径**找文件（Glob 语义，不读内容）
 * - search_codebase：按**内容**检索（关键词/符号/正则）
 * - find_symbol：按**符号名**定位定义点（需要索引）
 *
 * 合并会出问题：用户说「找 Button.tsx」时，如果工具只能搜内容，
 * 模型就会去搜字符串 "Button.tsx"，永远搜不到文件本身。
 */

import type { ToolEntry } from '../types.js'

export const searchTools: ToolEntry[] = [
  {
    meta: { risk: 'safe', parallelizable: true },
    definition: {
      type: 'function',
      function: {
        name: 'search_files',
        description:
          '按文件名/路径查找文件（不读文件内容，比内容检索快一个数量级）。知道文件名或扩展名但不知道位置时用它。支持通配符 * 和 ?（如 "*.test.ts"、"Button*.tsx"）；不含通配符时按路径子串匹配。结果按修改时间倒序。想按内容找请用 search_codebase，不要用本工具搜字符串。',
        parameters: {
          type: 'object',
          properties: {
            pattern: {
              type: 'string',
              description: '文件名模式，如 "useChatStore"、"*.test.ts"、"Button*.tsx"',
            },
            path: { type: 'string', description: '搜索起点目录（项目相对路径），默认项目根' },
            limit: { type: 'number', description: '返回条数上限，默认 100' },
            include_dirs: { type: 'boolean', description: '是否包含目录，默认 false' },
          },
          required: ['pattern'],
        },
      },
    },
  },
  {
    meta: { risk: 'safe', parallelizable: true },
    definition: {
      type: 'function',
      function: {
        name: 'search_codebase',
        description:
          '在文件内容中检索（关键词/符号/正则，大小写不敏感）。用于定位「哪里定义/调用了 xxx」。读文件前先用它定位，不要盲目逐个读。只想知道「哪些文件涉及」时传 output_mode=files_only，想看总量时传 count，能大幅省上下文。注意：它返回的是内容命中，不是文件列表——按文件名找请用 search_files。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '搜索关键词或正则表达式' },
            path: { type: 'string', description: '搜索起点目录（项目相对路径），默认项目根' },
            glob: { type: 'string', description: '只搜匹配的文件名，如 "*.ts"、"*.{ts,tsx}"' },
            limit: { type: 'number', description: '返回条数上限，默认 50' },
            context_lines: {
              type: 'number',
              description: '每个命中行前后各返回几行上下文（0~5），默认 0。看单行判断不了语义时用它',
            },
            regex: { type: 'boolean', description: '是否按正则解析，默认 false（字面量）' },
            case_sensitive: { type: 'boolean', description: '是否区分大小写，默认 false' },
            whole_word: { type: 'boolean', description: '是否全词匹配，默认 false' },
            output_mode: {
              type: 'string',
              enum: ['content', 'files_only', 'count'],
              description:
                '输出形态：content=命中行（默认）；files_only=只列文件路径（省上下文）；count=只给总数与文件数',
            },
          },
          required: ['query'],
        },
      },
    },
  },
  {
    meta: { risk: 'safe', parallelizable: true },
    definition: {
      type: 'function',
      function: {
        name: 'find_symbol',
        description:
          '按符号名查找定义位置（函数/类/接口/类型/枚举）。比 search_codebase 更准：只返回真正的定义点，不含调用点。用于「xxx 定义在哪」。需要索引已构建；未构建时会提示，此时改用 search_codebase。',
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string', description: '符号名，如 useChatStore、AgentRuntime' },
          },
          required: ['name'],
        },
      },
    },
  },
]
