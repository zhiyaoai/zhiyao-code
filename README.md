# ZyWork Next

通用 AI 编程工具。B 端与 C 端双线，内网与公网双形态。

> 设计文档见 [docs/](./docs/README.md)。
> 旧版实现（Electron + FastAPI 的 1.x 系列）在独立仓库 `zywork-legacy`，仅作参考，不作为本项目依赖。
> 本仓库是架构重写：monorepo 分层、agent-core 纯 TS 化、全栈 Semi Design。

## 技术栈

| 层 | 技术 |
|---|---|
| 语言 | TypeScript 5.7（前端）/ Python 3.10+（后端） |
| 包管理 | pnpm 11 + Turborepo |
| UI 组件库 | Semi Design（全栈统一） |
| 桌面框架 | Electron（P1 起） |
| 后端 | FastAPI + MySQL 8 + Redis 7 |

## 目录结构

```
zywork-next/
├── docs/                    # 设计文档（先读 docs/README.md）
├── packages/                # 跨端共享包
│   ├── agent-core/          # Agent 运行时（纯 TS，零平台依赖）
│   ├── tool-registry/       # 工具 schema 与适配器接口
│   ├── protocol/            # 通信协议与领域类型
│   └── design-tokens/       # 设计令牌与 Semi 主题
└── apps/                    # 应用（P1 起陆续创建）
    ├── desktop/             # Electron 桌面客户端
    ├── admin/               # Web Console（工作区 / 管理 / 平台运营，一套代码）
    ├── web-mobile/          # 移动端审批台
    ├── cli/                 # 命令行工具
    └── server/              # FastAPI 后端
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

