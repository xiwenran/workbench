import { Hono, type Context } from "hono";
import { EchoRulePackageError, type EchoRulePackageManager } from "../../../packages/core/src/echo-rule-package.js";
import { localSessionGuard, type LocalSessionOptions } from "../local-session.js";
import { EchoRuntimeStatusError, EchoRuntimeStatusService } from "../../../packages/core/src/echo-runtime-status.js";
import { EchoHookPackageError, type EchoHookPackageManager } from "../../../packages/core/src/echo-hook-package.js";
import type { KnowledgeLibrary } from "../../../packages/core/src/knowledge-library.js";
import type { KnowledgeCurrentReader } from "../../../packages/core/src/knowledge-current-reader.js";

export function createEchoRouter(manager: EchoRulePackageManager, options: LocalSessionOptions, runtime = new EchoRuntimeStatusService(), hooks?: Pick<EchoHookPackageManager, "status" | "importFixedBundle" | "setEnabled"> & Partial<Pick<EchoHookPackageManager, "importWorkflowBundle" | "checkSource">>, targets?: { library: KnowledgeLibrary; reader: KnowledgeCurrentReader }, bundledResources?: { available: boolean; version: string | null; capabilities: string[]; reason?: string }) {
  const app = new Hono();
  app.use("/echo/*", localSessionGuard(options));
  app.use("/echo/*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    await next();
  });
  app.get('/echo/resources/status', c => c.json(bundledResources ?? { available: false, version: null, capabilities: [], reason: '此入口尚未提供随包运行资源' }));
  const checked = (handler: (c: Context) => Promise<Response>) => async (c: Context) => {
    try { return await handler(c); }
    catch (error) { return c.json({ error: error instanceof EchoRulePackageError ? error.message : "Echo 操作失败，请检查本机存储权限", code: "ECHO_RULE_PACKAGE_ERROR" }, 400); }
  };
  const emptyBody = async (c: import("hono").Context) => {
    let body: unknown; try { body = await c.req.json(); } catch { throw new EchoRulePackageError("请求应提供空对象"); }
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length) throw new EchoRulePackageError("请求应提供空对象");
  };
  const hookOperation = (handler: (manager: NonNullable<typeof hooks>, c: Context) => Promise<Response>) => async (c: Context) => {
    if (!hooks) return c.json({ error: "当前入口没有内置执行检查", code: "ECHO_HOOK_PACKAGE_UNAVAILABLE" }, 503);
    try { return await handler(hooks, c); }
    catch (error) {
      return c.json({ error: error instanceof Error ? error.message : "执行检查操作失败", code: error instanceof EchoHookPackageError ? error.code : "ECHO_HOOK_PACKAGE_ERROR" }, error instanceof EchoHookPackageError ? error.status : 400);
    }
  };
  app.get("/echo/hooks/status", hookOperation(async (manager, c) => c.json(await manager.status())));
  app.post("/echo/hooks/check-source", hookOperation(async (manager, c) => {
    await emptyBody(c);
    if (!manager.checkSource) return c.json({ error: "执行检查来源核对不可用，请更新工作台", code: "ECHO_HOOK_SOURCE_CHECK_UNAVAILABLE" }, 503);
    return c.json(await manager.checkSource());
  }));
  app.post("/echo/hooks/import", hookOperation(async (manager, c) => { await emptyBody(c); return c.json(await manager.importFixedBundle()); }));
  app.post("/echo/hooks/import-workflows", hookOperation(async (manager, c) => {
    await emptyBody(c);
    if (!manager.importWorkflowBundle) return c.json({ error: "当前引擎没有工作流程检查，请更新工作台", code: "ECHO_WORKFLOW_HOOKS_UNAVAILABLE" }, 503);
    return c.json(await manager.importWorkflowBundle());
  }));
  app.put("/echo/hooks/enabled", hookOperation(async (manager, c) => {
    let body: unknown; try { body = await c.req.json(); } catch { throw new EchoRulePackageError("启用参数无效"); }
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 1 || typeof (body as { enabled?: unknown }).enabled !== "boolean") throw new EchoRulePackageError("启用参数必须仅包含 enabled 布尔值");
    return c.json(await manager.setEnabled((body as { enabled: boolean }).enabled));
  }));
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
  app.get("/echo/package/:sha256", checked(async (c) => {
    const identifier = c.req.param("sha256");
    if (!identifier) throw new EchoRulePackageError("规则版本标识缺失");
    return c.json(await manager.readPackage(identifier));
  }));
  app.post("/echo/read-source", checked(async (c) => { await emptyBody(c); return c.json(await manager.readSource("codex-rules")); }));
  app.post("/echo/check-source", checked(async (c) => { await emptyBody(c); return c.json(await manager.checkSource()); }));
  app.post("/echo/check-synchronization", checked(async (c) => { await emptyBody(c); return c.json(await manager.checkSynchronization()); }));
  app.post("/echo/check-matrix", checked(async (c) => { await emptyBody(c); return c.json(await manager.checkMatrix(targets)); }));
  app.put("/echo/enabled", checked(async (c) => {
    let body: unknown; try { body = await c.req.json(); } catch { throw new EchoRulePackageError("启用参数无效"); }
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 1 || typeof (body as { enabled?: unknown }).enabled !== "boolean") throw new EchoRulePackageError("启用参数必须仅包含 enabled 布尔值");
    return c.json(await manager.setEnabled((body as { enabled: boolean }).enabled));
  }));
  return app;
}
