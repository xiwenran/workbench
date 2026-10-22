import { Hono, type Context } from "hono";
import { GitHubRepositoryError, type GitHubRepositoryService } from "../../../packages/core/src/github-repository-service.js";
import { localSessionGuard, type LocalSessionOptions } from "../local-session.js";

export function createGitHubRouter(service: GitHubRepositoryService, options: LocalSessionOptions) {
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
  return app;
}
