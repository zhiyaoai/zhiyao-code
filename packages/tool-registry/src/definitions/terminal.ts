/**
 * 终端与命令执行工具定义。
 *
 * 三个工具的分工必须写清楚，否则模型会拿 run_command 去跑测试、
 * 或者用 get_errors 代替真正的构建：
 * - run_command：执行命令。长驻命令通过 background 参数声明，
 *   执行层据此决定「进终端立即返回」还是「阻塞等待输出」
 * - run_tests：跑测试，自动用项目的 test script
 * - get_errors：只要诊断结果（tsc / eslint），不要完整输出
 */

import type { ToolEntry } from '../types.js'

export const terminalTools: ToolEntry[] = [
  {
    meta: { risk: 'modify', timeoutMs: 120_000 },
    definition: {
      type: 'function',
      function: {
        name: 'run_command',
        description:
          '执行 Shell 命令。Windows 用 PowerShell，macOS/Linux 用 bash。危险命令会被拦截并要求确认。\n\n' +
          '**必须正确设置 background 参数**，这是唯一区分两类命令的方式：\n' +
          '- background: true —— 命令**不会自己退出**，需要持续运行。例如：dev server（pnpm dev / vite / npm start）、' +
          'watch 构建（tsc --watch / webpack -w）、后端服务（uvicorn / flask run）、tail -f、docker compose up。' +
          '这类命令会在集成终端里启动并**立即返回**，用户可以看到实时输出并随时中断。\n' +
          '- background: false（默认）—— 命令**会自己结束**。例如：构建（npm run build）、安装依赖（npm install）、' +
          'lint、git 操作、文件操作、脚本执行。这类命令会等待结束并把完整输出返回给你。\n\n' +
          '判断标准：如果这条命令跑完之后进程就退出了，用 false；如果它会一直运行、监听端口、等待文件变化，用 true。' +
          '把长驻命令误设为 false 会导致它被超时强杀、服务起不来；把普通命令误设为 true 会导致你拿不到输出。\n\n' +
          '跑测试请用 run_tests，查类型错误请用 get_errors。',
        parameters: {
          type: 'object',
          properties: {
            command: { type: 'string', description: '要执行的命令' },
            cwd: { type: 'string', description: '工作目录（项目相对路径），默认为项目根' },
            background: {
              type: 'boolean',
              description:
                '命令是否会持续运行不退出。dev server / watch / 后端服务设为 true（在终端中后台运行并立即返回）；' +
                '构建 / 安装 / lint / 脚本等会自己结束的命令设为 false（等待结束并返回输出）。默认 false。',
            },
          },
          required: ['command'],
        },
      },
    },
  },
  {
    meta: { risk: 'safe', timeoutMs: 300_000 },
    definition: {
      type: 'function',
      function: {
        name: 'run_tests',
        description:
          '运行项目测试。命令按项目生态自动识别：package.json 的 test 脚本 / pytest.ini / pyproject.toml / go.mod / Cargo.toml，识别不到会明确报错而不是瞎跑。传 target 可只跑指定文件或目录。改完代码后用它验证行为是否仍正确；只想看类型/lint 错误请用 get_errors，那比跑全量测试快得多。',
        parameters: {
          type: 'object',
          properties: {
            target: { type: 'string', description: '测试目标（文件或目录的相对路径），不传则跑全部' },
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
        name: 'get_errors',
        description:
          '获取编译/类型/lint 诊断（TypeScript 走 tsc --noEmit，lint 走 eslint）。改完代码后调用它验证是否引入新错误——这是自我验证的唯一手段，不要假设改动一定正确。只返回诊断结果，不返回完整构建输出；想看构建产物请用 run_command。',
        parameters: {
          type: 'object',
          properties: {
            source: {
              type: 'string',
              enum: ['terminal', 'typecheck', 'lint'],
              description: '诊断来源，默认 typecheck',
            },
          },
          required: [],
        },
      },
    },
  },
]
