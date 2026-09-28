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

V5 的 P4 界面改造和 P5 功能已交付。V6 会话工作台已交付，进入日常试用：创作会话复用 Codex 本机任务与日志；成品历史可按工具筛选、继续编辑内容并确认成品；内容工具保留，独立 AI 出图与发布入口从导航中隐藏；设置中可管理模板，13 张模板预览已完成。手动做图输入支持逐项选择已有文本或确认成品，制作要求紧邻输入框，并显示本机 Codex 状态。Echo 的三个固定范围只读 MCP 工具已完成，微信桥尚未重启或部署。

V6 的 130 项自动测试与 2 项会话路由测试通过，`npm run check`、`npm run build:web`、首发顺序定点检查 8／8 和 App 严格签名检查通过。先前安装版 `v1.1.0 (5b1f98e)` 与仓库包的 6771 项文件哈希一致；此前反馈修补安装版为 `v1.1.0 (8c3f837)`，构建清单与签名检查通过。2026 年 9 月 29 日，`5b1f98e` 安装版从 Finder 前台打开后，原生窗口显示新会话的用户消息与 Codex 回复「安装版会话验证通过」；当前 `8c3f837` 安装版未重复调用模型。此前项目包中同一线程的重启续聊也已实测。旧 Echo 任务由 Codex 桌面进程占用写入端，图言可读，续聊受原生保护拒绝。原生操作审批与真实动态生图本轮未实测。

日常试用反馈的修补已安装并完成界面检查。仅创作会话页采用「功能导航｜独立中栏置顶／项目会话列表｜右侧聊天与输入区」布局，预览默认收起并由图标展开；其他做图页保留中间参数区。右侧输入区提供目录／引用小菜单、输入「/」搜索技能，以及小箭头和 Enter 发送。技能可选为输入标签，选择或移除本身不会调用模型。列表按工作目录折叠并支持本机置顶；失效目录不会再被默认选中。预设大图曾在原生窗口加载完成却不可见，移除其淡入层后的安装版已显示大图与说明。列表默认读取最近 30 条状态索引，另有手动补齐旧会话入口。完成依据见 [路线图](docs/roadmap.md)。

原生会话能力扩展仍在施工：长历史已接入原生轮次分页，长单轮详情按需整读并在界面分块；实时执行事件与人工确认／问答表单已有代码。显式 `historyMode: paginated` 的真实线程已验证命令开始、完成及 `aggregatedOutput` 唯一标记，原生轮次列表与线程读取都保留该记录；后端新建线程已固定显式采用此模式，相关定点检查 20 项通过。旧 `legacy` 会话缺失的工具记录无法恢复，图言不另造日志。真实 `imageGeneration` 已出现，同一原生 PNG 经 `readPage` 和 `readMedia` 读取的 703311 字节与 SHA 一致，界面媒体预览仍待验；命令 `stdout` 已在完成事件及历史 `aggregatedOutput` 中核对，实时 `commandExecution/outputDelta` 逐段输出尚未验证。本轮代码 `656492a` 已推送 `origin/main`，`/Applications/图言.app` 已安装 `v1.1.0 (656492a)`；包与安装文件一致，严格签名检查通过。安装后原生窗口停在品牌加载标题，前端脚本已运行，后端健康检查与 JavaScript／CSS 资源均返回 200；窗口操作暂不可用，GUI 媒体预览和长会话点击均未通过，原因未定。已请用户解锁并置前台复验。Echo 侧新增补丁因本轮四文件具体授权未重新确认而被自动审批拒绝，尚未应用，正在等待用户回复。

旧记录中的 `normalize` 与 `baoyu-format-markdown` / `unified` 疑点待实际使用确认，不能据此认定当前整理功能失败。第三方出图中转站是可选路径，真实生图尚未验证；Codex 出图路径已有真实出图记录。

## Docs

接手开发优先阅读：

- [CLAUDE.md](CLAUDE.md) — AI 协作上下文入口
- [docs/roadmap.md](docs/roadmap.md) — 当前进度与完成依据
- [docs/status/current-progress.md](docs/status/current-progress.md) — 简要进度入口
