import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { timingSafeEqual } from "node:crypto";
import { InvalidConversationPreferencesError, type ConversationService } from "../../../packages/core/src/conversation-service.js";
import type { ConversationApprovalInput, ConversationStartInput, ConversationTurnInput } from "../../../packages/core/src/conversation-types.js";
import type { WorkbenchService } from "../../../packages/core/src/workbench-service.js";

export function createConversationsRouter(
  service: ConversationService,
  workbench: WorkbenchService,
  options: { port: number; sessionToken?: string }
) {
  const app = new Hono();

  // 浏览器使用原生宿主预置的 HttpOnly cookie；受控本机测试可用请求头。
  app.use("*", async (c, next) => {
    const expected = options.sessionToken;
    if (!expected) return c.json({ error: "图言会话未启用：缺少本机会话令牌" }, 401);
    const cookieName = `tuyan_session_${options.port}`;
    const cookieValue = c.req.header("cookie")?.split(";").map((part) => part.trim())
      .find((part) => part.startsWith(`${cookieName}=`))?.slice(cookieName.length + 1);
    const presented = c.req.header("x-tuyan-session") ?? cookieValue;
    const actualBuffer = Buffer.from(presented ?? "");
    const expectedBuffer = Buffer.from(expected);
    if (actualBuffer.length !== expectedBuffer.length || !timingSafeEqual(actualBuffer, expectedBuffer)) {
      return c.json({ error: "图言会话未授权" }, 401);
    }
    const origin = c.req.header("origin");
    if (origin) {
      let sameOrigin = false;
      try { sameOrigin = new URL(origin).origin === new URL(c.req.url).origin; } catch { /* Invalid Origin */ }
      if (!sameOrigin) return c.json({ error: "跨来源请求已拒绝" }, 403);
    }
    await next();
  });

  app.get("/conversations", async (c) => {
    const result = await service.list(c.req.query("cwd"), c.req.query("cursor"), c.req.query("scan") === "1");
    return c.json(result);
  });

  app.get("/conversations/preferences", async (c) => {
    try { return c.json(await service.getPreferences()); }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : "会话偏好读取失败" }, 500); }
  });

  app.put("/conversations/preferences", async (c) => {
    let body: unknown;
    try { body = await c.req.json(); }
    catch { return c.json({ error: "会话偏好必须是有效 JSON" }, 400); }
    try { return c.json(await service.setPreferences(body)); }
    catch (error) {
      if (error instanceof InvalidConversationPreferencesError) return c.json({ error: error.message }, 400);
      return c.json({ error: "会话偏好保存失败" }, 500);
    }
  });

  app.get("/conversations/skills", async (c) => {
    const cwd = c.req.query("cwd");
    if (!cwd) return c.json({ error: "cwd required" }, 400);
    return c.json({ skills: await service.skills(cwd) });
  });

  app.post("/conversations", async (c) => {
    const body = await c.req.json<ConversationStartInput>();
    if (!body.cwd) return c.json({ error: "cwd required" }, 400);
    if (body.projectId) await workbench.getProject(body.projectId);
    return c.json(await service.start(body), 201);
  });

  app.get("/conversations/:id", async (c) => c.json(await service.read(c.req.param("id"))));

  app.post("/conversations/:id/turns", async (c) => {
    const input = await c.req.json<ConversationTurnInput>();
    return c.json(await service.startTurn(c.req.param("id"), input), 201);
  });

  app.post("/conversations/:id/interrupt", async (c) => {
    await service.interrupt(c.req.param("id"));
    return c.json({ ok: true });
  });

  app.get("/conversations/:id/events", (c) => streamSSE(c, async (stream) => {
    const threadId = c.req.param("id");
    const unsubscribe = service.onEvent(threadId, (event) => {
      void stream.writeSSE({ data: JSON.stringify(event) });
    });
    const keepalive = setInterval(() => { void stream.writeSSE({ data: "{}", event: "keepalive" }); }, 15_000);
    try {
      await new Promise<void>((resolve) => {
        if (c.req.raw.signal.aborted) resolve();
        else c.req.raw.signal.addEventListener("abort", () => resolve(), { once: true });
      });
    } finally {
      clearInterval(keepalive);
      unsubscribe();
    }
  }));

  app.post("/conversations/:id/approvals/:requestId", async (c) => {
    const input = await c.req.json<ConversationApprovalInput>();
    try {
      service.approve(c.req.param("id"), c.req.param("requestId"), input);
      return c.json({ ok: true });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  return app;
}
