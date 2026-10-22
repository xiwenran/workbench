import { withLocalHttp } from "../test-http.js";
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { SettingsStore } from "../../../packages/core/src/settings-store.js";
import { IntegrationSettingsService } from "../../../packages/core/src/integration-settings.js";
import { createIntegrationSettingsRouter } from "./integration-settings.js";
import { Hono } from "hono";
import { WorkbenchService } from "../../../packages/core/src/workbench-service.js";
import { createBootstrapRouter } from "./bootstrap.js";

test("integration settings endpoints require same-origin session and reject unsupported/secret patches", async () => {
  const service = new IntegrationSettingsService(new SettingsStore({ appDataDir: await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-integration-route-")) }));
  const app = createIntegrationSettingsRouter(service, { port: 3722, sessionToken: "synthetic-session" });
  withLocalHttp(app, 3722);
  const headers = { Host: "localhost:3722", "X-Tuyan-Session": "synthetic-session", "Content-Type": "application/json" };
  assert.equal((await app.request("http://localhost:3722/settings/integrations/zhifa")).status, 401);
  assert.equal((await app.request("http://localhost:3722/settings/integrations/zhifa", { headers: { ...headers, Origin: "https://other.test" } })).status, 403);
  const response = await app.request("http://localhost:3722/settings/integrations/rongjing", { method: "PATCH", headers, body: JSON.stringify({ ai: { model: "sample" } }) });
  assert.equal(response.status, 200); assert.equal((await response.json()).ai.model, "sample");
  for (const body of [{ ai: { apiKey: "private-sample" } }, { backup: true }]) {
    const result = await app.request("http://localhost:3722/settings/integrations/rongjing", { method: "PATCH", headers, body: JSON.stringify(body) });
    assert.equal(result.status, 400); assert.doesNotMatch(await result.text(), /private-sample/);
  }
  const unsupported = await app.request("http://localhost:3722/settings/integrations/zhifa/secret", { method: "POST", headers, body: JSON.stringify({ name: "aiWritingApiKey", value: "private-sample" }) });
  assert.equal(unsupported.status, 400); assert.doesNotMatch(await unsupported.text(), /private-sample/);
  assert.equal((await app.request("http://localhost:3722/settings/integrations/rongjing/backup", { method: "POST", headers })).status, 404);
});

test("mounted integration routes conceal vault failures and malformed secret request contents", async () => {
  const service = new IntegrationSettingsService(new SettingsStore({ appDataDir: await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-integration-errors-")) }), { available: async () => true, has: async () => { throw new Error("synthetic-private-backend-diagnostic"); }, write: async () => { throw new Error("synthetic-private-backend-diagnostic"); } });
  const app = new Hono();
  app.route("/api", createIntegrationSettingsRouter(service, { port: 3722, sessionToken: "synthetic-session" }));
  withLocalHttp(app, 3722);
  app.onError((error, c) => c.json({ error: error.message }, 500));
  const headers = { Host: "localhost:3722", "X-Tuyan-Session": "synthetic-session", "Content-Type": "application/json" };
  const read = await app.request("http://localhost:3722/api/settings/integrations/rongjing", { headers });
  assert.equal(read.status, 500); assert.doesNotMatch(await read.text(), /synthetic-private/);
  const malformed = await app.request("http://localhost:3722/api/settings/integrations/zhifa/secret", { method: "POST", headers, body: "synthetic-private-invalid-json" });
  assert.equal(malformed.status, 400); assert.doesNotMatch(await malformed.text(), /synthetic-private/);
});

test("unauthenticated legacy settings save preserves integrations while ordinary preferences still save", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-integration-legacy-"));
  const appDataDir = path.join(root, "app"); const projectsRoot = path.join(root, "projects");
  const workbench = new WorkbenchService({ appDataDir, projectsRoot });
  const integration = new IntegrationSettingsService(new SettingsStore({ appDataDir }));
  await integration.update("rongjing", { ai: { model: "guarded-original" } });
  const app = new Hono(); app.route("/api", createBootstrapRouter(workbench));
  app.route("/api", createIntegrationSettingsRouter(integration, { port: 3722, sessionToken: "synthetic-session" }));
  withLocalHttp(app, 3722);
  const preferences = { ...await workbench.loadSettings(), projectRoot: projectsRoot, skillsRepoUrl: "https://example.test/ordinary", integrations: { rongjing: { ai: { model: "legacy-bypass-attempt" } } } };
  const legacy = await app.request("http://localhost:3722/api/settings", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(preferences) });
  assert.equal(legacy.status, 200);
  assert.equal((await workbench.loadSettings()).skillsRepoUrl, "https://example.test/ordinary");
  assert.equal((await integration.read("rongjing")).ai.model, "guarded-original");
  const guarded = await app.request("http://localhost:3722/api/settings/integrations/rongjing", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ai: { model: "unauthorized" } }) });
  assert.equal(guarded.status, 401); assert.equal((await integration.read("rongjing")).ai.model, "guarded-original");
  const authorized = await app.request("http://localhost:3722/api/settings/integrations/rongjing", { method: "PATCH", headers: { Host: "localhost:3722", "Content-Type": "application/json", "X-Tuyan-Session": "synthetic-session" }, body: JSON.stringify({ ai: { model: "guarded-updated" } }) });
  assert.equal(authorized.status, 200); assert.equal((await integration.read("rongjing")).ai.model, "guarded-updated");
});

test("HTTP settings expose only configured status and provide no runtime credential read route", async () => {
  let runtimeReads = 0;
  const service = new IntegrationSettingsService(new SettingsStore({ appDataDir: await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-integration-http-secrets-")) }), { available: async () => true, has: async () => true, write: async () => {}, readRuntime: async () => { runtimeReads++; throw new Error("synthetic-private-runtime"); } });
  const app = createIntegrationSettingsRouter(service, { port: 3722, sessionToken: "synthetic-session" });
  withLocalHttp(app, 3722);
  const headers = { Host: "localhost:3722", "X-Tuyan-Session": "synthetic-session", "Content-Type": "application/json" };
  const response = await app.request("http://localhost:3722/settings/integrations/zhifa", { headers });
  assert.equal(response.status, 200); const value = await response.json();
  assert.equal(value.yixiaoer.apiKeyConfigured, true); assert.equal(Object.hasOwn(value.yixiaoer, "apiKey"), false);
  assert.equal(value.yixiaoer.clientId, "");
  for (const path of ["/settings/integrations/zhifa/runtime", "/settings/integrations/zhifa/secret", "/settings/integrations/rongjing/readRuntime"]) assert.equal((await app.request(`http://localhost:3722${path}`, { headers })).status, 404);
  const read = await app.request("http://localhost:3722/settings/integrations/zhifa/secret", { method: "POST", headers, body: JSON.stringify({ name: "yixiaoerApiKey", action: "read" }) });
  assert.equal(read.status, 400); assert.equal(runtimeReads, 0);
});
