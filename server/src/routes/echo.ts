import { Hono, type Context } from "hono";
import { EchoRulePackageError, type EchoRulePackageManager } from "../../../packages/core/src/echo-rule-package.js";
import { localSessionGuard, type LocalSessionOptions } from "../local-session.js";

export function createEchoRouter(manager: EchoRulePackageManager, options: LocalSessionOptions) {
  const app = new Hono();
  app.use("*", localSessionGuard(options));
  app.use("*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    await next();
  });
  const checked = (handler: (c: Context) => Promise<Response>) => async (c: Context) => {
    try { return await handler(c); }
    catch (error) { return c.json({ error: error instanceof EchoRulePackageError ? error.message : "Echo 操作失败，请检查本机存储权限", code: "ECHO_RULE_PACKAGE_ERROR" }, 400); }
  };
  const emptyBody = async (c: import("hono").Context) => {
    let body: unknown; try { body = await c.req.json(); } catch { throw new EchoRulePackageError("请求应提供空对象"); }
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length) throw new EchoRulePackageError("请求应提供空对象");
  };
  app.get("/echo/status", checked(async (c) => c.json(await manager.status())));
  app.get("/echo/package/:sha256", checked(async (c) => c.json(await manager.readPackage(c.req.param("sha256")))));
  app.post("/echo/read-source", checked(async (c) => { await emptyBody(c); return c.json(await manager.readSource()); }));
  app.post("/echo/check-source", checked(async (c) => { await emptyBody(c); return c.json(await manager.checkSource()); }));
  app.put("/echo/enabled", checked(async (c) => {
    let body: unknown; try { body = await c.req.json(); } catch { throw new EchoRulePackageError("启用参数无效"); }
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 1 || typeof (body as { enabled?: unknown }).enabled !== "boolean") throw new EchoRulePackageError("启用参数必须仅包含 enabled 布尔值");
    return c.json(await manager.setEnabled((body as { enabled: boolean }).enabled));
  }));
  return app;
}
