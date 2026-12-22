/**
 * 文件操作工具定义。
 *
 * 注意：这里只定义 schema，不实现。执行由各端 ToolExecutor 负责。
 *
 * 描述撰写原则（从 Trae 的工具约定移植）：
 * 1. 说清「什么时候用」，更要说清「什么时候**不要**用」——模型拿错工具
 *    比拿不到工具更糟：它会在错误的方向上反复尝试。
 * 2. 把容易混淆的相邻工具直接点名（如 read_file 不要读办公文档）。
 * 3. 硬约束写进参数描述，而不是靠系统提示词祈求遵守。
 */

import type { ToolEntry } from '../types.js'

export const fileTools: ToolEntry[] = [
  {
    meta: { risk: 'safe', parallelizable: true },
    definition: {
      type: 'function',
      function: {
        name: 'read_file',
        description:
          '读取文本文件内容（代码 / 配置 / Markdown）。大文件用大 limit 一次性分段读（建议 ≥400 行），不要小步连读。只读文本：.xlsx/.xls/.csv/.pdf/.docx/.pptx 等二进制格式会直接报错，不要用它读办公文档。要看图片（截图 / 设计稿 / 图表）请用 read_image。想确认某个字符串在哪些文件出现，用 search_codebase 而不是逐个 read_file。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '项目相对路径' },
            offset: { type: 'number', description: '起始行号（从 0 开始）' },
            limit: { type: 'number', description: '读取行数，建议 ≥400' },
          },
          required: ['path'],
        },
      },
    },
  },
  {
    meta: { risk: 'safe' },
    definition: {
      type: 'function',
      function: {
        name: 'read_image',
        description:
          '读取项目内的图片（png / jpg / jpeg / gif / webp / bmp），用于查看界面截图、设计稿、报错截图、架构图。只支持这几种位图格式，SVG 是文本请用 read_file。单张上限 8MB。读完后图片会作为独立消息发给你，同一张图不要重复读。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '图片的项目相对路径' },
          },
          required: ['path'],
        },
      },
    },
  },
  {
    meta: { risk: 'modify' },
    definition: {
      type: 'function',
      function: {
        name: 'create_file',
        description:
          '创建新文件。若目标已存在且内容不同会拒绝——改已有文件请用 edit_file，不要用 create_file 覆盖（那会丢掉未被写入的部分）。新建空目录请用 create_directory。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '项目相对路径' },
            content: { type: 'string', description: '文件完整内容' },
          },
          required: ['path', 'content'],
        },
      },
    },
  },
  {
    meta: { risk: 'modify' },
    definition: {
      type: 'function',
      function: {
        name: 'edit_file',
        description:
          '编辑已有文件：把 old_text 替换为 new_text。old_text 必须与文件内容逐字一致（含缩进与换行）。默认要求 old_text 唯一出现；确实要改多处时显式传 replace_all=true。改文件前不必先 read_file 全文——先用 search_codebase 定位到具体位置，能省掉整文件进上下文的成本。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '项目相对路径' },
            old_text: { type: 'string', description: '要替换的原文，必须逐字匹配（含缩进）' },
            new_text: { type: 'string', description: '替换后的新文本' },
            replace_all: {
              type: 'boolean',
              description: '是否替换所有出现位置，默认 false（出现多次会报错并要求提供更长上下文）',
            },
          },
          required: ['path', 'old_text', 'new_text'],
        },
      },
    },
  },
  {
    meta: { risk: 'dangerous' },
    definition: {
      type: 'function',
      function: {
        name: 'delete_file',
        description:
          '删除文件。不可撤销，执行前会要求用户确认。只删单个文件：删空目录请用 run_command 的 rmdir，改名请用 rename_file（不要 delete + create，那会丢 git 历史）。删除前先说明影响。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '项目相对路径' },
          },
          required: ['path'],
        },
      },
    },
  },
  {
    meta: { risk: 'safe', parallelizable: true },
    definition: {
      type: 'function',
      function: {
        name: 'list_directory',
        description:
          '列出单个目录的直接内容（文件和子目录，不递归）。项目结构已在系统提示词中给出，通常不需要调用。不要用它递归遍历整个目录树——找特定文件用 search_files，找代码内容用 search_codebase。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '项目相对路径，默认为根目录' },
          },
          required: [],
        },
      },
    },
  },
  {
    meta: { risk: 'safe', parallelizable: true },
    definition: {
      type: 'function',
      function: {
        name: 'diff_files',
        description:
          '对比两个文件的差异（本地确定性 LCS diff，内容不进入模型上下文，不消耗 token）。用于「核对写入结果是否符合预期」「比较两个版本」。比对任务必须用此工具，不要 read_file 全文后人工逐字核对——那样两份全文都进上下文，既贵又容易因长文被压缩而判断出错。',
        parameters: {
          type: 'object',
          properties: {
            path_a: { type: 'string', description: '文件 A 的项目相对路径' },
            path_b: { type: 'string', description: '文件 B 的项目相对路径' },
            max_blocks: { type: 'number', description: '最多返回的差异块数，默认 20' },
          },
          required: ['path_a', 'path_b'],
        },
      },
    },
  },
  {
    meta: { risk: 'modify' },
    definition: {
      type: 'function',
      function: {
        name: 'rename_file',
        description:
          '重命名或移动文件/目录。优先用它改名，不要用 delete_file + create_file——那样会丢失 git 历史，也会让变更记录变成「删除 + 新增」。目标父目录不存在时会自动创建。',
        parameters: {
          type: 'object',
          properties: {
            from: { type: 'string', description: '原路径（项目相对路径）' },
            to: { type: 'string', description: '新路径（项目相对路径，父目录不存在会自动创建）' },
          },
          required: ['from', 'to'],
        },
      },
    },
  },
  {
    meta: { risk: 'modify' },
    definition: {
      type: 'function',
      function: {
        name: 'create_directory',
        description: '创建目录（递归，已存在则忽略）。只建目录：建文件用 create_file（会自动创建父目录，多数情况下不需要单独调它）。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '目录路径（项目相对路径）' },
          },
          required: ['path'],
        },
      },
    },
  },
]
