import { Hono } from "hono";
import { WorkspaceEnvironmentError, addWorktree, commitWorkspace, openWorkspace, pushWorkspace, readEnvironment, removeWorktree, switchBranch } from "../workspace-environment.js";

export function createWorkspaceEnvironmentRouter(roots: () => Promise<string[]>) {
  const app = new Hono();
  const run = async (action: () => Promise<unknown>) => {
    try { return { body: await action(), status: 200 as const }; }
    catch (error) {
      if (error instanceof WorkspaceEnvironmentError) return { body: { error: error.message }, status: error.status };
      throw error;
    }
  };
  app.get("/workspace/environment", async (c) => {
    const result = await run(async () => readEnvironment(c.req.query("cwd") ?? "", await roots()));
    return c.json(result.body, result.status);
  });
  app.post("/workspace/environment/open", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const result = await run(async () => { await openWorkspace(body.cwd, await roots(), body.target); return { ok: true }; });
    return c.json(result.body, result.status);
  });
  app.post("/workspace/environment/commit", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const result = await run(async () => ({ message: await commitWorkspace(body.cwd, await roots(), body.message) }));
    return c.json(result.body, result.status);
  });
  app.post("/workspace/environment/push", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const result = await run(async () => ({ message: await pushWorkspace(body.cwd, await roots()) }));
    return c.json(result.body, result.status);
  });
  app.post("/workspace/environment/switch", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const result = await run(async () => { await switchBranch(body.cwd, await roots(), body.branch); return { ok: true }; });
    return c.json(result.body, result.status);
  });
  app.post("/workspace/environment/worktree", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const result = await run(async () => ({ path: await addWorktree(body.cwd, await roots(), body.name) }));
    return c.json(result.body, result.status === 200 ? 201 : result.status);
  });
  app.post("/workspace/environment/worktree/remove", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const result = await run(async () => { await removeWorktree(body.cwd, await roots(), body.path, body.force); return { ok: true }; });
    return c.json(result.body, result.status);
  });
  return app;
}
