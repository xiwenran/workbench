import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { localSessionGuard, type LocalSessionOptions } from "../local-session.js";
import { IntegrationSettingsError, type IntegrationSettingsService } from "../../../packages/core/src/integration-settings.js";

export function createIntegrationSettingsRouter(service: IntegrationSettingsService, options: LocalSessionOptions) {
  const app = new Hono();
  app.use("/settings/integrations/*", localSessionGuard(options));
  app.use("/settings/integrations/*", bodyLimit({ maxSize: 32768 }));
  app.onError((error, c) => c.json({ error: error instanceof IntegrationSettingsError ? error.message : error instanceof SyntaxError ? "请求格式无效。" : "设置操作失败，请重试。" }, error instanceof IntegrationSettingsError || error instanceof SyntaxError ? 400 : error instanceof HTTPException ? error.status : 500));
  app.get("/settings/integrations/rongjing", async c => c.json(await service.read("rongjing")));
  app.get("/settings/integrations/zhifa", async c => c.json(await service.read("zhifa")));
  app.patch("/settings/integrations/rongjing", async c => c.json(await service.update("rongjing", await c.req.json())));
  app.patch("/settings/integrations/zhifa", async c => c.json(await service.update("zhifa", await c.req.json())));
  app.post("/settings/integrations/rongjing/secret", async c => c.json(await service.setSecret("rongjing", await c.req.json())));
  app.post("/settings/integrations/zhifa/secret", async c => c.json(await service.setSecret("zhifa", await c.req.json())));
  app.post("/settings/integrations/rongjing/check", async c => c.json(await service.checkRongjingConnection()));
  return app;
}
