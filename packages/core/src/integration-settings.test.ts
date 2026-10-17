import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { SettingsStore } from "./settings-store.js";
import { IntegrationSettingsService } from "./integration-settings.js";
import type { IntegrationSecretName } from "./integration-settings-types.js";

test("integration preferences survive reopening and general settings saves without losing either namespace", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-integration-settings-"));
  const store = new SettingsStore({ appDataDir: root }); const service = new IntegrationSettingsService(store);
  await service.update("rongjing", { ai: { model: "sample-model" }, cache: { retentionDays: 90 } });
  await service.update("zhifa", { feishu: { appId: "sample-app" }, schedule: { periods: [{ startTime: "08:00", endTime: "20:00", intervalMinutes: 40 }] } });
  const general = await store.load(); delete general.integrations; await store.save({ ...general, projectRoot: "/sample/projects" });
  const reopened = new IntegrationSettingsService(new SettingsStore({ appDataDir: root }));
  assert.equal((await reopened.read("rongjing")).ai.model, "sample-model");
  assert.equal((await reopened.read("rongjing")).cache.retentionDays, 90);
  assert.equal((await reopened.read("zhifa")).feishu.appId, "sample-app");
  assert.equal((await reopened.read("zhifa")).schedule.periods[0]?.intervalMinutes, 40);
  assert.equal((await store.load()).projectRoot, "/sample/projects");
});

test("unknown fields, secret fields and unsupported actions cannot be saved through preferences", async () => {
  const store = new SettingsStore({ appDataDir: await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-integration-invalid-")) });
  const service = new IntegrationSettingsService(store);
  const credentialUrl = new URL("https://example.test");
  credentialUrl.username = "user";
  credentialUrl.password = "password";
  for (const patch of [{ unknown: true }, { ai: { apiKey: "sample-private" } }, { cache: { retentionDays: 0 } }, { cache: { retentionDays: 1.5 } }, { ai: { baseUrl: credentialUrl.toString() } }]) await assert.rejects(service.update("rongjing", patch));
  for (const patch of [{ feishu: { appToken: "sample-private" } }, { feishu: { tables: { xiaohongshu: { appToken: "sample-private" } } } }, { schedule: { isMasterPublisher: true } }, { capabilities: { backup: true } }, { schedule: { periods: [{ startTime: "99:00", endTime: "12:00", intervalMinutes: 2 }] } }]) await assert.rejects(service.update("zhifa", patch));
  await assert.rejects(store.save({ ...await store.load(), integrations: { rongjing: { ai: { apiKey: "sample-private" } } } as never }));
  assert.equal((await service.read("rongjing")).capabilities.secretStorage, false);
  await assert.rejects(service.setSecret("rongjing", { name: "aiApiKey", value: "sample-private" }));
});

test("secret interface writes only allowlisted slots and returns configured flags without plaintext", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-integration-secret-"));
  const secrets = new Map<IntegrationSecretName, string>();
  const service = new IntegrationSettingsService(new SettingsStore({ appDataDir: root }), { available: async () => true, has: async name => secrets.has(name), write: async (name, value) => { if (value === null) secrets.delete(name); else secrets.set(name, value); } });
  await service.update("rongjing", { cache: { autoCleanup: true } });
  const saved = await service.setSecret("rongjing", { name: "aiApiKey", value: "sample-private-value" });
  assert.equal((saved as { ai: { apiKeyConfigured: boolean } }).ai.apiKeyConfigured, true);
  const zhifa = await service.setSecret("zhifa", { name: "feishuAppToken", value: "sample-private-value" });
  assert.equal((zhifa as { feishu: { appTokenConfigured: boolean } }).feishu.appTokenConfigured, true);
  assert.doesNotMatch(JSON.stringify(saved) + JSON.stringify(zhifa) + await fs.readFile(path.join(root, "state/settings.json"), "utf8"), /sample-private-value/);
  await service.update("rongjing", { ai: { model: "changed" } }); assert.equal(secrets.get("aiApiKey"), "sample-private-value");
  await service.setSecret("rongjing", { name: "aiApiKey", value: null }); assert.equal((await service.read("rongjing")).ai.apiKeyConfigured, false);
  await assert.rejects(service.setSecret("rongjing", { name: "feishuAppSecret", value: "sample" }));
  await assert.rejects(service.setSecret("zhifa", { name: "../../outside", value: "sample" }));
  await assert.rejects(service.setSecret("zhifa", { name: "feishuAppToken", value: "sample", filename: "elsewhere" }));
});
