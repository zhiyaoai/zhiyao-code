/**
 * 交互与 Agent 协作工具定义。
 */

import type { ToolEntry } from '../types.js'

export const interactionTools: ToolEntry[] = [
  {
    meta: { risk: 'safe' },
    definition: {
      type: 'function',
      function: {
        name: 'todo_write',
        description:
          '维护当前任务的待办列表，用于多步骤任务的进度跟踪。需要 3 步以上的任务才用；简单任务不要建清单（那是噪音）。每次调用必须传**完整列表**（不是增量），已完成的项标 completed。',
        parameters: {
          type: 'object',
          properties: {
            todos: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string', description: '步骤唯一标识，如 "1" / "2" / "setup"' },
                  content: { type: 'string', description: '步骤描述' },
                  status: {
                    type: 'string',
                    enum: ['pending', 'in_progress', 'completed'],
                    description: '状态：待执行 / 执行中 / 已完成',
                  },
                },
                required: ['id', 'content', 'status'],
              },
            },
          },
          required: ['todos'],
        },
      },
    },
  },
  {
    meta: { risk: 'safe' },
    definition: {
      type: 'function',
      function: {
        name: 'ask_user',
        description:
          '向用户提问并等待回答。用于：需求有歧义、要做影响面大的决定（删除文件、改公共接口）、有多种合理方案需要用户选择。**不要**问能自己查证的事（代码怎么写的、依赖什么版本）——那用工具查。也不要一次问多个问题，一次一个。',
        parameters: {
          type: 'object',
          properties: {
            question: { type: 'string', description: '要问的问题，一次只问一个' },
            options: {
              type: 'array',
              items: { type: 'string' },
              description: '可选项（2~4 个）。留空则让用户自由输入',
            },
          },
          required: ['question'],
        },
      },
    },
  },
]

export const agentTools: ToolEntry[] = [
  {
    meta: { risk: 'safe' },
    definition: {
      type: 'function',
      function: {
        name: 'memory',
        description:
          '读写用户的长期记忆与规则（跨会话持久）。**什么时候用**：用户明确表达偏好或约束时（「以后都用 TypeScript」「这个项目不要用 class 组件」「提交信息写中文」），用 action=write 记下来，下次对话会自动生效；需要确认之前记过什么时用 action=read 或 list。**不要**用它记临时信息（当前任务进度用 todo_write）、不要记能从代码里查到的事实（依赖版本、目录结构）。',
        parameters: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              enum: ['read', 'write', 'list', 'delete'],
              description:
                'read=读取启用中的记忆（按 scope/category 过滤）；write=写入一条；list=列出全部；delete=删除（需 memory_id）',
            },
            scope: {
              type: 'string',
              enum: ['user', 'project', 'rule'],
              description:
                'user=用户级偏好（跨项目）；project=项目级规则（仅当前项目）；rule=硬性规则（优先级最高）。默认 user',
            },
            category: {
              type: 'string',
              enum: ['preference', 'fact', 'habit', 'rule', 'note'],
              description: '分类，默认 preference',
            },
            content: {
              type: 'string',
              description: '记忆正文（write 必填）。一句话说清，如「用户偏好函数式风格，避免 class 组件」',
            },
            project_path: {
              type: 'string',
              description: 'scope=project 时的项目路径，不传则用当前项目根目录',
            },
            memory_id: { type: 'number', description: 'delete 操作要删除的记忆 id' },
          },
          required: ['action'],
        },
      },
    },
  },
  {
    meta: { risk: 'safe', timeoutMs: 600_000 },
    definition: {
      type: 'function',
      function: {
        name: 'call_agent',
        description:
          '把子任务委派给独立上下文的子代理，主对话只收结构化摘要。**用于节省上下文**：需要读很多文件才能回答的调研、或需要批量改多个文件的任务，用它代替自己在主对话里逐个读改。子代理看不到本对话历史，task 必须自包含（目标 / 验收标准 / 涉及文件 / 约束）。**不要**用它做小事（读 1-2 个文件、单文件小改）——直接自己做更快。',
        parameters: {
          type: 'object',
          properties: {
            task: {
              type: 'string',
              description:
                '子任务描述，必须自包含：要做什么、验收标准、涉及哪些文件或目录、有什么约束。子代理看不到本对话。',
            },
            mode: {
              type: 'string',
              enum: ['research', 'refactor', 'general'],
              description:
                'research=只读调研（多文件信息收集、提取字段清单）；refactor=批量改造（≥3 文件同风格重构，可读写并自验）；general=通用（需要跑命令验证的复杂子任务）',
            },
            context: {
              type: 'string',
              description: '可选补充上下文（前序决策摘要、已知结论），会拼在 task 前面',
            },
          },
          required: ['task', 'mode'],
        },
      },
    },
  },
  {
    /*
     * read_skill：技能正文的按需加载入口。
     *
     * 系统提示里只常驻技能的 name + description（便宜），
     * 模型判断某技能相关时才调这个工具读全文——
     * 与 Trae / Claude Skills 的两阶段加载一致。
     *
     * 风险按 safe：只读技能目录下的 Markdown，不触碰项目文件。
     */
    meta: { risk: 'safe' },
    definition: {
      type: 'function',
      function: {
        name: 'read_skill',
        description:
          '读取一个技能（Skill）的完整操作说明。系统提示里只列出了技能的 name 与 description；当某个技能与当前任务相关时，必须先调用本工具读到全文再照它执行，不要凭 description 猜测内容。技能通常会在正文里指定要先读哪些参考文档，按它说的用 file 参数继续读。',
        parameters: {
          type: 'object',
          properties: {
            name: {
              type: 'string',
              description: '技能名（系统提示「可用技能」列表里的 name，不是目录名）',
            },
            file: {
              type: 'string',
              description:
                '可选：技能目录内的相对 Markdown 路径（如 references/api.md）。省略则读取技能主文件 SKILL.md',
            },
          },
          required: ['name'],
        },
      },
    },
  },
]
