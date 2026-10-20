import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { SettingsStore } from "./settings-store.js";
import { createIntegrationRuntimeCredentials, IntegrationSettingsService, type IntegrationRuntimeSecrets } from "./integration-settings.js";
import type { IntegrationSecretName } from "./integration-settings-types.js";

test("关闭工作台发布主机保存成功后撤回发布，开启仅保存偏好", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "workbench-publisher-role-"));
  const store = new SettingsStore({ appDataDir: root });
  let stopped = 0;
  const service = new IntegrationSettingsService(store, undefined, { onZhifaPublisherDisabled: () => { stopped++; } });
  await service.update("zhifa", { schedule: { isMasterPublisher: true } });
  assert.equal(stopped, 0);
  await service.update("zhifa", { schedule: { isMasterPublisher: false } });
  assert.equal(stopped, 1);
  assert.equal((await new IntegrationSettingsService(store).read("zhifa")).schedule.isMasterPublisher, false);
  await service.update("rongjing", { ai: { model: "fixture" } });
  assert.equal(stopped, 1);
});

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

test("runtime credential facade maps only fixed purposes and normal settings never contain secrets", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-integration-runtime-"));
  const store = new SettingsStore({ appDataDir: root });
  const reads: string[] = [];
  const bundles: IntegrationRuntimeSecrets = { rongjingImage: { apiKey: "synthetic-image-secret" }, zhifaFeishu: { appSecret: "synthetic-feishu-secret", appToken: "synthetic-table-secret", xiaohongshuAppToken: null, douyinAppToken: "synthetic-douyin-secret" }, zhifaWriting: { apiKey: "synthetic-writing-secret" }, zhifaYixiaoer: { apiKey: "synthetic-publisher-secret" } };
  const vault = { available: async () => true, has: async () => true, write: async () => {}, readRuntime: async <P extends keyof IntegrationRuntimeSecrets>(purpose: P): Promise<IntegrationRuntimeSecrets[P]> => { reads.push(purpose); return bundles[purpose]; } };
  const settings = new IntegrationSettingsService(store, vault);
  await settings.update("zhifa", { yixiaoer: { teamId: "sample-team", clientId: "" }, feishu: { appId: "sample-app", tableId: "sample-table" } });
  const credentials = createIntegrationRuntimeCredentials(store, vault);
  assert.deepEqual(await credentials.rongjingImage(), { baseUrl: "https://api.openai.com/v1", model: "gpt-image-2", apiKey: "synthetic-image-secret" });
  assert.equal((await credentials.zhifaFeishu()).tables.douyin.appToken, "synthetic-douyin-secret");
  assert.equal((await credentials.zhifaWriting()).apiKey, "synthetic-writing-secret");
  assert.deepEqual(await credentials.zhifaYixiaoer(), { teamId: "sample-team", clientId: "", apiKey: "synthetic-publisher-secret" });
  assert.deepEqual(reads, ["rongjingImage", "zhifaFeishu", "zhifaWriting", "zhifaYixiaoer"]);
  assert.equal((await settings.read("zhifa")).yixiaoer.apiKeyConfigured, true);
  assert.doesNotMatch(JSON.stringify(await settings.read("zhifa")) + await fs.readFile(path.join(root, "state/settings.json"), "utf8"), /synthetic-.*secret/);
  await assert.rejects(settings.update("zhifa", { yixiaoer: { apiKey: "synthetic-forbidden" } }));
  assert.equal((await createIntegrationRuntimeCredentials(store).rongjingImage()).apiKey, null);
  const failing = createIntegrationRuntimeCredentials(store, { ...vault, readRuntime: async () => { throw new Error("synthetic-private-detail"); } });
  await assert.rejects(failing.zhifaYixiaoer(), error => error instanceof Error && !error.message.includes("synthetic-private-detail"));
});

