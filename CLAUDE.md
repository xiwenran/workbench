# CLAUDE.md

本文件提供图言项目的现行协作入口；通用规则以全局 CLAUDE.md 为准。

Updated: 2026-10-05

## 项目方向

图言是长期个人使用的内容工作台，保留可见项目目录和持久化产物，通过稳定接口扩展能力。当前采用 Electron 桌面入口，目标覆盖 macOS 与 Windows；旧浏览器模式仍保留。

内容流程：`import -> normalize -> translate -> visual generate -> export`。本地路径为 `~/xhsbj/`。

## 产品边界

- 保持模块化内容工作流，不做不相关工具的一屏工具箱。
- V1 不建设完整内容发布平台，发布能力按已确认安排后置。
- 通过稳定接口复用上游能力，不做上游脚本的脆弱 GUI 壳。

## 获批界面布局

- 左侧为模块导航。
- 创作会话中间为独立项目／置顶会话列表，右侧为聊天输入和执行内容，预览按需展开。
- 内容做图与文字工具维持参数和成品预览工作流。

## 项目坐标（AI 找本项目信息的固定入口）

Obsidian 里本项目名为 **xhsbj**（与本地路径名一致）。找本项目的方案/进度/风险 → 直接读这几个路径，不用扫全库：

| 类别 | 路径 |
|---|---|
| 项目主线 roadmap（本地） | `~/xhsbj/docs/roadmap.md` |
| Obsidian 项目主页 | `~/Obsidian/PersonalWiki/项目/xhsbj/README.md` |
| Obsidian changelog / 进度 | `~/Obsidian/PersonalWiki/项目/xhsbj/changelog/`（按日期命名，取目录列表最新一个） |
| Obsidian 踩坑记录 | `~/Obsidian/PersonalWiki/项目/xhsbj/踩坑记录.md` |

> 坐标卡只存**常青入口的固定路径**；具体内容会变，查最新进度需要实际读文件。每次开始新任务前建议先读一遍踩坑记录了解历史上下文。

## 当前架构与启动

- 桌面入口为 `apps/desktop/`（Electron），界面为 `web/`（React + TypeScript）。
- 本地 Node.js／Hono 服务位于 `server/`；业务逻辑与会话服务位于 `packages/core/`。
- 桌面内置官方 Codex，使用独立 `CODEX_HOME` 与 ChatGPT／Codex 原生认证；内容做图、文字工具和创作会话共用内置引擎，手动工作流通过 `nativeWorkflow` 接入。
- SQLite 索引与真实项目目录继续保留。旧浏览器入口仍在，所用本机 CLI 路径与桌面内置引擎分开。

```bash
# 源码桌面开发入口
npm run build:desktop
npm run dev:desktop

# 保留的旧浏览器入口
npm start
```

源码开发需要 Node.js 与项目依赖；桌面内置引擎资源由 `prepare:codex:mac`／`prepare:codex:win` 准备。正式桌面使用应用内登录，不要求本机 Claude CLI 已登录。

## 当前实现与验收边界

当前主线为 V7 个人工作台，具体阶段和证据以 `docs/roadmap.md` 在役事项为准。

- macOS、Windows 构建已有验证；macOS 原生登录、文字与图片任务已有实测，Windows 实机测试按已确认安排后置。
- 内容做图、文字工具与成品历史保留。创作会话已有原生分页、流式回复与执行详情折叠。
- Skills 已有原生清单、来源信息与用户登记；完整管理、来源去重、启停与实际依赖检查仍在施工。
- Echo 已有固定版本规则包与新会话通用核加载；现有工作流程与必要操作检查的迁移仍在施工。
- 知识库已有只读接入切片；知识管理业务入口、基础流程与授权写入仍在施工。
- GitHub 当前提供只读仓库读取与项目映射，关联不代表已上传或备份。完整备份、融景与知发后置。

上述阶段证据不代表全部能力已可用；本轮界面纠偏的实施与验收由对应施工任务记录。

## 现行读取入口

- `README.md`：当前介绍与使用方式。
- `docs/roadmap.md`：在役事项、阻塞与验证依据。
- `docs/status/current-progress.md`：已有阶段记录。
- `apps/desktop/src/main.ts`：桌面启动与本地服务托管。
- `server/src/local-service.ts`：内置引擎与业务服务接线。
- `packages/core/src/codex-runtime.ts`：官方引擎资源与独立运行目录。
- `packages/core/src/workbench-service.ts`：内容工作流。
- `packages/core/src/conversation-service.ts`：原生会话与技能调用。
- `web/src/App.tsx`：界面入口。

## Important Constraints

- Project-folder-first model must stay（项目文件夹优先）
- Chinese-first UX, English field names and filesystem naming
- `packages/core` is the source of workflow truth — never put business logic in server routes
- `vendor/baoyu-skills` is a focused vendored subset of baoyu-skills

## 历史阶段记录

以下保留当时的实现与验证记录，不作为当前架构、启动要求或完成状态；现行事项见 `docs/roadmap.md`。

### V5 P0-P3 阶段记录（2026-06-22）

- ✅ P0：后端骨架（Hono，/health，serveStatic web/dist，自动打开浏览器）
- ✅ P1：前端网页（Vite + React，workbench-api.ts 改 fetch，6 模块迁入 web/）
- ✅ P2：claude-cli provider 文字引擎（翻译/改写），baoyu 出图接入预留
- ✅ P3：收尾
  - `npm start` 一键启动流程（scripts/start-app.mjs）
  - claude-cli 路径动态探测（优先 `which claude`，回退 `~/.local/bin/claude`）
  - `--` 分隔符修复（防止 frontmatter `---` 被误解析为 CLI 选项）
  - createProject 路由补 primaryLanguage 默认值
  - translateProject 任务失败时正确抛出错误
  - server/src/index.ts 预注入 claude-cli chatProvider（ID: “claude-cli”）
  - 文档更新（CLAUDE.md / README.md / docs/status/current-progress.md）

**文字任务全链路验证（2026-06-22）**：创建项目 → 导入文字 → 翻译（claude-cli）→ 导出 HTML，全部通过。

**出图环节**：需用户配置中转站 key（`OPENAI_API_KEY` + `OPENAI_BASE_URL`），设置页配置后可用。

---

## 项目专属护栏（全局规则外的补充）

- 暂无。
- 通用护栏（冷眼审查 / 圆桌 / Obsidian 捕获 / 脱敏 / 规则同步）均以全局 CLAUDE.md 为准，本文件不再重抄，源头改则处处改。
