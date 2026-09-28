# 图言

「图言」是一个面向个人长期使用的 macOS 内容工作台，灵感来自 [baoyu-skills](https://github.com/JimLiu/baoyu-skills)。

**当前形态**：自包含 macOS 原生窗口 + 本地服务。V6 增加 Codex 原生创作会话；文字任务仍可复用 Claude 订阅，图片生成可使用已接入的 Codex 订阅路径。

核心流程：`导入 -> 整理 -> 翻译 -> 视觉生成 -> 导出`

## 快速开始

**本机应用**：[图言.app](dist/release/图言.app)。先退出运行中的旧应用。首次从「内容工作台.app」迁移时，在「应用程序」中将旧安装副本重命名为「图言.app」，再用新包替换这个同名应用；后续更新直接替换「图言.app」。打包过程不会自动删除或改动已安装的应用，仓库中的旧「内容工作台.app」也会保留。Bundle ID 及原有配置、数据库和项目目录保持不变。应用自带 Node.js、前后端资源和程序依赖，不依赖本机的 `~/xhsbj/` 或 Node.js；AI 功能仍需本机已有对应 CLI 并登录，或配置 API 服务。应用采用 ad-hoc 签名，未经过 Apple 开发者公证。

**从源码启动**：需先安装 [Node.js](https://nodejs.org/)；使用 Claude 文字任务时，还需已登录 [Claude Code](https://claude.ai/code)（`claude` 命令可用）。

```bash
# 安装依赖（首次）
npm install

# 启动（自动检查前端 build，打开浏览器）
npm start
```

根目录提供 **启动工作台.command** 双击入口。脚本已增加直连与超时处理，但此前双击失败的根因尚未定位，也未完成用户实机复验。

从源码启动后，浏览器自动打开 `http://localhost:3722`；安装版在独立窗口内显示工作台。

## Architecture

仓库单仓结构：

- `server/` — Hono HTTP 后端（端口 3722），托管前端静态文件，暴露 REST API
- `web/` — Vite + React 前端，build 产物在 `web/dist`
- `packages/core/` — 所有业务逻辑（项目管理、翻译、视觉生成、导出），零 Electron 依赖
- `vendor/baoyu-skills/` — vendored 上游 baoyu-image-gen / baoyu-imagine 脚本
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

# 重新制作本机应用
zsh scripts/pack-mac-app.sh
```

## Current Status

V5 的 P4 界面改造和 P5 功能已交付，进入日常试用。V6 已在图言原生窗口完整显示：创作会话复用 Codex 本机任务与日志，提供结果预览和操作确认；成品历史可按工具筛选、继续编辑内容并确认成品；内容工具保留，独立 AI 出图与发布入口从导航中隐藏；设置中可管理模板，13 张模板预览已完成。手动做图输入已实现已有文本和确认成品的逐项选择，制作要求紧邻输入框，并显示本机 Codex 状态；界面操作待验。Echo 增加固定项目范围的三个只读 MCP 工具，微信桥尚未重启或部署。

V6 的 130 项自动测试与 2 项会话路由测试通过，`npm run check`、`npm run build:web` 与 App 签名通过。手动做图输入的定点检查 5／5 和类型检查通过。原生 Codex 任务已验证创建、对话、读取和跨 app-server 续接；图言界面读取该任务、真实操作确认、重启续接、最终新安装包及手动输入的界面操作仍待验收。旧诊断包经 Finder 前台打开后显示正常，后台截图不能证明其加载失败。现行应用名称为「图言」，完成依据见 [路线图](docs/roadmap.md)。

旧记录中的 `normalize` 与 `baoyu-format-markdown` / `unified` 疑点待实际使用确认，不能据此认定当前整理功能失败。第三方出图中转站是可选路径，真实生图尚未验证；Codex 出图路径已有真实出图记录。

## Docs

接手开发优先阅读：

- [CLAUDE.md](CLAUDE.md) — AI 协作上下文入口
- [docs/roadmap.md](docs/roadmap.md) — 当前进度与完成依据
- [docs/status/current-progress.md](docs/status/current-progress.md) — 简要进度入口
