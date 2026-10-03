import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { randomBytes } from "node:crypto";
import type { Server } from "node:http";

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

export interface LocalServiceOptions {
  applicationRoot: string;
  webRoot: string;
  appDataDir: string;
  projectsRoot: string;
  port?: number;
  sessionToken?: string;
}

/** 创建独立本地服务；导入本模块不会启动监听或打开浏览器。 */
export async function startLocalService(options: LocalServiceOptions) {
  const authorization = { port: options.port ?? 3722, sessionToken: options.sessionToken ?? randomBytes(32).toString("hex") };
  // ── 初始化 WorkbenchService ────────────────────────────────────────────
  // 预注入 claude-cli / codex-cli chat provider
  // 用户无需在设置页配置即可使用本机 Claude / Codex 订阅额度做文字任务
  const claudeCliProvider = createClaudeCliProvider({ id: "claude-cli", label: "Claude", kind: "claude-cli" });
  const codexCliProvider = createCodexCliProvider({ id: "codex-cli", label: "Codex", kind: "codex-cli" });

  const svc = new WorkbenchService({
    appDataDir: options.appDataDir,
    projectsRoot: options.projectsRoot,
    workspaceRoot: options.applicationRoot,
    decryptApiKey,
    chatProviders: {
      "claude-cli": claudeCliProvider,
      "codex-cli": codexCliProvider
    }
  });
  const conversations = new ConversationService(options.appDataDir, undefined, svc);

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
  api.route("/", createConversationsRouter(conversations, svc, authorization));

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
  const WEB_DIST = options.webRoot;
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


  const server = serve({ fetch: app.fetch, port: authorization.port, hostname: "127.0.0.1" }) as Server;
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("listening", resolve);
      server.once("error", reject);
    });
  } catch (error) {
    await conversations.dispose();
    await svc.dispose();
    throw error;
  }
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("本地服务未返回 TCP 端口");
  authorization.port = address.port;
  let stopping: Promise<void> | undefined;
  return {
    origin: `http://127.0.0.1:${address.port}`,
    port: address.port,
    sessionToken: authorization.sessionToken,
    stop(): Promise<void> {
      return stopping ??= (async () => {
        const closed = new Promise<void>((resolve, reject) => {
          server.close((error) => error ? reject(error) : resolve());
          server.closeAllConnections();
        });
        await conversations.dispose();
        await closed;
        await svc.dispose();
      })();
    }
  };
}
