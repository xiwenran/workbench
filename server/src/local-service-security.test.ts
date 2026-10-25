import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { get } from "node:http";
import test from "node:test";
import { startLocalService } from "./local-service.js";

test("所有旧 API 先验证会话与来源，浏览器启动码一次性且不在参数中暴露会话令牌", async context => {
  const root = await fs.mkdtemp(path.resolve(".tmp/service-security-"));
  const webRoot = path.join(root, "web"); await fs.mkdir(webRoot); await fs.writeFile(path.join(webRoot, "index.html"), "<h1>隔离工作台</h1>");
  const service = await startLocalService({ applicationRoot: root, webRoot, appDataDir: path.join(root, "app"), projectsRoot: path.join(root, "projects"), port: 0 });
  try {
    for (const endpoint of ["/api/bootstrap", "/api/projects", "/api/settings", "/api/projects/unknown/trash"]) {
      const post = endpoint !== "/api/bootstrap";
      const response = await fetch(service.origin + endpoint, { method: post ? "POST" : "GET", headers: { "Content-Type": "text/plain", Origin: "https://external.example", "Sec-Fetch-Site": "cross-site" }, ...(post ? { body: "{}" } : {}) });
      assert.equal(response.status, 401, endpoint);
    }
    const headers = { "X-Tuyan-Session": service.sessionToken!, Origin: service.origin };
    const statusWithHost = (endpoint: string, headers: Record<string, string>) => new Promise<number>((resolve, reject) => {
      get(service.origin + endpoint, { headers }, response => { response.resume(); response.once("end", () => resolve(response.statusCode!)); }).once("error", reject);
    });
    assert.equal((await fetch(service.origin + "/api/bootstrap", { headers })).status, 200);
    assert.equal((await fetch(service.origin + "/api/bootstrap", { headers: { ...headers, Origin: "https://external.example" } })).status, 403);
    assert.equal(await statusWithHost("/api/bootstrap", { ...headers, Host: "external.example" }), 403);
    assert.equal(await statusWithHost("/", { Host: "external.example" }), 403);
    assert.equal((await fetch(service.origin + "/", { headers: { Origin: "https://external.example" } })).status, 403);
    const page = await fetch(service.origin + "/");
    assert.equal(page.status, 200);
    assert.equal(page.headers.get("set-cookie"), null);
    assert.equal((await fetch(service.origin + "/api/bootstrap")).status, 401);
    const entry = service.browserEntryUrl(); assert.equal(entry.includes(service.sessionToken!), false);
    const code = new URLSearchParams(new URL(entry).hash.slice(1)).get("workbench-launch");
    const exchange = () => fetch(service.origin + "/browser-session", { method: "POST", headers: { "Content-Type": "application/json", Origin: service.origin }, body: JSON.stringify({ code }) });
    const session = await exchange(); assert.equal(session.status, 200); assert.equal((await session.json()).sessionToken, service.sessionToken);
    assert.equal((await exchange()).status, 401);
    const expired = new URLSearchParams(new URL(service.browserEntryUrl()).hash.slice(1)).get("workbench-launch");
    const now = Date.now(); const clock = context.mock.method(Date, "now", () => now + 31000);
    try { assert.equal((await fetch(service.origin + "/browser-session", { method: "POST", headers: { "Content-Type": "application/json", Origin: service.origin }, body: JSON.stringify({ code: expired }) })).status, 401); }
    finally { clock.mock.restore(); }
    assert.equal((await (await fetch(service.origin + "/api/bootstrap", { headers })).json()).projects.length, 0);
  } finally { await service.stop(); }
});

test("雷达请求大小限制只作用于雷达，中文长草稿可持久化并重读", async () => {
  const root = await fs.mkdtemp(path.resolve(".tmp/service-draft-"));
  const webRoot = path.join(root, "web"); await fs.mkdir(webRoot); await fs.writeFile(path.join(webRoot, "index.html"), "隔离页面");
  const service = await startLocalService({ applicationRoot: root, webRoot, appDataDir: path.join(root, "app"), projectsRoot: path.join(root, "projects"), port: 0 });
  try {
    const headers = { "X-Tuyan-Session": service.sessionToken!, "Content-Type": "application/json" };
    const draft = "长草稿".repeat(30000);
    const response = await fetch(service.origin + "/api/conversations/client-state", { method: "PUT", headers, body: JSON.stringify({ key: "new:/fixture", value: { draft } }) });
    assert.equal(response.status, 200);
    const stored = await (await fetch(service.origin + "/api/conversations/client-state", { headers })).json();
    assert.equal(stored["new:/fixture"].draft, draft);
    const tooLarge = await fetch(service.origin + "/api/research/accounts", { method: "POST", headers, body: JSON.stringify({ text: draft }) });
    assert.equal(tooLarge.status, 413);
  } finally { await service.stop(); }
});


test("动态端口真实会话 Cookie 可访问会话设置，错误 Cookie 与跨源仍拒绝", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "workbench-session-port-"));
  const webRoot = path.join(root, "web"); await fs.mkdir(webRoot); await fs.writeFile(path.join(webRoot, "index.html"), "<h1>会话端口回归</h1>");
  const service = await startLocalService({ applicationRoot: root, webRoot, appDataDir: path.join(root, "app"), projectsRoot: path.join(root, "projects"), port: 0 });
  try {
    const headers = { Cookie: `tuyan_session_${service.port}=${service.sessionToken}`, Origin: service.origin };
    for (const endpoint of ["/api/bootstrap", "/api/conversations/preferences", "/api/conversations/client-state"]) {
      assert.equal((await fetch(service.origin + endpoint, { headers })).status, 200, endpoint);
    }
    assert.equal((await fetch(service.origin + "/api/conversations/preferences", { headers: { ...headers, Cookie: `tuyan_session_0=${service.sessionToken}` } })).status, 401);
    assert.equal((await fetch(service.origin + "/api/conversations/preferences", { headers: { ...headers, Origin: "https://external.example" } })).status, 403);
  } finally { await service.stop(); await fs.rm(root, { recursive: true, force: true }); }
});
