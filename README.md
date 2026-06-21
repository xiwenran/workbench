# Content Workbench

`Content Workbench` 是一个面向个人长期使用的 macOS 内容工作台，灵感来自 [baoyu-skills](https://github.com/JimLiu/baoyu-skills)。

**V5 形态**：本地网页 + 轻量 Node 后端，无需打包/签名/分发。在本机启动一个轻量服务，浏览器打开即用。文字任务（翻译/改写）直接复用 Claude 订阅，无需额外 API key。

核心流程：`导入 -> 整理 -> 翻译 -> 视觉生成 -> 导出`

## 快速开始

**前提**：已安装 [Node.js](https://nodejs.org/)，已登录 [Claude Code](https://claude.ai/code)（`claude` 命令可用）。

```bash
# 安装依赖（首次）
npm install

# 启动（自动检查前端 build，打开浏览器）
npm start
```

或者直接双击根目录的 **启动工作台.command**。

启动后浏览器自动打开 `http://localhost:3722`。

## Architecture

仓库单仓结构：

- `server/` — Hono HTTP 后端（端口 3722），托管前端静态文件，暴露 REST API
- `web/` — Vite + React 前端，build 产物在 `web/dist`
- `packages/core/` — 所有业务逻辑（项目管理、翻译、视觉生成、导出），零 Electron 依赖
- `vendor/baoyu-skills/` — vendored 上游 baoyu-image-gen / baoyu-imagine 脚本
- `apps/desktop/` — 旧 Electron 代码（暂保留，等确认网页版稳定后清理）
- `docs/` — roadmap、规格、实施计划

关键设计原则：

- `packages/core` 是业务真源，server 路由只做薄转发
- 项目存储：SQLite 索引（`~/.config/content-workbench/`）+ 真实文件夹（`~/Documents/内容工作台/`）

## Development

```bash
npm install          # 安装依赖

# 开发模式（前后端分离）
npm run dev:server   # 后端，端口 3722
npm run dev:web      # 前端 dev server，端口 5274，/api 代理到 3722

# 构建前端
npm run build:web

# 类型检查
npm run check

# 测试
npm test
```

## Current Status（V5 P3 — 2026-06-22）

- ✅ 后端服务可用（健康检查、项目 CRUD、翻译、导出）
- ✅ 前端网页可用（6 模块：内容库 / 导入 / 整理 / 视觉 / 发布 / 设置）
- ✅ 文字任务（翻译）通过 claude-cli 跑通（无需额外 key）
- ✅ 一键启动（`npm start` 或双击 `启动工作台.command`）
- ⏸ 出图：需配置中转站 key（设置页 → 连接出图服务）
- ⏸ 内容整理（baoyu-format-markdown）：依赖 unified 包，vendored 环境暂缺

## Docs

接手开发优先阅读：

- [CLAUDE.md](CLAUDE.md) — AI 协作上下文入口
- [docs/roadmap.md](docs/roadmap.md) — V5 全量路线图
- [docs/status/current-progress.md](docs/status/current-progress.md) — 当前状态
