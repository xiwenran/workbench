import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { localSessionGuard, type LocalSessionOptions } from "../local-session.js";
import { ZhifaIntegrationError, type ZhifaIntegrationService } from "../../../packages/core/src/zhifa-integration.js";
import { IntegrationSettingsError } from '../../../packages/core/src/integration-settings.js';

export function createZhifaIntegrationRouter(service: ZhifaIntegrationService, options: LocalSessionOptions) {
  const app = new Hono();
  app.use("/zhifa/*", localSessionGuard(options));
  const ordinaryLimit = bodyLimit({ maxSize: 2 * 1024 * 1024 });
  const uploadLimit = bodyLimit({ maxSize: 300 * 1024 * 1024 });
  const backupLimit = bodyLimit({ maxSize: 128 * 1024 * 1024 });
  app.use("/zhifa/*", (c, next) => c.req.method === "PUT" && c.req.path.endsWith("/zhifa/sources/upload") ? uploadLimit(c, next) : c.req.path.endsWith("/zhifa/backups/preview") ? backupLimit(c, next) : ordinaryLimit(c, next));
  app.onError((error, c) => c.json({ error: error instanceof ZhifaIntegrationError || error instanceof IntegrationSettingsError ? error.message : error instanceof SyntaxError ? "请求格式无效" : "知发操作失败，请检查连接和运行记录" }, error instanceof ZhifaIntegrationError ? error.status : error instanceof IntegrationSettingsError ? 503 : error instanceof HTTPException ? error.status : error instanceof SyntaxError ? 400 : 500));
  app.post("/zhifa/backups/export", async c => {
    if (!service.backup) return c.json({ error: "此环境未启用知发迁移备份" }, 503);
    try { const body = await c.req.json(); return c.json(await service.backup.export(body.projectId), 200, { "Cache-Control": "no-store" }); }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : "备份失败" }, 400); }
  });
  app.post("/zhifa/backups/preview", async c => {
    if (!service.backup) return c.json({ error: "此环境未启用知发迁移备份" }, 503);
    try { const body = await c.req.json(); return c.json(await service.backup.preview(body.projectId, body.backup)); }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : "预览失败" }, 400); }
  });
  app.post("/zhifa/backups/restore", async c => {
    if (!service.backup) return c.json({ error: "此环境未启用知发迁移备份" }, 503);
    try { const body = await c.req.json(); return c.json(await service.backup.restore(body.projectId, body.previewId, body.confirm, body.otherInstancesClosed)); }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : "恢复失败" }, 400); }
  });
  app.get("/zhifa/status", async c => c.json(await service.status(c.req.query("projectId") || "")));
  app.post("/zhifa/sources", async c => { const b = await c.req.json(); return c.json(await service.registerSource(b.projectId, b.relativePath)); });
  app.post("/zhifa/sources/upload-session", async c => { const b = await c.req.json(); return c.json(await service.beginUpload(b.projectId, b.label)); });
  app.put("/zhifa/sources/upload", async c => c.json(await service.uploadFile(c.req.query("projectId") || "", c.req.query("uploadId") || "", c.req.query("relativePath") || "", c.req.raw.body)));
  app.post("/zhifa/sources/upload/complete", async c => { const b = await c.req.json(); return c.json(await service.completeUpload(b.projectId, b.uploadId)); });
  app.post("/zhifa/scan", async c => { const b = await c.req.json(); return c.json(await service.scan(b.projectId, b.sourceIds)); });
  app.get("/zhifa/media", async c => { const result = await service.media(c.req.query("projectId") || "", c.req.query("sourceId") || "", c.req.query("noteKey") || "", c.req.query("kind") || "image", Number(c.req.query("index"))); return new Response(new Uint8Array(result.bytes), { headers: { "content-type": result.contentType, "cache-control": "private, no-store", "x-content-type-options": "nosniff" } }); });
  app.get("/zhifa/accounts", async c => c.json(await service.accounts(c.req.query("projectId") || "")));
  app.post("/zhifa/accounts/authorize", async c => { const b = await c.req.json(); return c.json(await service.authorize(b.projectId, b.platform, b.accountNames)); });
  app.post("/zhifa/connection/test", async c => { const b = await c.req.json(); return c.json(await service.testConnection(b.projectId, b.target)); });
  app.get("/zhifa/records", async c => c.json(await service.records(c.req.query("projectId") || "", c.req.query("platform"), c.req.query("cursor") || "", Number(c.req.query("limit") || "80"), c.req.query("status") || "")));
  app.post("/zhifa/schedule/validate", async c => { const b = await c.req.json(); return c.json(await service.validateSchedule(b.projectId, b)); });
  app.post("/zhifa/import/preview", async c => { const b = await c.req.json(); return c.json(await service.previewImport(b.projectId, b.records)); });
  app.post("/zhifa/import/confirm", async c => { const b = await c.req.json(); return c.json(await service.confirmImport(b.projectId, b.previewId)); });
  app.get("/zhifa/import/jobs/:jobId", async c => c.json(await service.importJob(c.req.query("projectId") || "", c.req.param("jobId"))));
  app.post("/zhifa/scheduler/start", async c => { const b = await c.req.json(); return c.json(await service.scheduler(b.projectId, "start", b)); });
  app.post("/zhifa/scheduler/stop", async c => { const b = await c.req.json(); return c.json(await service.scheduler(b.projectId, "stop")); });
  app.post("/zhifa/publish", async c => { const b = await c.req.json(); return c.json(await service.scheduler(b.projectId, "publish", b)); });
  app.get("/zhifa/music/categories", async c => c.json(await service.music(c.req.query("projectId") || "", "categories", c.req.query("accountId") || "")));
  app.post("/zhifa/music/library", async c => { const b = await c.req.json(); return c.json(await service.music(b.projectId, "library", b.accountId, { keyword: b.keyword, nextPage: b.nextPage, categoryId: b.categoryId, categoryName: b.categoryName })); });
  app.post("/zhifa/music/validate", async c => { const b = await c.req.json(); return c.json(await service.music(b.projectId, "validate", b.accountId, { music: b.music })); });
  app.post("/zhifa/writing", async c => { const b = await c.req.json(); return c.json(await service.writing(b.projectId, b)); });
  app.post("/zhifa/writing/test", async c => { const b = await c.req.json(); return c.json(await service.testWriting(b.projectId)); });
  app.get("/zhifa/workspace-state", async c => c.json(await service.getWorkspaceState(c.req.query("projectId") || "")));
  app.put("/zhifa/workspace-state", async c => { const b = await c.req.json(); return c.json(await service.saveWorkspaceState(b.projectId || c.req.query("projectId") || "", b.expectedRevision, b.state)); });
  return app;
}
