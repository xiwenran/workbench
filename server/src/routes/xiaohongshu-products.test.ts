import { withLocalHttp } from "../test-http.js";
import assert from "node:assert/strict";
import test from "node:test";
import { Hono } from "hono";
import { createXiaohongshuProductsRouter } from "./xiaohongshu-products.js";
import { ProductWorkspaceError, type XiaohongshuProductWorkspaceService } from "../../../packages/core/src/xiaohongshu-product-workspace.js";
import { IntegrationSettingsError } from "../../../packages/core/src/integration-settings.js";

const origin = "http://localhost:3722";
const headers = { Host: "localhost:3722", "X-Tuyan-Session": "synthetic-session", "Content-Type": "application/json" };
function setup(knownSettingsError = false) {
  const calls: string[] = [];
  const service = {
    workspace: async (id: string) => { calls.push(`workspace:${id}`); return { templates: [] }; },
    addTemplate: async (data: unknown) => { calls.push("template"); return data; },
    preview: async (id: string) => { if (id !== "registered") throw new ProductWorkspaceError("模板不存在。"); return { bytes: Buffer.from([137,80,78,71]), contentType: "image/png" }; },
    createBatch: async () => ({ batchDirectory: "/project/商品/商品名/批次" }),
    settings: async () => ({ mcp: { url: "https://example.test", tokenConfigured: true }, capabilities: { secretStorage: true } }),
    updateSettings: async () => { throw knownSettingsError ? new IntegrationSettingsError("synthetic-private-validation") : new Error("synthetic-private-backend"); },
    setSecret: async () => { throw new Error("synthetic-private-secret"); },
    check: async () => ({ status: "unconfigured", message: "尚未配置上传" }),
    upload: async () => { calls.push("upload"); throw new ProductWorkspaceError("上传前须确认本次项目文件与网盘目标目录。"); },
  } as unknown as XiaohongshuProductWorkspaceService;
  const app = new Hono(); app.route("/api", createXiaohongshuProductsRouter(service, { port: 3722, sessionToken: "synthetic-session" }));
  withLocalHttp(app, 3722);
  app.onError((error, c) => c.json({ error: error.message }, 500));
  return { app, calls };
}
test("product API requires local session and same origin for reads and writes", async () => {
  const { app, calls } = setup();
  for (const [suffix, method] of [["workspace?projectId=p", "GET"], ["templates", "POST"], ["settings", "GET"], ["drive/upload", "POST"]]) {
    assert.equal((await app.request(`${origin}/api/xiaohongshu-products/${suffix}`, { method })).status, 401);
    assert.equal((await app.request(`${origin}/api/xiaohongshu-products/${suffix}`, { method, headers: { ...headers, Origin: "https://evil.example" } })).status, 403);
  }
  assert.equal(calls.length, 0);
  const result = await app.request(`${origin}/api/xiaohongshu-products/workspace?projectId=project`, { headers });
  assert.equal(result.status, 200); assert.deepEqual(calls, ["workspace:project"]);
});
test("API serves only registered previews and conceals backend failures and malformed secrets", async () => {
  const { app } = setup();
  const preview = await app.request(`${origin}/api/xiaohongshu-products/templates/registered/preview`, { headers });
  assert.equal(preview.status, 200); assert.equal(preview.headers.get("content-type"), "image/png"); assert.equal(preview.headers.get("x-content-type-options"), "nosniff");
  assert.equal((await app.request(`${origin}/api/xiaohongshu-products/templates/unregistered/preview`, { headers })).status, 400);
  for (const [suffix, method, body] of [["settings", "PATCH", "{}"], ["settings/secret", "PUT", '{"name":"mcpToken","value":"synthetic-private"}'], ["settings/secret", "PUT", "synthetic-private-invalid-json"]]) {
    const result = await app.request(`${origin}/api/xiaohongshu-products/${suffix}`, { method, headers, body });
    assert.ok(result.status >= 400); assert.doesNotMatch(await result.text(), /synthetic-private/);
  }
  assert.equal((await app.request(`${origin}/api/xiaohongshu-products/settings/secret`, { headers })).status, 404);
  const upload = await app.request(`${origin}/api/xiaohongshu-products/drive/upload`, { method: "POST", headers, body: "{}" }); assert.equal(upload.status, 400);
});
test("API maps recognized settings validation to a concealed client error", async () => {
  const { app } = setup(true);
  const result = await app.request(`${origin}/api/xiaohongshu-products/settings`, { method: "PATCH", headers, body: "{}" });
  assert.equal(result.status, 400); assert.doesNotMatch(await result.text(), /synthetic-private/);
});
