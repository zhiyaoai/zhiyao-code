/**
 * Git 工具定义。
 *
 * 与旧版的关键差异：旧版 Git 是内存快照模拟，新版全部走真实 git 命令。
 *
 * 分工：读（status / diff / branch）随时可用；写（stage / commit）
 * 会改变仓库状态，提交前必须先用 git_status 确认范围。
 */

import type { ToolEntry } from '../types.js'

export const gitTools: ToolEntry[] = [
  {
    meta: { risk: 'safe', parallelizable: true },
    definition: {
      type: 'function',
      function: {
        name: 'git_status',
        description:
          '查看工作区状态（分支名 + 每个文件的暂存/工作区状态）。提交前必须先用它确认要提交哪些文件，不要盲目 git_stage ["."]。想知道「具体改了什么」用 git_diff。',
        parameters: {
          type: 'object',
          properties: {},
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
        name: 'git_diff',
        description:
          '查看未提交的变更内容（unified diff）。可指定单个文件，也可看暂存区差异。只想看「改了哪些文件」用 git_status（更短）；要看「具体改了什么行」才用它。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '文件路径，留空查看全部' },
            staged: { type: 'boolean', description: '是否查看已暂存的变更，默认 false' },
          },
          required: [],
        },
      },
    },
  },
  {
    meta: { risk: 'modify' },
    definition: {
      type: 'function',
      function: {
        name: 'git_stage',
        description:
          '将文件加入暂存区。传具体路径列表，不要用 ["."] 一把全加——那会把无关改动（临时文件、调试代码）一起提交。',
        parameters: {
          type: 'object',
          properties: {
            paths: {
              type: 'array',
              items: { type: 'string' },
              description: '文件路径列表，传 ["."] 表示全部',
            },
          },
          required: ['paths'],
        },
      },
    },
  },
  {
    meta: { risk: 'modify' },
    definition: {
      type: 'function',
      function: {
        name: 'git_commit',
        description:
          '提交暂存区的变更。提交信息用一句话说清做了什么，不要写「update」「fix」这类空话。提交前先用 git_status 确认暂存内容符合预期。',
        parameters: {
          type: 'object',
          properties: {
            message: { type: 'string', description: '提交信息' },
          },
          required: ['message'],
        },
      },
    },
  },
  {
    meta: { risk: 'safe', parallelizable: true },
    definition: {
      type: 'function',
      function: {
        name: 'git_branch',
        description: '查看分支列表（标记当前分支）。需要切换分支或新建分支时，用 run_command 执行 git checkout / git switch。',
        parameters: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              enum: ['list', 'current'],
              description: '操作类型，默认 list',
            },
          },
          required: [],
        },
      },
    },
  },
]
