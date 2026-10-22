import { Hono } from "hono";
import type { WechatService } from "../../../packages/core/src/wechat-service.js";
import { localSessionGuard, type LocalSessionOptions } from "../local-session.js";

export function createWechatRouter(service: WechatService, options: LocalSessionOptions) {
  const app = new Hono();
  app.use("/wechat/*", localSessionGuard(options));
  app.use("/wechat/*", async (c, next) => { c.header("Cache-Control", "no-store"); await next(); });
  app.get("/wechat/status", c => c.json(service.status()));
  for (const action of ["refresh", "login", "login-poll", "disconnect", "connect", "cancel-pending"] as const) {
    app.post(`/wechat/${action}`, async c => {
      let body: unknown;
      try { body = await c.req.json(); } catch { return c.json({ error: "微信请求格式有误" }, 400); }
      if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== (action === "connect" ? 1 : 0) ||
          action === "connect" && (typeof (body as { threadId?: unknown }).threadId !== "string" || !(body as { threadId: string }).threadId)) return c.json({ error: "微信请求参数有误" }, 400);
      try {
        const result = action === "login" ? await service.login() : action === "login-poll" ? await service.loginPoll()
          : action === "connect" ? await service.connect((body as { threadId: string }).threadId)
          : action === "disconnect" ? await service.disconnect() : action === "cancel-pending" ? service.cancelPending() : await service.refresh();
        return c.json(result);
      } catch (error) { return c.json({ error: error instanceof Error ? error.message : "微信操作失败" }, 400); }
    });
  }
  return app;
}
