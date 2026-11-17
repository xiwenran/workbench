import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { isSidebarModule } from "../../../packages/core/src/sidebar-navigation.js";
import type { WorkbenchService } from "../../../packages/core/src/workbench-service.js";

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

  app.patch("/settings/sidebar-navigation", bodyLimit({ maxSize: 1024 }), async (c) => {
    const input = await c.req.json().catch(() => null);
    if (!isSidebarModule(input?.module) || typeof input.visible !== "boolean") {
      return c.json({ error: "侧栏导航设置无效。" }, 400);
    }
    return c.json(await svc.setSidebarVisibility(input.module, input.visible));
  });

  return app;
}
