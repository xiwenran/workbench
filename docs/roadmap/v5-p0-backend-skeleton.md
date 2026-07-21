原文快照：下沉自 docs/roadmap.md（2026-07-21 迁移），文中状态记号为历史残留。

### P0：后端骨架 + core 接入（地基，无前端）

#### P0-1：Node 后端服务骨架
- 目标：新建 `server/` 包，轻量 HTTP 服务（Hono 或 Express + TS，`node --import tsx` 运行），含 `/health` 健康检查 + 静态文件托管能力
- 涉及文件：`server/src/index.ts`（新建）、`server/package.json`（新建）、根 `package.json`（workspaces 加 `server`）
- 验收：`npm run dev:server` 启动，`curl localhost:<port>/health` 返回 ok
- 状态：✅ 已完成（Hono + @hono/node-server，端口 3722，`npm run dev:server` 可启动）

#### P0-2：packages/core 接入 + WorkbenchApi → HTTP 路由
- 目标：后端 import `WorkbenchService`，把 `contracts.ts` 的 ~35 方法 1:1 暴露成 REST 路由；替换 `decryptApiKey` 为后端本地方案（Node crypto 加密存本地配置文件）
- 涉及文件：`server/src/routes/*.ts`（新建）、`server/src/secret-store.ts`（新建，API key 本地加密）
- 验收：每个路由能调通 core 对应方法；创建项目、读取 bootstrap state 端到端通过
- 状态：✅ 已完成（4 个路由文件：bootstrap/projects/skills/system；secret-store.ts AES-256-GCM；createProject 和 getBootstrapState 端到端验证通过）

#### P0-3：本地启动器
- 目标：一条命令（或双击脚本）启动后端 + 自动打开默认浏览器到 localhost
- 涉及文件：`server/src/index.ts`（启动后 open 浏览器）、根目录 `启动工作台.command`（新建，替代旧 Electron 启动脚本）
- 验收：执行后浏览器自动打开可用页面
- 状态：✅ 已完成（`启动工作台.command` 双击启动；`server/src/index.ts` 启动后 spawn `open` 打开浏览器）
