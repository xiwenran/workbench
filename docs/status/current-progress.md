# Current Progress

Updated: 2026-06-22（V5 P3 收尾）

## Summary

V5 重构完成：Electron 桌面应用 → 本地网页 + Node 后端。P0-P3 全部就绪，一键启动可用，文字任务全链路验证通过。

## Architecture（V5）

| 层 | 技术 | 说明 |
|----|------|------|
| 后端 | Hono + @hono/node-server，TypeScript | 端口 3722，REST API + 静态文件托管 |
| 前端 | Vite + React + TypeScript | build 到 `web/dist`，后端直接托管 |
| 业务逻辑 | `packages/core/` | 零 Electron 依赖，完整复用 |
| 存储 | SQLite（`~/.config/content-workbench/`）+ 磁盘文件夹（`~/Documents/内容工作台/`） | 混合模式 |
| 文字引擎 | `claude-cli` provider（spawn `claude -p`） | 复用 Claude 订阅，无需额外 key |
| 出图引擎 | baoyu-imagine-runner → vendor/baoyu-skills | 需用户配置中转站 key |

## What Is Done（V5 P0-P3）

### P0：后端骨架 ✅
- Hono 服务，/health，serveStatic `web/dist`
- 4 个路由文件：bootstrap / projects / skills / system
- secret-store.ts（AES-256-GCM 本地加密）
- 启动后自动打开浏览器

### P1：前端网页 ✅
- Vite + React，继承 V4 Studio Flow 视觉 token
- workbench-api.ts 从 IPC 改为 `fetch('/api/*')`
- 6 模块迁入 `web/src/`
- 文件选择改为 `<input type="file">`

### P2：文字引擎 ✅
- claude-cli-provider.ts：spawn `claude -p`，支持翻译/改写
- server 预注入 claude-cli chatProvider（ID: "claude-cli"）

### P3：收尾 ✅
- `scripts/start-app.mjs`：自动检查 web/dist，启动后端，打开浏览器
- `npm start` 脚本
- `启动工作台.command` 更新（走 start-app.mjs）
- claude-cli 路径动态探测（`which claude` 优先，回退 `~/.local/bin/claude`）
- `--` 分隔符修复（防 frontmatter `---` 被误解析为 CLI 选项）
- createProject 路由补 `primaryLanguage` 默认值
- translateProject 任务失败时正确抛出错误
- 文档更新：CLAUDE.md / README.md / current-progress.md

## Verification（2026-06-22）

全链路文字任务验证通过：

```
创建项目    → OK（ProjectID 生成，~/Documents/内容工作台/xxx 目录创建）
导入文字    → OK（sources/source.md + content/normalized.md 生成）
翻译         → OK（claude-cli，translations/en/translation.md 生成，内容正确）
导出 HTML   → OK（exports/article.html 生成）
```

静态文件：`curl http://localhost:3722/` 返回完整 HTML（`<title>内容工作台</title>`）

`npm run check` 通过，无类型错误。

## What Still Needs Work

### 待确认后清理
- ~~`apps/desktop/` Electron 代码~~（✅ P3-1 已于 2026-07-11 经用户授权删除）

### 已知缺口
- **整理（enhance）**：依赖 `baoyu-format-markdown` → 需要 `unified` 包，vendored 环境未安装，当前调用报错
- **出图**：baoyu-imagine-runner 就位，但全链路需用户配置中转站 key（OPENAI_API_KEY + OPENAI_BASE_URL）

### 可改进项（发现清单）
- 整理路由 enhance 失败时应返回 400/422 而非 500
- server 缺统一错误处理中间件
- 翻译 API 响应格式（chunks 含换行时 JSON 序列化稍复杂，前端已能处理）

## Files To Read First（V5）

- [server/src/index.ts](../server/src/index.ts)
- [web/src/App.tsx](../../web/src/App.tsx)
- [packages/core/src/workbench-service.ts](../../packages/core/src/workbench-service.ts)
- [packages/core/src/claude-cli-provider.ts](../../packages/core/src/claude-cli-provider.ts)
- [docs/roadmap.md](../roadmap.md)
