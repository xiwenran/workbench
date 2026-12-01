import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { SettingsStore } from "./settings-store.js";
import { createIntegrationRuntimeCredentials, createProductSettingsAdapter, IntegrationSettingsService, type IntegrationRuntimeSecrets, type IntegrationKeyVault } from "./integration-settings.js";
import type { IntegrationSecretName } from "./integration-settings-types.js";
import { allowedSettingsView, settingsAssistanceHash } from './settings-assistance-schema.js';
import { WorkbenchService } from './workbench-service.js';

test('AI 确认设置在原队列执行 CAS，保留其他字段且不读密钥', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'assisted-settings-'));
  const store = new SettingsStore({ appDataDir: root });
  const vault = { available: async () => { throw new Error('禁止触碰凭据'); }, has: async () => false, write: async () => {} };
  const service = new IntegrationSettingsService(store, vault);
  const initial = await import('./integration-settings.js').then(m => m.validateIntegrationSettings({}));
  const base = settingsAssistanceHash(allowedSettingsView('rongjing', initial.rongjing));
  const result = await service.applyAssisted('rongjing', { ai: { model: 'assisted' } }, base);
  assert.equal((result.ai as { model: string }).model, 'assisted');
  assert.equal((await store.load()).integrations?.rongjing.cache.retentionDays, 30);
  await assert.rejects(service.applyAssisted('rongjing', { cache: { retentionDays: 5 } }, base), /已变化/);
  await assert.rejects(service.applyAssisted('zhifa', { schedule: { isMasterPublisher: true } }, base));
});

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
  const bundles: IntegrationRuntimeSecrets = { product: { mcpToken: null, baiduAccessToken: null, feishuAppSecret: null }, rongjingImage: { apiKey: "synthetic-image-secret" }, zhifaFeishu: { appSecret: "synthetic-feishu-secret", appToken: "synthetic-table-secret", xiaohongshuAppToken: null, douyinAppToken: "synthetic-douyin-secret" }, zhifaWriting: { apiKey: "synthetic-writing-secret" }, zhifaYixiaoer: { apiKey: "synthetic-publisher-secret" } };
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
  const bundles: IntegrationRuntimeSecrets = { product: { mcpToken: null, baiduAccessToken: null, feishuAppSecret: null }, rongjingImage: { apiKey: "synthetic-private-key" }, zhifaFeishu: { appSecret: null, appToken: null, xiaohongshuAppToken: null, douyinAppToken: null }, zhifaWriting: { apiKey: null }, zhifaYixiaoer: { apiKey: null } };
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

test('官方本地上传授权只在宿主内使用，目录写入不开放到通用MCP工具', async () => {
  const f = productFixture(); f.secrets.set('productMcpToken', 'synthetic-private-mcp');
  const adapter = createProductSettingsAdapter(f.store, f.vault);
  assert.equal(await adapter.readOfficialUploadToken(), 'synthetic-private-mcp');
  assert.doesNotMatch(JSON.stringify(await adapter.read()), /synthetic-private/);
  await assert.rejects(adapter.directoryUploadCall('file_del', {}));
  await assert.rejects(adapter.mcpCall('make_dir', {}));
});
function productFixture() {
  let saved: Record<string, unknown> = {};
  let queue: Promise<unknown> = Promise.resolve();
  const store = { load: async () => structuredClone(saved), update: (change: (value: Record<string, unknown>) => Promise<Record<string, unknown>> | Record<string, unknown>) => {
    const job = queue.then(async () => { saved = structuredClone(await change(structuredClone(saved))); return structuredClone(saved); });
    queue = job.catch(() => undefined); return job;
  } } as unknown as SettingsStore;
  const secrets = new Map<IntegrationSecretName, string>();
  const vault: IntegrationKeyVault = {
    available: async () => true, has: async name => secrets.has(name), write: async (name, value) => { if (value === null) secrets.delete(name); else secrets.set(name, value); },
    readRuntime: async <P extends keyof IntegrationRuntimeSecrets>(purpose: P): Promise<IntegrationRuntimeSecrets[P]> => {
      assert.equal(purpose, "product");
      return { mcpToken: secrets.get("productMcpToken") ?? null, baiduAccessToken: secrets.get("productBaiduAccessToken") ?? null, feishuAppSecret: secrets.get("productFeishuAppSecret") ?? null } as IntegrationRuntimeSecrets[P];
    }
  };
  return { store, vault, secrets, saved: () => saved };
}

