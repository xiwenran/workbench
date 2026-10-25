import type { LarkDocumentService } from "../../../packages/core/src/lark-document-service.js";
import { Hono, type Context } from "hono";
import { LarkConnectionError, type LarkConnectionService } from "../../../packages/core/src/lark-connection-service.js";
import { localSessionGuard, type LocalSessionOptions } from "../local-session.js";

export function createLarkRouter(service: LarkConnectionService, options: LocalSessionOptions, documents?: LarkDocumentService, emit?: (threadId:string,message:import("../../../packages/core/src/lark-document-types.js").LarkDocumentMessage)=>void) {
  const app = new Hono();
  app.use("/lark/*", localSessionGuard(options));
  app.use("/lark/*", async (c, next) => { c.header("Cache-Control", "no-store"); await next(); });
  const checked = (handler: (c: Context) => Promise<Response>) => async (c: Context) => {
    try { return await handler(c); }
    catch (error) { if (error instanceof LarkConnectionError) return c.json({ error: error.message, code: error.code }, error.status); return c.json({ error: "飞书本地服务操作失败", code: "LARK_STORAGE_ERROR" }, 500); }
  };
  app.get("/lark/status", checked(async (c) => c.json(await service.status())));
  app.get("/lark/targets", checked(async (c) => c.json(await service.getTargets())));
  app.put("/lark/targets", checked(async (c) => {
    let input: unknown; try { input = await c.req.json(); } catch { throw new LarkConnectionError("常用目标参数必须为 JSON 对象", "INVALID_TARGET"); }
    return c.json(await service.putTarget(input));
  }));
  if (documents) {
    app.get("/lark/documents/:threadId", checked(async c => c.json(await documents.messages(c.req.param("threadId")!))));
    app.post("/lark/documents/:threadId/:requestId/:action", checked(async c => {
      const action = c.req.param("action");
      if (action !== "confirm" && action !== "readback") throw new LarkConnectionError("飞书操作无效", "INVALID_DOCUMENT_ACTION");
      let result: import("../../../packages/core/src/lark-document-types.js").LarkDocumentMessage | undefined;
      try { await documents.respond(c.req.param("threadId")!,c.req.param("requestId")!,action,message=> { result=message;emit?.(c.req.param("threadId")!,message); }); }
      catch(error) { return c.json({error:error instanceof Error?error.message:"飞书文档操作未完成",code:"LARK_DOCUMENT_FAILED"},400); }
      return c.json(result);
    }));
  }
  return app;
}
