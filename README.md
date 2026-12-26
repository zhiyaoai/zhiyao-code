# ZyWork Next

**可运营的 AI 编程工具：Agent 运行时纯 TS 化，全栈 Semi Design。**

monorepo 架构重写：4 个跨端共享包 + 5 个应用。
定位是「能对外运营的编程 AI 工具」——客户端之外还带账号、租户、额度、
订阅套餐与运营后台，这是纯客户端类开源编程工具没有的部分。

> 设计文档见 [docs/](./docs/README.md)。
> 旧版实现（Electron + FastAPI 的 1.x 系列）在独立仓库 [`zhiyao-work`](https://github.com/18835508637/zhiyao-work)，仅作参考，不作为本项目依赖。

**现状**：P1 进行中。`agent-core`（运行时 / 审批 / 压缩 / 子代理）、`tool-registry`
（文件 / 终端 / Git / 搜索 / 浏览器 / Web 工具）、`server`（Key 池网关 / 计费 / 额度 / 技能 / 记忆）
已可用；`desktop` 为 Electron 壳 + Semi Design，仍在补齐。

---

## 功能特点

### Agent 运行时（`packages/agent-core`）

纯 TypeScript，零平台依赖，桌面端与 CLI 共用同一份实现。

- **AgentRuntime**：ReAct 循环，工具调用、审批、上下文压缩、子代理全在一个运行时内
- **三档审批**：`manual` / `auto` / `full`；`classifyCommand` 按命令内容判定风险等级，`needsApproval` 决定是否拦截，`describeRisk` 生成风险说明
- **上下文压缩**：`compressMessages` 支持三种工具结果保留策略（`keep-recent` / `summary-only` / `drop-all`），`groupAtomic` 保证消息组不被拆散
- **子代理**：`research`（只读调研）/ `refactor`（批量改造）/ `general`（通用）三种模式，各有独立工具白名单与步数 / 时长预算

### 工具系统（`packages/tool-registry`）

**47 个工具**，schema 定义与执行分离：

| 分类 | 数量 | 工具 |
|---|---|---|
| 浏览器 | 20 | 导航 / 后退 / 快照 / 读页 / 控制台 / 网络请求 / 点击 / 输入 / 填表 / 下拉 / 悬停 / 滚动 / 按键 / 等待 / 求值 / 取属性 / 处理弹窗 / 上传 / 截图 / 标签页 |
| 文件 | 9 | 读文件 / 读图片 / 创建 / 编辑 / 删除 / 列举目录 / 文件 diff / 重命名 / 建目录 |
| Git | 5 | 状态 / diff / 暂存 / 提交 / 分支 |
| 交互 | 5 | 任务规划 / 询问用户 / 记忆 / 委派子代理 / 读取技能 |
| 搜索 | 3 | 文件搜索 / 代码库搜索 / 符号查找 |
| 终端 | 3 | 执行命令 / 跑测试 / 取错误 |
| Web | 2 | 联网搜索 / 抓取网页 |

### 后端（`apps/server`）

- **模型网关**：多 Key 池 + 权重负载 + 熔断 + RPM 限流；三协议适配器（OpenAI / Anthropic / Google），SSE 流式
- **额度与计费**：额度预检 + 原子扣减 + 不透支；账本流水按用户记账（`quota_ledger`），变动类型含发放 / 消耗 / 退款 / 调整 / 套餐到账 / 邀请奖励 / 兑换 / 月度发放
- **订阅与订单**：套餐（`plans`）、订阅（`subscriptions`）、订单（`orders`）、积分包（`credit_packages`）
- **支付**：微信 / 支付宝 / sandbox 三通道可配置；回调验签 + 幂等（同一订单重复回调只发一次额度）；额度到账与订单状态同事务
- **租户与权限**：租户 / 用户 / 会话模型；C 端用户即 personal 租户，与 B 端共用权限与计费
- **设备认证**：`DeviceCodeService` 设备码流程（`device_codes`）
- **短信 / SSO 配置**：`sms_configs` / `sms_codes` / `sso_configs`（SSO 目前为后台配置项）
- **技能包**：zip 导入（`parse_skill_zip` 解析 frontmatter + 文件）、技能与技能文件两张表
- **记忆**：`user_memories` + 规则
- **任务与审批**：`tasks` / `task_decisions`，移动端审批台对接
- **审计**：`audit_logs`
- **限流**：纯 ASGI 中间件
- 共 27 张表

### 管理端（`apps/admin`）

Web Console，一套代码覆盖工作区 / 管理 / 平台运营，固定暗色 Semi Design：

- **个人中心**、**订阅套餐**、**用量分析**
- **模型与 Key**、**Key 健康**、**技能管理**
- **平台运营**（用户管理 / 订单 / 兑换码等）、**审计日志**、**系统设置**

### 桌面端（`apps/desktop`）

Electron 壳 + Semi Design：

- 对话面板（上下文用量、会话列表、模型选择）、代码编辑器（CodeMirror 6，多语言）、文件树、Git 面板、全局搜索 + 符号搜索、终端、浏览器标签、diff 审阅、命令面板、设置页（账号 / 模型 / 规则与记忆 / 通用 / 编辑器 / 权限审批 / MCP 服务器 / 技能 / 关于）
- 适配器层：桌面工具执行器、文件系统、浏览器工具、记忆、技能、HTTP 与直连两种模型客户端

### 移动端审批台（`apps/web-mobile`）

任务列表（待审批 / 全部）、任务详情、用量查询、登录 —— 手机上处理审批。

### CLI（`apps/cli`）

复用 `agent-core`，与桌面端同一套 ReAct 循环；纯 JS 依赖，可在 Termux 跑。

```
zywork login / logout / config / models / quota / chat / run "<任务>"
```

`run` 为非交互模式，适合脚本与 CI 集成。

---

## 技术栈

| 层 | 技术 |
|---|---|
| 语言 | TypeScript 5.7（前端）/ Python 3.10+（后端） |
| 包管理 | pnpm 11 + Turborepo |
| UI 组件库 | Semi Design（全栈统一） |
| 桌面框架 | Electron |
| 后端 | FastAPI + MySQL 8 + Redis 7 |
| 测试 | Vitest（前端 364 用例）/ pytest（后端 236 用例） |

## 目录结构

```
zhiyao-code/
├── docs/                    # 设计文档（先读 docs/README.md）
├── packages/                # 跨端共享包
│   ├── agent-core/          # Agent 运行时（纯 TS，零平台依赖）
│   ├── tool-registry/       # 47 个工具 schema 与适配器接口
│   ├── protocol/            # 通信协议与领域类型
│   └── design-tokens/       # 设计令牌与 Semi 主题
├── apps/
│   ├── desktop/             # Electron 桌面客户端
│   ├── admin/               # Web Console（工作区 / 管理 / 平台运营）
│   ├── web-mobile/          # 移动端审批台
│   ├── cli/                 # 命令行工具
│   └── server/              # FastAPI 后端
└── docker/                  # docker-compose / Dockerfile / nginx
```

## 快速开始

### 环境要求

- Node.js ≥ 20.19（chokidar / sass 等依赖的下限）
- pnpm ≥ 9
- Python ≥ 3.10（后端）
- MySQL 8 / Redis 7（生产；本地开发可用 SQLite）

### 安装与运行

```bash
# 安装依赖
pnpm install

# 后端（首次需先配环境变量）
cd apps/server
cp .env.example .env      # 编辑 .env，至少改 JWT_SECRET_KEY / ENCRYPTION_KEY / ADMIN_PASSWORD
pip install -r requirements.txt
uvicorn app.main:app --reload --port 8000

# 管理端（另开终端；端口由 vite.config.ts 固定为 5174）
pnpm --filter @zywork/admin dev

# 桌面端（另开终端）
pnpm --filter @zywork/desktop dev
```

### 常用命令

```bash
# 前端各包（vitest）
pnpm test          # 运行全部前端测试
pnpm build         # 构建全部包
pnpm typecheck     # 类型检查

# 后端（pytest，独立于 pnpm test）
cd apps/server
python -m pytest tests -q
```

> 后端测试用 SQLite 跑全量用例（`tests/conftest.py` 设置 `DATABASE_URL=sqlite:///./test_zywork.db`），无需启动 MySQL / Redis。

## 核心设计约束

1. **agent-core 必须是纯 TypeScript**，零平台依赖。所有 IO 通过接口注入，桌面 / CLI / 移动端共用同一份实现。
2. **工具 schema 与执行分离**。schema 在 `tool-registry`，执行由各端 `ToolExecutor` 实现。
3. **C 端用户 = personal 租户**。与 B 端共用权限与计费模型，避免双套代码。
4. **C 端额度不允许透支**。Token 成本由平台承担，透支即亏损。

## 许可证

[MIT](./LICENSE)