test('商品事务与另实例 AI 确认并发，保留双方字段并拒绝同目标旧摘要', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'settings-product-cas-'));
  const first = new SettingsStore({ appDataDir: root }), second = new SettingsStore({ appDataDir: path.join(root, '.') });
  const ai = new IntegrationSettingsService(second);
  const current = await import('./integration-settings.js').then(m => m.validateIntegrationSettings({}));
  const base = settingsAssistanceHash(allowedSettingsView('rongjing', current.rongjing));
  let entered!: () => void, release!: () => void;
  const inside = new Promise<void>(resolve => { entered = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
  const product = createProductSettingsAdapter(first, { available: async () => { entered(); await gate; return false; }, has: async () => false, write: async () => {}, readRuntime: async () => { throw new Error('不得读取密钥'); } });
  const productSave = product.update({ upload: { clientId: 'concurrent-product' } });
  await inside;
  const aiSave = ai.applyAssisted('rongjing', { ai: { model: 'concurrent-ai' } }, base);
  release(); await Promise.all([productSave, aiSave]);
  const saved = await first.load();
  assert.equal(saved.integrations?.products?.upload.clientId, 'concurrent-product');
  assert.equal(saved.integrations?.rongjing.ai.model, 'concurrent-ai');
  await assert.rejects(new IntegrationSettingsService(first).applyAssisted('rongjing', { ai: { model: 'stale' } }, base), /已变化/);
});

test('普通设置与 AI 设置共用文件事务，旧全局表单不覆盖集成配置', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'settings-global-cas-'));
  const store = new SettingsStore({ appDataDir: root });
  const workbench = new WorkbenchService({ appDataDir: root, projectsRoot: path.join(root, 'projects') });
  const staleForm = { ...await store.load(), projectRoot: path.join(root, 'projects'), workspaceName: '并发工作区' };
  const current = await import('./integration-settings.js').then(m => m.validateIntegrationSettings({}));
  const base = settingsAssistanceHash(allowedSettingsView('rongjing', current.rongjing));
  let entered!: () => void, release!: () => void;
  const inside = new Promise<void>(resolve => { entered = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
  const held = store.update(async value => { entered(); await gate; return value; });
  await inside;
  const ai = new IntegrationSettingsService(new SettingsStore({ appDataDir: root }));
  const aiSave = ai.applyAssisted('rongjing', { cache: { retentionDays: 79 } }, base);
  const generalSave = workbench.saveSettings(staleForm);
  release(); await Promise.all([held, aiSave, generalSave]);
  const saved = await store.load();
  assert.equal(saved.workspaceName, '并发工作区');
  assert.equal(saved.integrations?.rongjing.cache.retentionDays, 79);
});
function sseFixture(mode: "good" | "foreign" | "wrong-id" | "tool-error" = "good") {
  const calls: Array<{ url: URL; init?: RequestInit }> = [];
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const emit = (event: string, data: unknown) => stream.enqueue(new TextEncoder().encode(`event: ${event}\r\ndata: ${typeof data === "string" ? data : JSON.stringify(data)}\r\n\r\n`));
  const mockFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input)); calls.push({ url, init });
    assert.equal(init?.redirect, "error");
    // Baidu authenticates the SSE session. Use its message URL without appending credentials.
    assert.equal(url.searchParams.get("access_token"), init?.method === "GET" ? "private-mcp-token" : null);
    if (init?.method === "GET") {
      return new Response(new ReadableStream<Uint8Array>({ start(controller) { stream = controller; emit("endpoint", mode === "foreign" ? "https://foreign.test/messages?session_id=one" : "/messages?session_id=one"); } }), { headers: { "content-type": "text/event-stream" } });
    }
    const value = JSON.parse(String(init?.body));
    if (value.id !== undefined) {
      let result: unknown;
      if (value.method === "initialize") result = { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "fixture", version: "1" } };
      else if (value.method === "tools/list") result = { tools: ["user_info", "file_sharelink_set"].map(name => ({ name, inputSchema: { type: "object", properties: {}, additionalProperties: false } })) };
      else { assert.equal(value.method, "tools/call"); result = mode === "tool-error" ? { isError: true, content: [{ type: "text", text: "private-mcp-token" }] } : { content: [{ type: "text", text: JSON.stringify({ errno: 0, data: { uk: 123, netdisk_name: "fixture" } }) }] }; }
      emit("message", { jsonrpc: "2.0", id: mode === "wrong-id" ? value.id + 100 : value.id, result });
    }
    return new Response(null, { status: 202 });
  };
  return { fetch: mockFetch, calls };
}

test("商品公开设置与独立凭据分离，拒绝未知字段、凭据URL和非本机浏览器", async () => {
  const fixture = productFixture(), adapter = createProductSettingsAdapter(fixture.store, fixture.vault);
  assert.equal((await adapter.read()).mcp.url, "https://mcp-pan.baidu.com/sse");
  for (const [name, value] of [["mcpToken", "private-mcp-token"], ["baiduAccessToken", "private-upload-token"], ["feishuAppSecret", "private-feishu-secret"]]) await adapter.setSecret({ name, value });
  assert.equal(fixture.secrets.has("feishuAppSecret"), false);
  assert.equal((await adapter.read()).mcp.tokenConfigured, true);
  assert.equal(await adapter.readAccessToken(), "private-upload-token");
  await adapter.update({ qianfan: { bitBrowserUrl: "http://127.0.0.1:54345", windowId: "one", shopName: "店铺" }, upload: { clientId: "client" } });
  assert.doesNotMatch(JSON.stringify(fixture.saved()) + JSON.stringify(await adapter.read()), /private-mcp|private-upload|private-feishu/);
  for (const value of [{ mcp: { url: "https://example.test/sse" } }, { mcp: { url: "https://mcp-pan.baidu.com.evil.test/sse" } }, { mcp: { url: "https://mcp-pan.baidu.com/other" } }, { mcp: { url: "https://mcp-pan.baidu.com:444/sse" } }, { mcp: { token: "forbidden" } }, { mcp: { url: "https://example.test/sse?access_token=private" } }, { mcp: { url: "https://user:password@example.test/sse" } }, { qianfan: { bitBrowserUrl: "http://example.test" } }, { qianfan: { shopName: "private-mcp-token" } }, { upload: { clientId: "x".repeat(3000) } }, { capabilities: { secretStorage: true } }]) await assert.rejects(adapter.update(value));
  await assert.rejects(adapter.setSecret({ name: "feishuAppToken", value: "private" }));
  await assert.rejects(adapter.setSecret({ name: "mcpToken", value: "https://example.test/?access_token=private" }));
  await adapter.setSecret("mcpToken", null); assert.equal((await adapter.read()).mcp.tokenConfigured, false);
  assert.equal((await createProductSettingsAdapter(fixture.store).check("upload")).status, "unconfigured");
  await assert.rejects(createProductSettingsAdapter(fixture.store).setSecret("mcpToken", "private"), /本机安全存储/);
});

