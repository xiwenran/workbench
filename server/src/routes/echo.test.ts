import { withLocalHttp } from "../test-http.js";
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { EchoRulePackageManager } from "../../../packages/core/src/echo-rule-package.js";
import { createEchoRouter } from "./echo.js";
import { EchoRuntimeStatusService } from "../../../packages/core/src/echo-runtime-status.js";
import { EchoHookPackageError, type EchoHookPackageStatus } from "../../../packages/core/src/echo-hook-package.js";
import { serve } from "@hono/node-server";
import { KnowledgeLibrary } from "../../../packages/core/src/knowledge-library.js";
import { KnowledgeCurrentReader } from "../../../packages/core/src/knowledge-current-reader.js";
import { CURRENT_CAPTURE_SOURCES } from "../../../packages/core/src/knowledge-current-capture.js";
import { checkEchoKnowledgeTargets } from "../../../packages/core/src/echo-knowledge-target-check.js";
import type { EchoMatrixAudit } from "../../../packages/core/src/echo-matrix-audit.js";

test('随包知识运行资源状态沿会话鉴权返回，缺包保持不可用而不伪称就绪', async () => {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'echo-resource-status-')));
  const manager = new EchoRulePackageManager(directory, directory);
  const resources = { available: true, version: 'fixture-1', capabilities: ['knowledge-current'] };
  const app = createEchoRouter(manager, { port: 1234, sessionToken: 'fixture' }, undefined, undefined, undefined, resources);
  withLocalHttp(app, 1234);
  assert.equal((await app.request('http://localhost/echo/resources/status')).status, 401);
  const result = await app.request('http://localhost/echo/resources/status', { headers: { cookie: 'tuyan_session_1234=fixture' } });
  assert.equal(result.status, 200); assert.equal(result.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await result.json(), resources);
  const missing = createEchoRouter(manager, { port: 1234, sessionToken: 'fixture' }); withLocalHttp(missing, 1234);
  const absent = await missing.request('http://localhost/echo/resources/status', { headers: { cookie: 'tuyan_session_1234=fixture' } });
  assert.equal((await absent.json()).available, false);
});

test("本机HTTP目标检查传宿主授权与原CLI，合法交集返回摘要、空交集零页面读取", async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "echo-target-check-20261013-http-")));
  const vault = path.join(root, "vault"), source = path.join(root, "source"), appData = path.join(root, "app");
  await fs.mkdir(path.join(vault, "项目"), { recursive: true }); await fs.mkdir(path.join(vault, "规范"));
  const content = '<!-- sync:start section="current" -->\nHTTP正文不可泄露\n<!-- sync:end -->';
  const page = path.join(vault, "项目/页.md"); await fs.writeFile(page, content);
  for (const relative of Object.keys(CURRENT_CAPTURE_SOURCES)) {
    const destination = path.join(source, relative); await fs.mkdir(path.dirname(destination), { recursive: true }); await fs.copyFile(path.join(os.homedir(), "Echo", relative), destination);
  }
  const library = new KnowledgeLibrary(appData); await library.register({ root: vault, allowedDirectories: ["项目"], enabled: true, readonly: true });
  const reader = new KnowledgeCurrentReader(library, appData, source); let reads = 0;
  const original = reader.read.bind(reader); reader.read = async (...args) => { reads++; return original(...args); };
  const matrix: EchoMatrixAudit = { state: "passed", checkedRules: 1, issues: [], sources: [], coverage: "matrix-validation", routeConfig: { state: "passed", approvedArticles: 1, mappings: 1, zones: 1, targetVerification: "not_checked", issues: [], root: vault, targets: [{ article: "项目/页.md", zone: "current", sourceFile: "config/CLAUDE.md", section: "沟通原则" }] } };
  const manager = new EchoRulePackageManager(appData, root);
  // 固定合成矩阵代替外部规则来源；HTTP路由、授权库与原CLI读取走真实实现。
  manager.checkMatrix = async targets => {
    assert.equal(targets?.library, library); assert.equal(targets?.reader, reader);
    return { ...matrix, targetCheck: await checkEchoKnowledgeTargets(matrix, targets!.library, targets!.reader, async () => matrix) };
  };
  const authorization = { port: 0, sessionToken: "session" };
  const app = new Hono(); app.route("/api", createEchoRouter(manager, authorization, undefined, undefined, { library, reader }));
  const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
  try {
    if (!server.listening) await new Promise<void>(resolve => server.once("listening", resolve));
    const address = server.address(); assert.ok(address && typeof address !== "string");
    authorization.port = address.port;
    const url = `http://127.0.0.1:${address.port}/api/echo/check-matrix`;
    const request = (body: unknown = {}, headers: Record<string, string> = { "x-tuyan-session": "session", "content-type": "application/json" }) => fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
    assert.equal((await request({}, {})).status, 401);
    assert.equal((await request({ root: vault })).status, 400); assert.equal(reads, 0);
    const response = await request(); assert.equal(response.status, 200); assert.equal(response.headers.get("cache-control"), "no-store");
    const result = await response.json(); assert.equal(result.targetCheck.state, "passed"); assert.equal(result.targetCheck.checked, 1); assert.equal(reads, 1);
    assert.equal(JSON.stringify(result).includes("HTTP正文不可泄露"), false);
    await library.register({ root: vault, allowedDirectories: ["规范"], enabled: true, readonly: true });
    const empty = await request(); assert.equal(empty.status, 200); const emptyResult = await empty.json();
    assert.equal(emptyResult.targetCheck.reason, "no_authorized_targets"); assert.equal(emptyResult.targetCheck.checked, 0); assert.equal(reads, 1);
    assert.equal(await fs.readFile(page, "utf8"), content);
  } finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
});

