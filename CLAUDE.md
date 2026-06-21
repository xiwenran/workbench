# CLAUDE.md

This file is the primary collaboration context for future Claude/Codex sessions working on `Content Workbench`.

Updated: 2026-06-22 (V5 P3 — 网页版收尾)

## Product Direction

- Product is a `macOS-only` personal content workbench inspired by `baoyu-skills`.
- **V5 形态**：本地网页 + 轻量 Node 后端（Hono，端口 3722）。放弃 Electron 桌面 App，浏览器打开 `http://localhost:3722` 即可使用。
- Core workflow: `import -> normalize -> translate -> visual generate -> export`

## Product Boundaries

The app should optimize for:

- long-term personal use
- visible project folders and durable artifacts
- modular workflow execution
- future extensibility through stable interfaces

The app should avoid becoming:

- a one-screen toolbox of unrelated utilities
- a full content publishing platform in V1
- a fragile dependency on Electron packaging/signing

## Current Architecture（V5）

- **后端**：`server/`（Hono + @hono/node-server，TypeScript，`node --import tsx` 运行，端口 3722）
  - 托管前端静态文件（`web/dist`）
  - API 路由：`/api/bootstrap`、`/api/projects`、`/api/skills`、`/api/system`
  - 预注入 `claude-cli` chat provider（无需 API key，复用 Claude 订阅）
- **前端**：`web/`（Vite + React + TypeScript，build 产物在 `web/dist`）
- **核心业务逻辑**：`packages/core/`（零 Electron 依赖，完整复用）
- **存储**：SQLite 索引（`~/.config/content-workbench/`）+ 实际项目文件夹（`~/Documents/内容工作台/`）
- **旧 Electron 代码**：`apps/desktop/`（暂未删除，等用户确认新版可用后单独清理）

## How to Start（V5）

```bash
# 方式一：命令行（推荐）
npm start          # 自动检查前端 build，启动后端，打开浏览器

# 方式二：双击启动
双击根目录的 “启动工作台.command”

# 方式三：开发模式（前后端分离）
npm run dev:server  # 后端，端口 3722
npm run dev:web     # 前端 dev server，端口 5274（/api 代理到 3722）
```

## Current Implementation Status（V5 P0-P3）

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

## Important Constraints

- Project-folder-first model must stay（项目文件夹优先）
- Chinese-first UX, English field names and filesystem naming
- `packages/core` is the source of workflow truth — never put business logic in server routes
- `apps/desktop/` 暂不删除，等用户确认网页版可用后统一清理
- `vendor/baoyu-skills` is a focused vendored subset of baoyu-skills

## Known Gaps

- 整理（enhance/normalize）依赖 `baoyu-format-markdown`，后者需要 `unified` 包（vendored 环境缺依赖，暂不可用）
- 出图需用户在设置页配置中转站 key；`baoyu-imagine` CLI 已就位但全链路未用真实 key 验证
- `apps/desktop/` Electron 代码尚未清理（P3-1 待做）

## Files Worth Reading First（V5）

- [server/src/index.ts](/Users/xili/xhsbj/server/src/index.ts)
- [web/src/App.tsx](/Users/xili/xhsbj/web/src/App.tsx)
- [packages/core/src/workbench-service.ts](/Users/xili/xhsbj/packages/core/src/workbench-service.ts)
- [packages/core/src/claude-cli-provider.ts](/Users/xili/xhsbj/packages/core/src/claude-cli-provider.ts)
- [docs/roadmap.md](/Users/xili/xhsbj/docs/roadmap.md)
- [docs/status/current-progress.md](/Users/xili/xhsbj/docs/status/current-progress.md)

## Notes For Future AI Sessions

- 新会话开始前读 `docs/roadmap.md` 了解 V5 全貌
- 文字任务（翻译/改写）直接用 `providerId: "claude-cli"`，无需额外配置
- 出图任务需用户先在设置页配置中转站（OPENAI_BASE_URL + OPENAI_API_KEY）
- `apps/desktop/` 不要动，等用户明确说"可以删了"再处理

---

## 开工前必读

每次开始新任务前，先 Read 以下文件了解历史上下文：
- `~/Obsidian/PersonalWiki/项目/xhsbj/踩坑记录.md`

---

## ⚡ Echo 会话检查清单（每次任务完成前必查）

完成任何实质性改动后，**在报告完成之前**，按顺序检查：

**① 高风险改动？→ 冷眼审查**
- 触发条件：发布逻辑 / 写入文件或数据库 / 防重复机制
- 操作：说"我将触发冷眼审查"，用 Agent 派独立子代理只看 diff + 需求

**② 方向性问题出现？→ 主动建议圆桌讨论**
- 触发条件：项目定位、产品路线、架构主线、商业方向、长期维护策略；用户表达"要不要 / 像 A 还是像 B / 感觉但不确定"；或主会话自己准备列出 ≥2 个互斥方向
- 操作：在回答之前先停下，说"这是方向性问题，建议三省讨论。可以输入「圆桌讨论：[问题]」触发多 Agent 分析。"
- 注意：主动建议圆桌不等于擅自执行圆桌。用户确认后才执行完整 roundtable。方向性选项和清单式独立项判断不清时，默认建议圆桌。

**③ 有实质改动？→ Obsidian 捕获**
- 触发条件：新功能完成 / 重构 / bug 根因找到 / 推送 GitHub / 有价值讨论
- 操作：先盘点本轮项目事实、经验、决策、方案和思维框架，再按 Obsidian A-I 路由判断写入位置。项目 changelog 只记录项目事实；跨项目经验和思维框架另行进入 `认知/经验性/` 或 `认知/哲科性/`。

**④ git push 前 → 脱敏扫描**
- 检查：`/Users/用户名/`绝对路径、token、邮箱、AppID
- 发现敏感内容：立即停下告知用户，修改后再推
