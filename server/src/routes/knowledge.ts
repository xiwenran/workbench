import { Hono, type Context } from "hono";
import { KnowledgeLibraryError, type KnowledgeLibrary } from "../../../packages/core/src/knowledge-library.js";
import { localSessionGuard, type LocalSessionOptions } from "../local-session.js";

export function createKnowledgeRouter(library: KnowledgeLibrary, options: LocalSessionOptions) {
  const app = new Hono();
  app.use("*", localSessionGuard(options));
  app.use("*", async (c, next) => { c.header("Cache-Control", "no-store"); await next(); });
  const checked = (handler: (c: Context) => Promise<Response>) => async (c: Context) => {
    try { return await handler(c); }
    catch (error) {
      if (error instanceof KnowledgeLibraryError) return c.json({ error: error.message, code: error.code }, error.status);
      return c.json({ error: "知识库操作失败，请检查本机存储权限", code: "KNOWLEDGE_IO_ERROR" }, 500);
    }
  };
  app.get("/knowledge/status", checked(async (c) => c.json(await library.status())));
  app.put("/knowledge/register", checked(async (c) => {
    let body: unknown;
    try { body = await c.req.json(); } catch { throw new KnowledgeLibraryError("连接参数必须为 JSON 对象", "INVALID_CONNECTION"); }
    return c.json(await library.register(body));
  }));
  app.delete("/knowledge/remove", checked(async (c) => c.json(await library.remove())));
  app.get("/knowledge/list", checked(async (c) => c.json(await library.list(c.req.query("directory")))));
  app.get("/knowledge/search", checked(async (c) => c.json(await library.search(c.req.query("q")))));
  app.get("/knowledge/read", checked(async (c) => c.json(await library.read(c.req.query("path")))));
  return app;
}
