import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { Hono } from "hono";
import { ZhifaIntegrationService, type ZhifaRuntimeConfig } from "../../../packages/core/src/zhifa-integration.js";
import { createZhifaIntegrationRouter } from "./zhifa-integration.js";

test("知发全部入口有本机会话门禁；状态不泄露凭据且上传/草稿契约真实", async () => {
  const out = path.resolve(".tmp/full-integration-20261017/zhifa"); await fs.mkdir(out, { recursive: true });
  const root = await fs.mkdtemp(path.join(out, "routes-")); await fs.mkdir(path.join(root, "project"));
  const config: ZhifaRuntimeConfig = { feishu: { appId: "fixture-id", appSecret: "secret-not-for-browser", appToken: null, tableId: "", tables: { xiaohongshu: { appToken: null, tableId: "" }, douyin: { appToken: null, tableId: "" } } }, yixiaoer: { apiKey: null, teamId: "", clientId: "" }, writing: { enabled: false, provider: "openai", apiBaseUrl: "", model: "", apiKey: null }, schedule: { periods: [], isMasterPublisher: false }, defaultMusic: null };
  const service = new ZhifaIntegrationService({ dataRoot: root, runtimeModulePath: path.resolve("vendor/zhifa/integration-runtime.mjs"), getRuntimeConfig: async () => config, getProjectRoot: async id => { assert.equal(id, "p1"); return path.join(root, "project"); } });
  const app = new Hono(); app.route("/api", createZhifaIntegrationRouter(service, { port: 3219, sessionToken: "fixture-session" }));
  for (const endpoint of ["status", "sources/upload-session", "sources/upload", "sources/upload/complete", "scan", "accounts", "accounts/authorize", "records", "media", "writing", "writing/test", "workspace-state", "scheduler/start", "scheduler/stop", "publish", "import/preview", "import/confirm", "music/library"]) {
    const response = await app.request(`/api/zhifa/${endpoint}?projectId=p1`); assert.equal(response.status, 401, endpoint);
  }
  const headers = { Host: "localhost:3219", "x-tuyan-session": "fixture-session", "content-type": "application/json" };
  assert.equal((await app.request("/api/zhifa/status?projectId=p1", { headers: { ...headers, origin: "https://evil.invalid" } })).status, 403);
  const status = await app.request("/api/zhifa/status?projectId=p1", { headers }); assert.equal(status.status, 200); const statusText = await status.text(); assert.ok(!statusText.includes("secret-not-for-browser")); assert.equal(JSON.parse(statusText).scheduler.running, false);
  assert.deepEqual(await (await app.request("/api/zhifa/workspace-state?projectId=p1", { headers })).json(), { revision: 0, state: null });
  const missing = await app.request("/api/zhifa/connection/test", { method: "POST", headers, body: JSON.stringify({ projectId: "p1", target: "yixiaoer" }) }); assert.equal(missing.status, 503); assert.match((await missing.json()).error, /请先/);
  const upload = await app.request("/api/zhifa/sources/upload-session", { method: "POST", headers, body: JSON.stringify({ projectId: "p1", label: "fixture" }) }); assert.equal(upload.status, 200); const session = await upload.json();
  const write = await app.request(`/api/zhifa/sources/upload?projectId=p1&uploadId=${session.uploadId}&relativePath=topic%2F1.png`, { method: "PUT", headers: { Host: "localhost:3219", "x-tuyan-session": "fixture-session" }, body: new Uint8Array([137, 80, 78, 71]) }); assert.equal(write.status, 200);
  const complete = await app.request("/api/zhifa/sources/upload/complete", { method: "POST", headers, body: JSON.stringify({ projectId: "p1", uploadId: session.uploadId }) }); assert.equal(complete.status, 200); assert.equal((await complete.json()).sourceId, session.sourceId);
  const malformed = await app.request("/api/zhifa/scan", { method: "POST", headers, body: "{" }); assert.equal(malformed.status, 400);
  await service.dispose();
});
