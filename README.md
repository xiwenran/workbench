# Content Workbench

`Content Workbench` 是一个面向个人长期使用的 macOS 内容工作台，灵感来自 [baoyu-skills](https://github.com/JimLiu/baoyu-skills)。

**V5 形态**：本地网页 + 轻量 Node 后端。在本机启动服务后通过浏览器使用。文字任务可复用 Claude 订阅；图片生成已接入 Codex 订阅路径。

核心流程：`导入 -> 整理 -> 翻译 -> 视觉生成 -> 导出`

## 快速开始

**本机安装包**：[下载内容工作台 v1.1.0 DMG](<dist/release/内容工作台-v1.1.0 (4fea575)-arm64.dmg>)。打开 DMG 后，将 `.app` 拖到「应用程序」。安装包自带 Node.js 和程序依赖，不依赖本机的 `~/xhsbj/` 或 Node.js；AI 功能仍需本机已有对应 CLI 并登录，或配置 API 服务。安装包采用 ad-hoc 签名，未经过 Apple 开发者公证。旧进程复用修复已通过模拟验证，搬移后完整重启仍待用户实机确认。

**从源码启动**：需先安装 [Node.js](https://nodejs.org/)；使用 Claude 文字任务时，还需已登录 [Claude Code](https://claude.ai/code)（`claude` 命令可用）。

```bash
# 安装依赖（首次）
npm install

# 启动（自动检查前端 build，打开浏览器）
npm start
```

根目录提供 **启动工作台.command** 双击入口。脚本已增加直连与超时处理，但此前双击失败的根因尚未定位，也未完成用户实机复验。

启动后浏览器自动打开 `http://localhost:3722`。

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

# 重新制作本机安装包
zsh scripts/pack-mac-app.sh
```

## Current Status

V5 的 P4 界面改造和 P5 功能已交付，进入日常试用。导入、文字处理、图片生成、PPT 幻灯片和导出已有实现及阶段验证记录。已安装应用的完整工作台界面已在本机看到；修复版安装包已生成并校验，界面体验待用户反馈。交付状态以 [路线图](docs/roadmap.md) 为准。

旧记录中的 `normalize` 与 `baoyu-format-markdown` / `unified` 疑点待实际使用确认，不能据此认定当前整理功能失败。第三方出图中转站是可选路径，真实生图尚未验证；Codex 出图路径已有真实出图记录。

## Docs

接手开发优先阅读：

- [CLAUDE.md](CLAUDE.md) — AI 协作上下文入口
- [docs/roadmap.md](docs/roadmap.md) — 当前进度与完成依据
- [docs/status/current-progress.md](docs/status/current-progress.md) — 简要进度入口