test("Rongjing connection check only queries saved model list and never follows redirects or echoes remote errors", async () => {
  const store = new SettingsStore({ appDataDir: await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-rongjing-connection-")) });
  const bundles: IntegrationRuntimeSecrets = { rongjingImage: { apiKey: "synthetic-private-key" }, zhifaFeishu: { appSecret: null, appToken: null, xiaohongshuAppToken: null, douyinAppToken: null }, zhifaWriting: { apiKey: null }, zhifaYixiaoer: { apiKey: null } };
  const vault = { available: async () => true, has: async () => true, write: async () => {}, readRuntime: async <P extends keyof IntegrationRuntimeSecrets>(purpose: P) => bundles[purpose] };
  let status = 200; const calls: string[] = [];
  const mockFetch: typeof fetch = async (url, init) => {
    calls.push(String(url)); assert.equal(init?.method, "GET"); assert.equal(init?.redirect, "error");
    assert.equal((init?.headers as Record<string, string>).Authorization, "Bearer synthetic-private-key");
    return new Response(status === 200 ? JSON.stringify({ data: [{ id: "gpt-image-2" }] }) : "synthetic-private-remote-error", { status });
  };
  const service = new IntegrationSettingsService(store, vault, { fetch: mockFetch });
  const good = await service.checkRongjingConnection(); assert.equal(good.status, "connected"); assert.equal(good.modelVisible, true);
  status = 401; const denied = await service.checkRongjingConnection(); assert.equal(denied.status, "error"); assert.doesNotMatch(JSON.stringify(denied), /synthetic-private/);
  status = 404; assert.equal((await service.checkRongjingConnection()).status, "unsupported");
  assert.ok(calls.every(url => url === "https://api.openai.com/v1/models"));
  assert.equal((await new IntegrationSettingsService(store).checkRongjingConnection()).status, "unconfigured");
});

test("publisher role preference persists without starting any scheduler", async () => {
  const store = new SettingsStore({ appDataDir: await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-publisher-preference-")) });
  const service = new IntegrationSettingsService(store, undefined, { zhifaRuntime: true });
  assert.equal((await service.read("zhifa")).schedule.isMasterPublisher, false);
  await service.update("zhifa", { schedule: { isMasterPublisher: true } });
  const reopened = new IntegrationSettingsService(store);
  assert.equal((await reopened.read("zhifa")).schedule.isMasterPublisher, true);
  assert.equal((await service.read("zhifa")).capabilities.publisherControl, true);
});

test("unavailable vault yields null credentials for local features while real vault errors remain explicit", async () => {
  const store = new SettingsStore({ appDataDir: await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-unavailable-vault-")) });
  let reads = 0;
  const unavailable = { available: async () => false, has: async () => false, write: async () => {}, readRuntime: async () => { reads++; throw new Error("must-not-read"); } };
  for (const vault of [undefined, unavailable]) {
    const credentials = createIntegrationRuntimeCredentials(store, vault);
    assert.equal((await credentials.rongjingImage()).apiKey, null);
    assert.deepEqual(await credentials.zhifaFeishu(), { appId: "", appSecret: null, appToken: null, tableId: "", wikiUrl: "", tables: { xiaohongshu: { tableId: "", appToken: null }, douyin: { tableId: "", appToken: null } } });
    assert.equal((await credentials.zhifaWriting()).apiKey, null); assert.equal((await credentials.zhifaYixiaoer()).apiKey, null);
  }
  assert.equal(reads, 0);
  await assert.rejects(createIntegrationRuntimeCredentials(store, { ...unavailable, available: async () => { throw new Error("synthetic-private-RPC-error"); } }).zhifaWriting(), error => error instanceof Error && error.message.includes("安全凭据读取失败") && !error.message.includes("synthetic-private"));
});

test("unknown fields, secret fields and unsupported actions cannot be saved through preferences", async () => {
  const store = new SettingsStore({ appDataDir: await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-integration-invalid-")) });
  const service = new IntegrationSettingsService(store);
  const credentialUrl = new URL("https://example.test");
  credentialUrl.username = "user";
  credentialUrl.password = "password";
  for (const patch of [{ unknown: true }, { ai: { apiKey: "sample-private" } }, { cache: { retentionDays: 0 } }, { cache: { retentionDays: 1.5 } }, { ai: { baseUrl: credentialUrl.toString() } }]) await assert.rejects(service.update("rongjing", patch));
  for (const patch of [{ feishu: { appToken: "sample-private" } }, { feishu: { tables: { xiaohongshu: { appToken: "sample-private" } } } }, { capabilities: { backup: true } }, { schedule: { periods: [{ startTime: "99:00", endTime: "12:00", intervalMinutes: 2 }] } }]) await assert.rejects(service.update("zhifa", patch));
  await assert.rejects(store.save({ ...await store.load(), integrations: { rongjing: { ai: { apiKey: "sample-private" } } } as never }));
  assert.equal((await service.read("rongjing")).capabilities.secretStorage, false);
  await assert.rejects(service.setSecret("rongjing", { name: "aiApiKey", value: "sample-private" }));
});

test("secret interface writes only allowlisted slots and returns configured flags without plaintext", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-integration-secret-"));
  const secrets = new Map<IntegrationSecretName, string>();
  let remembered: boolean | undefined;
  const service = new IntegrationSettingsService(new SettingsStore({ appDataDir: root }), { available: async () => true, has: async name => secrets.has(name), write: async (name, value, remember) => { remembered = remember; if (value === null) secrets.delete(name); else secrets.set(name, value); } });
  await service.update("rongjing", { cache: { autoCleanup: true } });
  const saved = await service.setSecret("rongjing", { name: "aiApiKey", value: "sample-private-value", remember: false });
  assert.equal(remembered, false);
  assert.equal((saved as { ai: { apiKeyConfigured: boolean } }).ai.apiKeyConfigured, true);
  const zhifa = await service.setSecret("zhifa", { name: "feishuAppToken", value: "sample-private-value" });
  assert.equal((zhifa as { feishu: { appTokenConfigured: boolean } }).feishu.appTokenConfigured, true);
  assert.doesNotMatch(JSON.stringify(saved) + JSON.stringify(zhifa) + await fs.readFile(path.join(root, "state/settings.json"), "utf8"), /sample-private-value/);
  await service.update("rongjing", { ai: { model: "changed" } }); assert.equal(secrets.get("aiApiKey"), "sample-private-value");
  await service.setSecret("rongjing", { name: "aiApiKey", value: null }); assert.equal((await service.read("rongjing")).ai.apiKeyConfigured, false);
  await assert.rejects(service.setSecret("rongjing", { name: "feishuAppSecret", value: "sample" }));
  await assert.rejects(service.setSecret("zhifa", { name: "../../outside", value: "sample" }));
  await assert.rejects(service.setSecret("zhifa", { name: "feishuAppToken", value: "sample", filename: "elsewhere" }));
  await assert.rejects(service.setSecret("zhifa", { name: "feishuAppToken", value: "sample", remember: "yes" }));
});
