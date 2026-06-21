import { Hono } from "hono";
import type { WorkbenchService } from "../../../../packages/core/src/workbench-service.js";

export function createSkillsRouter(svc: WorkbenchService) {
  const app = new Hono();

  // GET /api/skills/catalogs — 列出视觉 catalog（维度/选项）
  app.get("/skills/catalogs", async (c) => {
    const catalogs = await svc.listVisualCatalogs();
    return c.json(catalogs);
  });

  // POST /api/skills/sync — 从 GitHub 同步 skills
  app.post("/skills/sync", async (c) => {
    const result = await svc.syncSkills();
    return c.json(result);
  });

  // GET /api/skills — 列出已安装 skills
  app.get("/skills", async (c) => {
    const skills = await svc.listSkills();
    return c.json(skills);
  });

  return app;
}
