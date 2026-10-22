import { withLocalHttp } from "../test-http.js";
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { LarkConnectionService } from "../../../packages/core/src/lark-connection-service.js";
import { createLarkRouter } from "./lark.js";

test("飞书每条 API 都要求本机会话并拒跨来源；保存引用不访问云端", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "lark-router-")); let calls = 0;
  const service = new LarkConnectionService(root, { execute: async (input) => { calls++; return { status: 0, stderr: "", stdout: input.args?.[0] === "--version" ? "1.0.0" : '{"identity":"bot","note":"Run auth login"}' }; } });
  const app = new Hono(); app.route("/api", createLarkRouter(service, { port: 1234, sessionToken: "fixture" }));
  withLocalHttp(app, 1234);
  const headers = { cookie: "tuyan_session_1234=fixture", "content-type": "application/json" };
  for (const [route, method] of [["status", "GET"], ["targets", "GET"], ["targets", "PUT"]]) {
    assert.equal((await app.request(`http://localhost/api/lark/${route}`, { method })).status, 401);
    assert.equal((await app.request(`http://localhost/api/lark/${route}`, { method, headers: { ...headers, origin: "https://evil.invalid" } })).status, 403);
  }
  assert.equal(calls, 0);
  const targets = await app.request("http://localhost/api/lark/targets", { headers }); assert.deepEqual(await targets.json(), { targets: [] }); assert.equal(targets.headers.get("cache-control"), "no-store");
  const saved = await app.request("http://localhost/api/lark/targets", { method: "PUT", headers, body: JSON.stringify({ name: "文档", url: "https://a.feishu.cn/docx/fixture" }) }); assert.equal(saved.status, 200); assert.equal(calls, 0);
  const invalid = await app.request("http://localhost/api/lark/targets", { method: "PUT", headers, body: "bad json" }); assert.equal(invalid.status, 400);
  const status = await app.request("http://localhost/api/lark/status", { headers }); assert.equal((await status.json()).userAuthState, "needsAuthorization"); assert.equal(calls, 2);
  await service.dispose();
});