test("商品MCP完成SSE握手、实时schema核验与账号查询，未发送分享或上传", async () => {
  const fixture = productFixture(), wire = sseFixture(); fixture.secrets.set("productMcpToken", "private-mcp-token");
  const adapter = createProductSettingsAdapter(fixture.store, fixture.vault, wire);
  assert.equal((await adapter.check("mcp")).status, "connected");
  assert.deepEqual(wire.calls.filter(call => call.init?.method === "POST").map(call => JSON.parse(String(call.init?.body)).method), ["initialize", "notifications/initialized", "tools/list", "tools/call"]);
  assert.equal(JSON.parse(String(wire.calls.at(-1)!.init?.body)).params.name, "user_info");
  const count = wire.calls.length; await assert.rejects(adapter.mcpCall("delete_file", {})); assert.equal(wire.calls.length, count);
  await assert.rejects(adapter.mcpCall("user_info", { arbitrary: true }));
});

test("商品SSE拒绝跨域事件端点、错误请求ID和工具错误，分享未知结果不重试", async () => {
  for (const mode of ["foreign", "wrong-id", "tool-error"] as const) {
    const fixture = productFixture(), wire = sseFixture(mode); fixture.secrets.set("productMcpToken", "private-mcp-token");
    const adapter = createProductSettingsAdapter(fixture.store, fixture.vault, wire);
    await assert.rejects(adapter.mcpCall("user_info", {}), error => error instanceof Error && !/private|foreign|access_token/.test(error.message));
    if (mode === "foreign") assert.equal(wire.calls.length, 1);
  }
  const fixture = productFixture(), wire = sseFixture("tool-error"); fixture.secrets.set("productMcpToken", "private-mcp-token");
  await assert.rejects(createProductSettingsAdapter(fixture.store, fixture.vault, wire).mcpCall("file_sharelink_set", {}), error => error instanceof Error && (error as Error & { metadata?: { status: string; retryable: boolean } }).metadata?.status === "unknown");
  assert.equal(wire.calls.filter(call => call.init?.body && JSON.parse(String(call.init.body)).method === "tools/call").length, 1);
});

test("上传独立查询自身token，浏览器连接通过不能冒充店铺已登录", async () => {
  const fixture = productFixture(); fixture.secrets.set("productMcpToken", "private-mcp-token");
  const calls: URL[] = [];
  const mockFetch: typeof fetch = async (input, init) => { const url = new URL(String(input)); calls.push(url); assert.equal(init?.redirect, "error");
    if (url.hostname !== "pan.baidu.com") { assert.equal(init?.method, "POST"); assert.equal(new Headers(init?.headers).get("Content-Type"), "application/json"); assert.deepEqual(JSON.parse(String(init?.body)), {}); }
    return Response.json(url.hostname === "pan.baidu.com" ? { errno: 0, uk: 456 } : { success: true }); };
  const adapter = createProductSettingsAdapter(fixture.store, fixture.vault, { fetch: mockFetch });
  assert.equal((await adapter.check("upload")).status, "unconfigured"); assert.equal(calls.length, 0);
  fixture.secrets.set("productBaiduAccessToken", "private-upload-token");
  assert.equal((await adapter.check("upload")).status, "connected"); assert.equal(calls[0]!.searchParams.get("access_token"), "private-upload-token");
  await adapter.update({ qianfan: { bitBrowserUrl: "http://localhost:54345", shopName: "预期店铺", windowId: "one" } });
  const result = await adapter.check("qianfan"); assert.equal(result.status, "connected"); assert.match(result.message, /尚未核对窗口、店铺身份或登录状态/);
  assert.equal(calls[1]!.origin, "http://localhost:54345");
  const broken = createProductSettingsAdapter(fixture.store, fixture.vault, { fetch: async () => { throw new Error("private-upload-token?access_token=private"); } });
  assert.doesNotMatch(JSON.stringify(await broken.check("upload")), /private|access_token/);
});
