import { withLocalHttp } from "../test-http.js";
import test from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { createWechatRouter } from "./wechat.js";
import type { WechatService } from "../../../packages/core/src/wechat-service.js";

test("微信入口要求本地会话授权，仅接受所选会话，不开放任意发信接口", async () => {
  let calls = 0;
  const service = { status: () => ({ available: true }), async connect(id: string) { calls++; assert.equal(id, "owned"); return { threadId: id }; } } as unknown as WechatService;
  const app = new Hono(); app.route("/api", createWechatRouter(service, { port: 1234, sessionToken: "session" }));
  withLocalHttp(app, 1234);
  const headers = { "x-tuyan-session": "session", "content-type": "application/json" };
  const request = (body: unknown, extra = {}) => app.request("http://localhost/api/wechat/connect", { method: "POST", headers: { ...headers, ...extra }, body: JSON.stringify(body) });
  assert.equal((await app.request("http://localhost/api/wechat/status")).status, 401);
  assert.equal((await request({ threadId: "owned" }, { origin: "https://other.example" })).status, 403);
  assert.equal((await request({ threadId: "owned", senderId: "other" })).status, 400);
  assert.equal((await request({ threadId: "" })).status, 400);
  assert.equal(calls, 0);
  assert.equal((await request({ threadId: "owned" })).status, 200); assert.equal(calls, 1);
  assert.equal((await app.request("http://localhost/api/wechat/sendText", { method: "POST", headers, body: JSON.stringify({ text: "test" }) })).status, 404);
});
