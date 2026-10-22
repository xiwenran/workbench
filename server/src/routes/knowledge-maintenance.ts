import { Hono } from "hono";
import { localSessionGuard, type LocalSessionOptions } from "../local-session.js";
import { KnowledgeLibraryError } from "../../../packages/core/src/knowledge-library.js";
import { KnowledgeMaintenanceError, maintenanceFail } from "../../../packages/core/src/knowledge-maintenance-io.js";
import type { KnowledgePublicationService } from "../../../packages/core/src/knowledge-publication-service.js";
import type { KnowledgeProfileService } from "../../../packages/core/src/knowledge-profile-service.js";

export function createKnowledgeMaintenanceRouter(publication: KnowledgePublicationService, profile: KnowledgeProfileService, options: LocalSessionOptions) {
  const app = new Hono(); app.use("/knowledge/maintenance/*", localSessionGuard(options));
  app.use("/knowledge/maintenance/*", async (c, next) => { c.header("Cache-Control", "no-store"); await next(); });
  for (const [name, service] of [["publication", publication], ["profile", profile]] as const) {
    for (const operation of ["inspect", "preview", "confirm"] as const) app.post(`/knowledge/maintenance/${name}/${operation}`, async c => {
      try {
        if (Object.keys(c.req.query()).length) return maintenanceFail("知识维护不接受额外路径或范围参数");
        let input: unknown; try { input = await c.req.json(); } catch { return maintenanceFail("知识维护请求必须为 JSON 对象"); }
        return c.json(await service[operation](input));
      } catch (error) {
        if (error instanceof KnowledgeMaintenanceError) return c.json({ error: error.message, code: error.code, result: error.result, missingPaths: error.missingPaths }, error.status);
        if (error instanceof KnowledgeLibraryError) return c.json({ error: error.message, code: error.code }, error.status);
        return c.json({ error: "知识维护未完成，请检查本机存储与原流程依赖", code: "MAINTENANCE_IO_ERROR" }, 500);
      }
    });
  }
  return app;
}