test("正式检查导入与启停只接受固定请求，沿用授权且真实错误不返回成功", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "echo-managed-router-"));
  const rules = new EchoRulePackageManager(path.join(root, "data"), path.join(root, "home"));
  let calls = 0, fail = false;
  let state: EchoHookPackageStatus = { enabled: false, available: false, registeredChecks: 0, engineVersion: "0.160.0", limitation: "仅新会话", checks: [] };
  const hooks = {
    status: async () => { if (fail) throw new EchoHookPackageError("运行包被外部改动"); return state; },
    importFixedBundle: async () => { ++calls; return state = { ...state, available: true, selectedSha256: "a".repeat(64), registeredChecks: 8 }; },
    importWorkflowBundle: async () => { ++calls; return state = { ...state, available: true, selectedSha256: "b".repeat(64), registeredChecks: 11 }; },
    setEnabled: async (enabled: boolean) => { ++calls; return state = { ...state, enabled }; }
  };
  const app = new Hono(); app.route("/api", createEchoRouter(rules, { port: 1234, sessionToken: "session" }, undefined, hooks));
  withLocalHttp(app, 1234);
  const headers = { "x-tuyan-session": "session", "content-type": "application/json" };
  const req = (action: string, method = "GET", body?: unknown, extra = {}) => app.request(`http://localhost/api/echo/hooks/${action}`, { method, headers: { ...headers, ...extra }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  assert.equal((await app.request("http://localhost/api/echo/hooks/status")).status, 401);
  assert.equal((await req("import", "POST", {}, { origin: "https://other.example" })).status, 403);
  for (const body of [{ path: "/arbitrary" }, { cwd: root }, { command: "exec" }, [], null]) assert.equal((await req("import", "POST", body)).status, 400);
  for (const body of [{ enabled: true, path: root }, { enabled: "true" }, {}]) assert.equal((await req("enabled", "PUT", body)).status, 400);
  assert.equal(calls, 0);
  const imported = await req("import", "POST", {}); assert.equal(imported.status, 200); assert.equal(imported.headers.get("cache-control"), "no-store");
  assert.equal((await imported.json()).enabled, false);
  assert.equal((await req("import-workflows", "POST", { path: root })).status, 400);
  const workflow = await req("import-workflows", "POST", {}); assert.equal(workflow.status, 200);
  assert.equal((await workflow.json()).registeredChecks, 11);
  assert.equal((await req("enabled", "PUT", { enabled: true })).status, 200);
  assert.equal((await (await req("status")).json()).enabled, true);
  fail = true;
  const broken = await req("status"); assert.equal(broken.status, 409); assert.match((await broken.json()).error, /外部改动/);
  const legacy = new Hono(); legacy.route("/api", createEchoRouter(rules, { port: 1234, sessionToken: "session" }));
  withLocalHttp(legacy, 1234);
  assert.equal((await legacy.request("http://localhost/api/echo/hooks/import", { method: "POST", headers, body: "{}" })).status, 503);
});

