import { withLocalHttp } from "../test-http.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { Hono } from "hono";
import { ZhifaIntegrationService, type ZhifaRuntimeConfig } from "../../../packages/core/src/zhifa-integration.js";
import { createZhifaIntegrationRouter } from "./zhifa-integration.js";
import { validateIntegrationSettings } from "../../../packages/core/src/integration-settings.js";
import { backupHash } from "../../../packages/core/src/zhifa-backup.js";
import type { ZhifaRuntime } from "../../../packages/core/src/zhifa-integration.js";

test("知发全部入口有本机会话门禁；状态不泄露凭据且上传/草稿契约真实", async () => {
  const out = path.resolve(".tmp/full-integration-20261017/zhifa"); await fs.mkdir(out, { recursive: true });
  const root = await fs.mkdtemp(path.join(out, "routes-")); await fs.mkdir(path.join(root, "project"));
  const config: ZhifaRuntimeConfig = { feishu: { appId: "fixture-id", appSecret: "secret-not-for-browser", appToken: null, tableId: "", tables: { xiaohongshu: { appToken: null, tableId: "" }, douyin: { appToken: null, tableId: "" } } }, yixiaoer: { apiKey: null, teamId: "", clientId: "" }, schedule: { periods: [], isMasterPublisher: false }, defaultMusic: null };
  const service = new ZhifaIntegrationService({ dataRoot: root, runtimeModulePath: path.resolve("vendor/zhifa/integration-runtime.mjs"), getRuntimeConfig: async () => config, getProjectRoot: async id => { assert.equal(id, "p1"); return path.join(root, "project"); } });
  const app = new Hono(); app.route("/api", createZhifaIntegrationRouter(service, { port: 3219, sessionToken: "fixture-session" }));
  withLocalHttp(app, 3219);
  for (const endpoint of ["status", "sources/upload-session", "sources/upload", "sources/upload/complete", "scan", "accounts", "accounts/authorize", "records", "media", "writing", "writing/test", "workspace-state", "scheduler/start", "scheduler/stop", "publish", "import/preview", "import/confirm", "music/library", "backups/export", "backups/preview", "backups/restore"]) {
    const response = await app.request(`/api/zhifa/${endpoint}?projectId=p1`); assert.equal(response.status, 401, endpoint);
  }
  const headers = { Host: "localhost:3219", "x-tuyan-session": "fixture-session", "content-type": "application/json" };
  assert.equal((await app.request("/api/zhifa/status?projectId=p1", { headers: { ...headers, origin: "https://evil.invalid" } })).status, 403);
  const status = await app.request("/api/zhifa/status?projectId=p1", { headers }); assert.equal(status.status, 200); const statusText = await status.text(); assert.ok(!statusText.includes("secret-not-for-browser")); assert.equal(JSON.parse(statusText).scheduler.running, false);
  assert.deepEqual(await (await app.request("/api/zhifa/workspace-state?projectId=p1", { headers })).json(), { revision: 0, state: null });
  for (const endpoint of ["writing", "writing/test"]) {
    const response = await app.request(`/api/zhifa/${endpoint}`, { method: "POST", headers, body: JSON.stringify({ projectId: "p1", topic: "主题", imageNames: [] }) });
    assert.equal(response.status, 404, endpoint);
  }
  const parsedStatus = JSON.parse(statusText); assert.equal("writing" in parsedStatus.capabilities, false); assert.equal("writing" in parsedStatus.configured, false);
  const missing = await app.request("/api/zhifa/connection/test", { method: "POST", headers, body: JSON.stringify({ projectId: "p1", target: "yixiaoer" }) }); assert.equal(missing.status, 503); assert.match((await missing.json()).error, /请先/);
  const upload = await app.request("/api/zhifa/sources/upload-session", { method: "POST", headers, body: JSON.stringify({ projectId: "p1", label: "fixture" }) }); assert.equal(upload.status, 200); const session = await upload.json();
  const write = await app.request(`/api/zhifa/sources/upload?projectId=p1&uploadId=${session.uploadId}&relativePath=topic%2F1.png`, { method: "PUT", headers: { Host: "localhost:3219", "x-tuyan-session": "fixture-session" }, body: new Uint8Array([137, 80, 78, 71]) }); assert.equal(write.status, 200);
  const complete = await app.request("/api/zhifa/sources/upload/complete", { method: "POST", headers, body: JSON.stringify({ projectId: "p1", uploadId: session.uploadId }) }); assert.equal(complete.status, 200); assert.equal((await complete.json()).sourceId, session.sourceId);
  const malformed = await app.request("/api/zhifa/scan", { method: "POST", headers, body: "{" }); assert.equal(malformed.status, 400);
  await service.dispose();
});
test("迁移备份真实路由导出、预览与确认恢复，未确认请求不写入", async () => {
  const base = path.resolve(".tmp/backup-repair-20261019/routes"); await fs.mkdir(base, { recursive: true });
  const root = await fs.mkdtemp(path.join(base, "project-")); await fs.mkdir(path.join(root, "materials")); await fs.writeFile(path.join(root, "materials/1.png"), "fixture-image");
  let preferences = validateIntegrationSettings({}).zhifa;
  const runtimeConfig = { ...preferences, feishu: { ...preferences.feishu, appSecret: null, appToken: null, tables: { xiaohongshu: { tableId: "", appToken: null }, douyin: { tableId: "", appToken: null } } }, yixiaoer: { ...preferences.yixiaoer, apiKey: null } };
  const service = new ZhifaIntegrationService({ dataRoot: path.join(root, "data"), getProjectRoot: async () => root, getRuntimeConfig: async () => runtimeConfig, runtimeFactory: () => ({ activity: () => ({ running: false, publishing: false, scanning: false, queued: 0 }), dispose() {} } as unknown as ZhifaRuntime), backupSettings: { read: async () => preferences, apply: async (expected, value) => { assert.equal(expected, backupHash(preferences)); preferences = value; } } });
  const app = new Hono(); app.route("/api", createZhifaIntegrationRouter(service, { port: 3229, sessionToken: "fixture-backup-session" }));
  withLocalHttp(app, 3229);
  const headers = { Host: "localhost:3229", "x-tuyan-session": "fixture-backup-session", "content-type": "application/json" };
  const post = (route: string, body: unknown) => app.request(`/api/zhifa/${route}`, { method: "POST", headers, body: JSON.stringify(body) });
  try {
    assert.equal((await post("sources", { projectId: "p", relativePath: "materials" })).status, 200);
    const exported = await post("backups/export", { projectId: "p" }); assert.equal(exported.status, 200); assert.equal(exported.headers.get("cache-control"), "no-store");
    const backup = await exported.json(); assert.ok(backup.projectFiles["materials/1.png"]);
    const response = await post("backups/preview", { projectId: "p", backup }); assert.equal(response.status, 200); const preview = await response.json();
    assert.equal((await post("backups/restore", { projectId: "p", previewId: preview.previewId, confirm: false, otherInstancesClosed: true })).status, 400);
    const restored = await post("backups/restore", { projectId: "p", previewId: preview.previewId, confirm: true, otherInstancesClosed: true }); assert.equal(restored.status, 200, await restored.clone().text()); assert.equal((await restored.json()).restored, true);
  } finally { await service.dispose(); }
});
