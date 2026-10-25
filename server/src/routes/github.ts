import { Hono, type Context } from "hono";
import { GitHubRepositoryError, type GitHubRepositoryService } from "../../../packages/core/src/github-repository-service.js";
import type { ProjectBackupService } from "../../../packages/core/src/project-backup-service.js";
import { localSessionGuard, type LocalSessionOptions } from "../local-session.js";

export function createGitHubRouter(service: GitHubRepositoryService, options: LocalSessionOptions, backup?: ProjectBackupService) {
  const app = new Hono();
  app.use("/github/*", localSessionGuard(options));
  app.use("/github/*", async (c, next) => { c.header("Cache-Control", "no-store"); await next(); });
  const checked = (handler: (c: Context) => Promise<Response>) => async (c: Context) => {
    try { return await handler(c); }
    catch (error) {
      if (error instanceof GitHubRepositoryError) return c.json({ error: error.message, code: error.code }, error.status);
      return c.json({ error: "GitHub 本地服务操作失败", code: "GITHUB_STORAGE_ERROR" }, 500);
    }
  };
  app.get("/github/status", checked(async (c) => c.json(await service.status())));
  app.get("/github/repositories", checked(async (c) => {
    if (Object.keys(c.req.query()).some((key) => key !== "page")) throw new GitHubRepositoryError("仓库请求只接受页码", "INVALID_PAGE");
    return c.json(await service.repositories(c.req.query("page") ?? "1"));
  }));
  app.get("/github/mappings", checked(async (c) => c.json(await service.getMappings())));
  app.put("/github/mappings", checked(async (c) => {
    let input: unknown;
    try { input = await c.req.json(); } catch { throw new GitHubRepositoryError("关联参数必须为 JSON 对象", "INVALID_MAPPING"); }
    return c.json(await service.putMapping(input));
  }));
  if (backup) {
    const body = async (c: Context, keys: string[]) => {
      let value: unknown; try { value = await c.req.json(); } catch { throw new GitHubRepositoryError("参数必须是 JSON", "BACKUP_REJECTED"); }
      if (!value || Array.isArray(value) || typeof value !== "object" || Object.keys(value).sort().join(",") !== keys.sort().join(",") || Object.values(value).some(v => typeof v !== "string" || v.length > 2048)) throw new GitHubRepositoryError("备份参数无效", "BACKUP_REJECTED");
      return value as Record<string,string>;
    };
    // Backup writes are settings UI actions, never conversation tool confirmations.
    const userAction = (c: Context) => {
      if (c.req.header("x-workbench-user-action") !== "project-backup" || c.req.header("sec-fetch-site") !== "same-origin" || c.req.header("origin") !== new URL(c.req.url).origin) throw new GitHubRepositoryError("请在设置中本人确认本次操作", "USER_CONFIRMATION_REQUIRED", 403);
    };
    app.post("/github/backup/preview", checked(async c => { const b = await body(c,["projectId"]); return c.json(await backup.preview(b.projectId!)); }));
    app.post("/github/backup/confirm", checked(async c => { userAction(c); const b = await body(c,["id","confirmation"]); return c.json(await backup.confirm(b.id!,b.confirmation!),202); }));
    app.get("/github/backup/receipts", checked(async c => c.json(await backup.receipts())));
    app.post("/github/backup/reconcile", checked(async c => { const b=await body(c,["id"]); return c.json(await backup.reconcile(b.id!)); }));
    app.post("/github/backup/snapshots", checked(async c => { const b=await body(c,["projectId"]); return c.json(await backup.snapshots(b.projectId!)); }));
    app.post("/github/backup/restore", checked(async c => { userAction(c); const b=await body(c,["projectId","commit","prefix"]); return c.json(await backup.restore(b.projectId!,b.commit!,b.prefix!),202); }));
  }
  return app;
}
