import { Hono } from "hono";
import type { WorkbenchService } from "../../../../packages/core/src/workbench-service.js";

export function createBootstrapRouter(svc: WorkbenchService) {
  const app = new Hono();

  // GET /api/bootstrap — 启动状态（settings + projects + groups + environment）
  app.get("/bootstrap", async (c) => {
    const state = await svc.getBootstrapState();
    return c.json(state);
  });

  // POST /api/settings — 保存全局设置
  app.post("/settings", async (c) => {
    const input = await c.req.json();
    const result = await svc.saveSettings(input);
    return c.json(result);
  });

  return app;
}
