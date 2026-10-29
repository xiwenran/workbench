import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { localSessionGuard, type LocalSessionOptions } from "../local-session.js";
import { ProductWorkspaceError, type XiaohongshuProductWorkspaceService } from "../../../packages/core/src/xiaohongshu-product-workspace.js";
import { IntegrationSettingsError } from "../../../packages/core/src/integration-settings.js";

export function createXiaohongshuProductsRouter(service: XiaohongshuProductWorkspaceService, options: LocalSessionOptions) {
  const settingsOperation = async <T>(operation: () => Promise<T>) => {
    try { return await operation(); }
    catch (error) { if (error instanceof IntegrationSettingsError) throw new ProductWorkspaceError("商品设置无效，请检查字段和连接参数。"); throw error; }
  };
  const app = new Hono();
  app.use("/xiaohongshu-products/*", localSessionGuard(options));
  app.use("/xiaohongshu-products/*", bodyLimit({ maxSize: 32768 }));
  app.onError((error, c) => c.json({ error: error instanceof ProductWorkspaceError ? error.message : error instanceof SyntaxError ? "请求格式无效。" : "商品工作区操作失败，请核对设置后重试。" }, error instanceof ProductWorkspaceError || error instanceof SyntaxError ? 400 : error instanceof HTTPException ? error.status : 500));
  app.get("/xiaohongshu-products/workspace", async c => c.json(await service.workspace(c.req.query("projectId") ?? "")));
  app.post("/xiaohongshu-products/templates", async c => c.json(await service.addTemplate(await c.req.json()), 201));
  app.post("/xiaohongshu-products/templates/:id/trash", async c => c.json(await service.trashTemplate(c.req.param("id"))));
  app.get("/xiaohongshu-products/templates/:id/preview", async c => {
    const result = await service.preview(c.req.param("id"));
    c.header("Content-Type", result.contentType); c.header("X-Content-Type-Options", "nosniff"); c.header("Cache-Control", "private, no-store");
    return c.body(new Uint8Array(result.bytes));
  });
  app.post("/xiaohongshu-products/batches", async c => c.json(await service.createBatch(await c.req.json()), 201));
  app.get("/xiaohongshu-products/settings", async c => c.json(await settingsOperation(() => service.settings())));
  app.patch("/xiaohongshu-products/settings", async c => { const input = await c.req.json(); return c.json(await settingsOperation(() => service.updateSettings(input))); });
  app.put("/xiaohongshu-products/settings/secret", async c => { const input = await c.req.json(); await settingsOperation(() => service.setSecret(input)); return c.json({ saved: true }); });
  app.post("/xiaohongshu-products/settings/check", async c => { const input = await c.req.json(); return c.json(await settingsOperation(() => service.check(input))); });
  app.post("/xiaohongshu-products/drive/upload", async c => c.json(await service.upload(await c.req.json())));
  return app;
}
