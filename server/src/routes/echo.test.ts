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
  assert.equal((await legacy.request("http://localhost/api/echo/hooks/import", { method: "POST", headers, body: "{}" })).status, 503);
});

test("Echo API沿session和origin gate，只显式读取固定来源，错误不静默成功", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-echo-router-"));
  const manager = new EchoRulePackageManager(path.join(root, "appData"), path.join(root, "home"));
  const app = new Hono(); app.route("/api", createEchoRouter(manager, { port: 1234, sessionToken: "session" }));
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
  assert.equal(bound.binding.adapterVersion, 2); assert.match(bound.developerInstructions, /\n桌面\n/);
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
  const headers = { "x-tuyan-session": "session", "content-type": "application/json" };
  const url = "http://localhost/api/echo/runtime-status";
  assert.equal((await app.request(url, { method: "POST", body: JSON.stringify({ cwd }) })).status, 401);
  assert.equal((await app.request(url, { method: "POST", headers: { ...headers, origin: "https://other.example" }, body: JSON.stringify({ cwd }) })).status, 403);
  assert.equal(calls, 0);
  assert.equal((await app.request(url, { method: "POST", headers, body: JSON.stringify({ cwd, command: "forbidden" }) })).status, 400);
  const response = await app.request(url, { method: "POST", headers, body: JSON.stringify({ cwd }) });
  assert.equal(response.status, 200); assert.deepEqual(await response.json(), { cwd, hooks: [], errors: [], warnings: ["尚未配置"] }); assert.equal(calls, 1);
  const old = new Hono(); old.route("/api", createEchoRouter(manager, { port: 1234, sessionToken: "session" }));
  const unsupported = await old.request(url, { method: "POST", headers, body: JSON.stringify({ cwd }) });
  assert.equal(unsupported.status, 503); assert.equal((await unsupported.json()).code, "MANAGED_CODEX_REQUIRED");
});
