# 参与贡献

欢迎提交 Issue 与 Pull Request。

## 开发环境

- Node.js ≥ 20.19
- pnpm ≥ 9
- Python ≥ 3.10（后端）
- MySQL 8 / Redis 7（生产；后端测试用 SQLite，无需外部服务）

## 本地开发

```bash
pnpm install

# 后端（首次需先配环境变量）
cd apps/server
cp .env.example .env      # 至少改 JWT_SECRET_KEY / ENCRYPTION_KEY / ADMIN_PASSWORD
pip install -r requirements.txt
uvicorn app.main:app --reload --port 8000

# 管理端 / 桌面端（另开终端）
pnpm --filter @zhiyao/admin dev
pnpm --filter @zhiyao/desktop dev
```

## 提交前检查

```bash
# 前端：类型检查 + 测试
pnpm typecheck
pnpm test

# 后端
cd apps/server
python -m pytest tests -q
```

- 所有测试必须通过，新增功能请补对应测试
- 提交信息使用 `feat:` / `fix:` / `docs:` / `chore:` 前缀
- 不要提交 `.env`、本地数据库文件（`*.db`）与构建产物

## 代码约定

- 遵循 [docs/07-编码规范与路线图.md](./docs/07-编码规范与路线图.md)
- `packages/agent-core` 必须保持纯 TypeScript，零平台依赖
- 工具 schema 定义在 `packages/tool-registry`，执行实现由各端 `ToolExecutor` 注入
- UI 只消费 `agent-core` 产出的事件，不得把 Agent 逻辑写进 store

## 安全问题

请勿在公开 Issue 中披露漏洞细节，按 [SECURITY.md](./SECURITY.md) 的方式私下报告。