test("Echo API沿session和origin gate，只显式读取固定来源，错误不静默成功", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-echo-router-"));
  const manager = new EchoRulePackageManager(path.join(root, "appData"), path.join(root, "home"));
  const app = new Hono(); app.route("/api", createEchoRouter(manager, { port: 1234, sessionToken: "session" }));
  withLocalHttp(app, 1234);
  const headers = { "x-tuyan-session": "session", "content-type": "application/json" };
  const req = (route: string, method = "GET", body?: unknown, extra = {}) => app.request(`http://localhost/api/echo/${route}`, { method, headers: { ...headers, ...extra }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  assert.equal((await app.request("http://localhost/api/echo/status")).status, 401);
  assert.equal((await app.request("http://localhost/api/echo/check-matrix", { method: "POST", body: "{}" })).status, 401);
  assert.equal((await req("check-matrix", "POST", {}, { origin: "https://other.example" })).status, 403);
  assert.equal((await req("check-matrix", "POST", { root: "/arbitrary" })).status, 400);
  const matrixMissing = await req("check-matrix", "POST", {}); assert.equal(matrixMissing.status, 400);
  assert.match((await matrixMissing.json()).error, /ENOENT|矩阵/);
  assert.equal((await req("read-source", "POST", {}, { origin: "https://other.example" })).status, 403);
  const initial = await req("status"); assert.equal(initial.status, 200); assert.equal((await initial.json()).snapshot, null);
  const missing = await req("read-source", "POST", {}); assert.equal(missing.status, 400); assert.match((await missing.json()).error, /无法读取/);
  assert.equal((await req("enabled", "PUT", { enabled: true })).status, 400);
  assert.equal((await req("read-source", "POST", { path: "/arbitrary" })).status, 400);
  await fs.mkdir(path.dirname(manager.sourcePath), { recursive: true }); await fs.writeFile(manager.sourcePath, "# 一、通用核（双端共用）\n原文\n# 二、Codex 端机制层\n桌面\n");
  const read = await req("read-source", "POST", {}); assert.equal(read.status, 200); const selected = await read.json(); assert.equal(selected.enabled, false);
  assert.equal(selected.scope, "codex-rules");
  assert.equal((await req("enabled", "PUT", { enabled: true })).status, 200);
  const bound = (await manager.instructionsForNew())!;
  assert.equal(bound.binding.adapterVersion, 3); assert.match(bound.developerInstructions, /\n桌面\n/);
  const pack = await req(`package/${selected.snapshot.sha256}`); assert.equal(pack.status, 200); assert.match((await pack.json()).content, /桌面/);
  const check = await req("check-source", "POST", {}); assert.equal(check.status, 200); assert.equal((await check.json()).changed, false);
  assert.equal((await req("package/not-a-sha")).status, 400);
});

test("执行检查路由沿用 session/origin，仅 cwd 输入，空结果与不支持明确返回", async () => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "echo-hooks-router-"));
  const manager = new EchoRulePackageManager(path.join(cwd, "appData"), path.join(cwd, "home"));
  let calls = 0;
  const runtime = new EchoRuntimeStatusService({ async request<T>() { ++calls; return { data: [{ cwd, hooks: [], errors: [], warnings: ["尚未配置"] }] } as T; } });
  const app = new Hono(); app.route("/api", createEchoRouter(manager, { port: 1234, sessionToken: "session" }, runtime));
  withLocalHttp(app, 1234);
  const headers = { "x-tuyan-session": "session", "content-type": "application/json" };
  const url = "http://localhost/api/echo/runtime-status";
  assert.equal((await app.request(url, { method: "POST", body: JSON.stringify({ cwd }) })).status, 401);
  assert.equal((await app.request(url, { method: "POST", headers: { ...headers, origin: "https://other.example" }, body: JSON.stringify({ cwd }) })).status, 403);
  assert.equal(calls, 0);
  assert.equal((await app.request(url, { method: "POST", headers, body: JSON.stringify({ cwd, command: "forbidden" }) })).status, 400);
  const response = await app.request(url, { method: "POST", headers, body: JSON.stringify({ cwd }) });
  assert.equal(response.status, 200); assert.deepEqual(await response.json(), { cwd, hooks: [], errors: [], warnings: ["尚未配置"] }); assert.equal(calls, 1);
  const old = new Hono(); old.route("/api", createEchoRouter(manager, { port: 1234, sessionToken: "session" }));
  withLocalHttp(old, 1234);
  const unsupported = await old.request(url, { method: "POST", headers, body: JSON.stringify({ cwd }) });
  assert.equal(unsupported.status, 503); assert.equal((await unsupported.json()).code, "MANAGED_CODEX_REQUIRED");
});
