import { Hono, type Context } from "hono";
import { EchoRulePackageError, type EchoRulePackageManager } from "../../../packages/core/src/echo-rule-package.js";
import { localSessionGuard, type LocalSessionOptions } from "../local-session.js";
import { EchoRuntimeStatusError, EchoRuntimeStatusService } from "../../../packages/core/src/echo-runtime-status.js";

export function createEchoRouter(manager: EchoRulePackageManager, options: LocalSessionOptions, runtime = new EchoRuntimeStatusService()) {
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
  app.post("/echo/runtime-status", async (c) => {
    try {
      const body: unknown = await c.req.json();
      if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 1 || !("cwd" in body)) throw new EchoRuntimeStatusError("请求必须仅包含工程目录 cwd", "INVALID_CWD");
      return c.json(await runtime.inspect((body as { cwd: unknown }).cwd));
    } catch (error) {
      if (error instanceof EchoRuntimeStatusError) return c.json({ error: error.message, code: error.code }, error.status);
      return c.json({ error: "执行检查请求无效", code: "INVALID_REQUEST" }, 400);
    }
  });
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
