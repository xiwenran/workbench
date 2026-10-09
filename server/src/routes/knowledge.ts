import { Hono, type Context } from "hono";
import { KnowledgeLibraryError, type KnowledgeLibrary } from "../../../packages/core/src/knowledge-library.js";
import { localSessionGuard, type LocalSessionOptions } from "../local-session.js";
import { KnowledgeWorkflowRules, KnowledgeWorkflowRuleError } from "../../../packages/core/src/knowledge-workflow-rules.js";
import { KnowledgeInitializer, KnowledgeInitializerError } from "../../../packages/core/src/knowledge-initializer.js";
import { KnowledgeLintService } from "../../../packages/core/src/knowledge-lint-service.js";
import { KnowledgeSaveError, type KnowledgeSaveService } from "../../../packages/core/src/knowledge-save-service.js";
import { KnowledgeIngestError, type KnowledgeIngestService } from "../../../packages/core/src/knowledge-ingest-service.js";

export function createKnowledgeRouter(library: KnowledgeLibrary, options: LocalSessionOptions, rules = new KnowledgeWorkflowRules(), initializer = new KnowledgeInitializer(), lint = new KnowledgeLintService(library), saver?: KnowledgeSaveService, ingest?: KnowledgeIngestService) {
  const app = new Hono();
  app.use("*", localSessionGuard(options));
  app.use("*", async (c, next) => { c.header("Cache-Control", "no-store"); await next(); });
  const checked = (handler: (c: Context) => Promise<Response>) => async (c: Context) => {
    try { return await handler(c); }
    catch (error) {
      if (error instanceof KnowledgeIngestError) return c.json({ error: error.message, code: error.code, target: error.target }, error.status);
      if (error instanceof KnowledgeSaveError) return c.json({ error: error.message, code: error.code, partialCreatedPaths: error.partialCreatedPaths, target: error.target, stage: error.stage }, error.status);
      if (error instanceof KnowledgeLibraryError) return c.json({ error: error.message, code: error.code }, error.status);
      if (error instanceof KnowledgeWorkflowRuleError) return c.json({ error: error.message, code: error.code }, error.status);
      if (error instanceof KnowledgeInitializerError) return c.json({ error: error.message, code: error.code, partialCreatedPaths: error.partialCreatedPaths, ...(error.target ? { target: error.target } : {}) },
        error.partialCreatedPaths.length ? 500 : error.code === "TARGET_EXISTS" || error.code === "PREVIEW_CHANGED" ? 409 :
        error.code.startsWith("SOURCE_") || error.code === "CREATE_FAILED" ? 500 : 400);
      return c.json({ error: "知识库操作失败，请检查本机存储权限", code: "KNOWLEDGE_IO_ERROR" }, 500);
    }
  };
  for (const operation of ["snapshot", "start", "review", "preview", "confirm", "cancel", "moc-preview", "moc-confirm"] as const) app.post(`/knowledge/ingest/${operation}`, checked(async (c) => {
    if (!ingest) throw new KnowledgeIngestError("沉淀服务不可用", "INGEST_UNAVAILABLE", 500);
    if (Object.keys(c.req.query()).length) throw new KnowledgeIngestError("沉淀请求不接受额外路径或范围参数", "INVALID_INGEST_REQUEST");
    const input: unknown = await c.req.json().catch(() => { throw new KnowledgeIngestError("沉淀请求必须为 JSON 对象", "INVALID_INGEST_REQUEST"); });
    return c.json(await (operation === "moc-preview" ? ingest.previewMoc(input) : operation === "moc-confirm" ? ingest.confirmMoc(input) : ingest[operation](input)));
  }));
  app.get("/knowledge/ingest/list", checked(async (c) => {
    if (!ingest) throw new KnowledgeIngestError("沉淀服务不可用", "INGEST_UNAVAILABLE", 500);
    if (Object.keys(c.req.query()).join(",") !== "projectId") throw new KnowledgeIngestError("结果列表只接受项目引用", "INVALID_INGEST_REQUEST");
    return c.json(await ingest.list({ projectId: c.req.query("projectId") }));
  }));
  app.get("/knowledge/ingest/run", checked(async (c) => {
    if (!ingest) throw new KnowledgeIngestError("沉淀服务不可用", "INGEST_UNAVAILABLE", 500);
    if (Object.keys(c.req.query()).sort().join(",") !== "projectId,runId") throw new KnowledgeIngestError("结果读取只接受项目与运行引用", "INVALID_INGEST_REQUEST");
    return c.json(await ingest.get({ projectId: c.req.query("projectId"), runId: c.req.query("runId") }));
  }));
  for (const operation of ["preview", "confirm"] as const) app.post(`/knowledge/save/${operation}`, checked(async (c) => {
    if (!saver) throw new KnowledgeSaveError("知识页保存服务不可用", "SAVE_UNAVAILABLE", 500);
    if (Object.keys(c.req.query()).length) throw new KnowledgeSaveError("保存不接受额外路径或范围参数", "INVALID_SAVE_REQUEST");
    const input: unknown = await c.req.json().catch(() => { throw new KnowledgeSaveError("保存请求必须为 JSON 对象", "INVALID_SAVE_REQUEST"); });
    return c.json(operation === "preview" ? await saver.preview(input) : await saver.confirm(input));
  }));
  for (const operation of ["preview", "confirm"] as const) app.post(`/knowledge/moc/${operation}`, checked(async (c) => {
    if (!saver) throw new KnowledgeSaveError("知识页保存服务不可用", "SAVE_UNAVAILABLE", 500);
    if (Object.keys(c.req.query()).length) throw new KnowledgeSaveError("导航页操作不接受额外范围参数", "INVALID_MOC_REQUEST");
    const input: unknown = await c.req.json().catch(() => { throw new KnowledgeSaveError("请求必须为 JSON 对象", "INVALID_MOC_REQUEST"); });
    return c.json(operation === "preview" ? await saver.previewMoc(input) : await saver.confirmMoc(input));
  }));
  for (const operation of ["plan", "create"] as const) app.post(`/knowledge/initialize/${operation}`, checked(async (c) => {
    let input: unknown;
    try { input = await c.req.json(); } catch { throw new KnowledgeLibraryError("新库参数必须为 JSON 对象", "INVALID_INITIALIZATION"); }
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new KnowledgeLibraryError("新库参数必须为对象", "INVALID_INITIALIZATION");
    const body = input as Record<string, unknown>;
    const keys = operation === "plan" ? ["name", "parentDirectory"] : ["expectedPreviewHash", "name", "parentDirectory"];
    if (Object.keys(body).sort().join(",") !== keys.join(",") || typeof body.parentDirectory !== "string" || typeof body.name !== "string" ||
        (operation === "create" && (typeof body.expectedPreviewHash !== "string" || !/^[a-f0-9]{64}$/.test(body.expectedPreviewHash)))) {
      throw new KnowledgeLibraryError("新库参数需要父目录、名称，创建时需携带预览摘要", "INVALID_INITIALIZATION");
    }
    const target = { parentDirectory: body.parentDirectory, name: body.name };
    return c.json(operation === "plan" ? await initializer.plan(target) : await initializer.create({ ...target, expectedPreviewHash: body.expectedPreviewHash as string }));
  }));
  app.get("/knowledge/workflow-rules", checked(async (c) => {
    if (Object.keys(c.req.query()).length) throw new KnowledgeWorkflowRuleError("规则清单不接受自定义路径", "INVALID_RULE_REQUEST", 400);
    return c.json(await rules.list());
  }));
  app.get("/knowledge/workflow-rules/:id", checked(async (c) => {
    if (Object.keys(c.req.query()).length) throw new KnowledgeWorkflowRuleError("规则读取只接受固定流程标识", "INVALID_RULE_REQUEST", 400);
    return c.json(await rules.read(c.req.param("id")));
  }));
  app.get("/knowledge/status", checked(async (c) => c.json(await library.status())));
  app.post("/knowledge/lint", checked(async (c) => {
    const body: unknown = await c.req.json().catch(() => { throw new KnowledgeLibraryError("巡检请求必须为 JSON 对象", "INVALID_LINT_REQUEST"); });
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length || Object.keys(c.req.query()).length) throw new KnowledgeLibraryError("巡检仅使用当前已授权目录，不接受自定义路径", "INVALID_LINT_REQUEST");
    return c.json(await lint.run());
  }));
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
