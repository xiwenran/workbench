/**
 * Content Workbench — 本地 Node HTTP 服务
 * 启动后自动用系统默认浏览器打开 http://localhost:<PORT>
 *
 * 运行方式（开发）：node --import tsx src/index.ts
 * 端口：PORT 环境变量，默认 3722
 */

import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";

import { WorkbenchService } from "../../packages/core/src/workbench-service.js";
import { createClaudeCliProvider } from "../../packages/core/src/claude-cli-provider.js";
import { createCodexCliProvider } from "../../packages/core/src/codex-cli-provider.js";
import { decryptApiKey } from "./secret-store.js";
import { createBootstrapRouter } from "./routes/bootstrap.js";
import { createProjectsRouter } from "./routes/projects.js";
import { createSkillsRouter } from "./routes/skills.js";
import { createSystemRouter } from "./routes/system.js";
import { createTextToolsRouter } from "./routes/text-tools.js";
import { createConversationsRouter } from "./routes/conversations.js";
import { ConversationService } from "../../packages/core/src/conversation-service.js";

// ── 配置 ──────────────────────────────────────────────────────────────
const PORT = parseInt(process.env["PORT"] ?? "3722", 10);
const APP_DATA_DIR = path.join(os.homedir(), ".config", "content-workbench");
const PROJECTS_ROOT = path.join(os.homedir(), "Documents", "内容工作台");
// __dirname 在 ESM 里不可用，通过 fileURLToPath 获取当前文件目录，再往上两级到仓库根
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKSPACE_ROOT = path.resolve(__dirname, "../.."); // server/src -> server -> 仓库根

// ── 初始化 WorkbenchService ────────────────────────────────────────────
// 预注入 claude-cli / codex-cli chat provider
// 用户无需在设置页配置即可使用本机 Claude / Codex 订阅额度做文字任务
const claudeCliProvider = createClaudeCliProvider({ id: "claude-cli", kind: "claude-cli" });
const codexCliProvider = createCodexCliProvider({ id: "codex-cli", kind: "codex-cli" });

const svc = new WorkbenchService({
  appDataDir: APP_DATA_DIR,
  projectsRoot: PROJECTS_ROOT,
  workspaceRoot: WORKSPACE_ROOT,
  decryptApiKey,
  chatProviders: {
    "claude-cli": claudeCliProvider,
    "codex-cli": codexCliProvider
  }
});
const conversations = new ConversationService(APP_DATA_DIR, undefined, svc);
process.once("SIGINT", () => { conversations.dispose(); process.exit(0); });
process.once("SIGTERM", () => { conversations.dispose(); process.exit(0); });

// ── Hono App ──────────────────────────────────────────────────────────
const app = new Hono();

// 健康检查（P0 验收用）
app.get("/health", (c) => {
  return c.json({ status: "ok", service: "content-workbench", version: "1.0.0" });
});

// API 路由（挂载到 /api）
const api = new Hono();
api.route("/", createBootstrapRouter(svc));
api.route("/", createProjectsRouter(svc));
api.route("/", createSkillsRouter(svc));
api.route("/", createSystemRouter(svc));
api.route("/", createTextToolsRouter(svc));
api.route("/", createConversationsRouter(conversations, svc, { port: PORT, sessionToken: process.env["TUYAN_SESSION_TOKEN"] }));

app.route("/api", api);

// 统一错误处理：把真实错误信息冒泡给前端，而不是让 Hono 返回不带信息的
// "Internal Server Error" 纯文本（前端 workbench-api.ts 依赖 JSON body 的 error 字段展示报错）
// 注：必须挂在顶层 app 上——api.route() 是把子路由合并进父路由表，dispatch 走的是父实例，
// 挂在子实例 api 上的 onError 不会被触发。
app.onError((err, c) => {
  console.error(err);
  const message = err instanceof Error ? err.message : String(err);
  return c.json({ error: message }, 500);
});

// 静态文件托管（P1 前端 build 产物，web/dist）
// 当 web/dist 存在时生效；P0 阶段目录不存在，直接跳过
const WEB_DIST = path.join(WORKSPACE_ROOT, "web", "dist");
app.use(
  "/*",
  serveStatic({ root: WEB_DIST })
);

// 兜底：非 API 路径返回简单占位页（P1 前端上线后由静态文件覆盖）
app.get("/*", (c) => {
  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>内容工作台</title>
  <style>
    body { font-family: system-ui, sans-serif; display: flex; justify-content: center; align-items: center; min-height: 100vh; margin: 0; background: #f8f7f4; }
    .card { text-align: center; padding: 3rem; background: white; border-radius: 16px; box-shadow: 0 2px 16px rgba(0,0,0,0.08); }
    h1 { font-size: 1.5rem; margin: 0 0 0.5rem; color: #1a1a1a; }
    p { color: #666; margin: 0 0 1.5rem; }
    a { color: #7c5cbf; text-decoration: none; }
    code { background: #f0edf8; padding: 0.2em 0.5em; border-radius: 4px; font-size: 0.9em; }
  </style>
</head>
<body>
  <div class="card">
    <h1>内容工作台</h1>
    <p>后端服务运行中 — 前端尚未构建（P1 期完成后可用）</p>
    <p>API 健康检查：<a href="/health"><code>/health</code></a></p>
    <p>API 入口：<a href="/api/bootstrap"><code>/api/bootstrap</code></a></p>
  </div>
</body>
</html>`;
  return c.html(html);
});

// ── 启动 ──────────────────────────────────────────────────────────────
serve({ fetch: app.fetch, port: PORT, hostname: "127.0.0.1" }, (info) => {
  const url = `http://localhost:${info.port}`;
  console.log(`✓ 内容工作台后端已启动: ${url}`);
  console.log(`  /health          — 健康检查`);
  console.log(`  /api/bootstrap   — 启动状态`);

  // 自动打开浏览器（P0-3）
  if (process.env["NO_OPEN"] !== "1") {
    const proc = spawn("open", [url], { detached: true, stdio: "ignore" });
    proc.unref();
  }
});
