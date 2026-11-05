import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import type { CodexAccountService } from "../../../packages/core/src/codex-account-service.js";
import type { CodexAccountStatus } from "../../../packages/core/src/codex-account-types.js";
import { localSessionGuard, type LocalSessionOptions } from "../local-session.js";

export function unavailableAccountStatus(): CodexAccountStatus {
  return { state: "unavailable", account: null, requiresOpenaiAuth: null, models: [], preference: null,
    engine: { managed: true, available: false, source: "bundled", runtimeVersion: null, platform: null, arch: null },
    rateLimits: [], imageGeneration: "unverified", error: "内置 Codex 引擎不可用，请检查应用资源" };
}

export function createCodexAccountRouter(service: CodexAccountService | undefined, options: LocalSessionOptions, statusReadOnly = false) {
  const app = new Hono();
  app.use("/codex/account/*", localSessionGuard(options));
  app.use("/codex/account/*", async (c, next) => { c.header("Cache-Control", "no-store"); await next(); });
  // 登录错误只给固定提示，避免上游错误携带授权 URL、令牌或原始响应。
  app.onError((_error, c) => c.json({ error: "账户操作失败，请重试" }, 502));
  app.use("/codex/account/*", async (c, next) => {
    try { await next(); } catch { return c.json({ error: "账户操作失败，请重试" }, 502); }
  });
  app.get("/codex/account/status", async (c) => c.json(service ? statusReadOnly ? service.readStatus() : await service.refresh() : unavailableAccountStatus()));
  app.use("/codex/account/*", async (c, next) => {
    if (!service) return c.json({ error: "内置 Codex 引擎不可用", code: "CODEX_RUNTIME_UNAVAILABLE" }, 503);
    await next();
  });
  app.post("/codex/account/login", async (c) => c.json(await service!.startLogin()));
  app.post("/codex/account/activate", async (c) => {
    let body: unknown;
    try { body = await c.req.json(); } catch { return c.json({ error: "请选择要启用的连接" }, 400); }
    const type = body && typeof body === "object" ? (body as Record<string, unknown>).type : undefined;
    if (type !== "chatgpt" && type !== "apiKey") return c.json({ error: "请选择要启用的连接" }, 400);
    return c.json(await service!.activateRetained(type));
  });
  app.post("/codex/account/api-key", async (c) => {
    const body = await c.req.json();
    if (typeof body.apiKey !== "string") return c.json({ error: "请输入 API key" }, 400);
    return c.json(await service!.loginApiKey(body.apiKey));
  });
  app.post("/codex/account/cancel", async (c) => {
    let body: unknown;
    try { body = await c.req.json(); } catch { return c.json({ error: "登录请求必须是有效 JSON" }, 400); }
    const loginId = body && typeof body === "object" ? (body as Record<string, unknown>).loginId : undefined;
    if (typeof loginId !== "string" || !loginId) return c.json({ error: "缺少登录请求编号" }, 400);
    try { await service!.cancelLogin(loginId); return c.json({ ok: true }); }
    catch { return c.json({ error: "登录请求已失效" }, 409); }
  });
  app.post("/codex/account/logout", async (c) => c.json(await service!.logout()));
  app.get("/codex/account/models", async (c) => c.json(await service!.listModels()));
  app.get("/codex/account/preferences", (c) => c.json(service!.readStatus().preference));
  app.put("/codex/account/preferences", async (c) => {
    let body: unknown;
    try { body = await c.req.json(); } catch { return c.json({ error: "模型偏好必须是有效 JSON" }, 400); }
    const p = body && typeof body === "object" ? body as Record<string, unknown> : {};
    if (typeof p.model !== "string" || typeof p.effort !== "string") return c.json({ error: "模型和思考强度必须是文字" }, 400);
    try { return c.json(await service!.setPreference({ model: p.model, effort: p.effort })); }
    catch { return c.json({ error: "当前账户不支持此模型或思考强度" }, 400); }
  });
  app.get("/codex/account/rate-limits", async (c) => c.json(await service!.readRateLimits()));
  app.get("/codex/account/events", (c) => streamSSE(c, async (stream) => {
    let release!: () => void;
    const disconnected = new Promise<void>((resolve) => { release = resolve; });
    stream.onAbort(release);
    const send = (status: CodexAccountStatus) => { void stream.writeSSE({ event: "status", data: JSON.stringify(status) }).catch(release); };
    const unsubscribe = service!.subscribe(send);
    const keepalive = setInterval(() => { void stream.writeSSE({ event: "keepalive", data: "{}" }).catch(release); }, 15_000);
    try { send(service!.readStatus()); await disconnected; }
    finally { clearInterval(keepalive); unsubscribe(); }
  }));
  return app;
}
