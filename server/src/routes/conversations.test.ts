import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createConversationsRouter } from "./conversations.js";
import { ConversationService } from "../../../packages/core/src/conversation-service.js";
import type { WorkbenchService } from "../../../packages/core/src/workbench-service.js";

test("会话路由拒绝外部网页 Origin，接受同源浏览器和无 Origin 的 CLI", async () => {
  const service = { list: async () => ({ threads: [], nextCursor: null }), start: async () => ({ thread: { id: "one" } }) } as unknown as ConversationService;
  const app = createConversationsRouter(service, {} as WorkbenchService, { port: 3722, sessionToken: "test-secret" });
  const external = await app.request("http://localhost:3722/conversations", { headers: { Origin: "https://other.example", "X-Tuyan-Session": "test-secret" } });
  assert.equal(external.status, 403);
  const opaque = await app.request("http://localhost:3722/conversations", { headers: { Origin: "null", "X-Tuyan-Session": "test-secret" } });
  assert.equal(opaque.status, 403);
  const same = await app.request("http://localhost:3722/conversations", { headers: { Origin: "http://localhost:3722", Cookie: "tuyan_session_3722=test-secret" } });
  assert.equal(same.status, 200);
  const cli = await app.request("http://localhost:3722/conversations", { headers: { "X-Tuyan-Session": "test-secret" } });
  assert.equal(cli.status, 200);
  const post = await app.request("http://localhost:3722/conversations", {
    method: "POST", headers: { Origin: "https://other.example", "X-Tuyan-Session": "test-secret", "Content-Type": "application/json" },
    body: JSON.stringify({ cwd: "/tmp" })
  });
  assert.equal(post.status, 403);
});

test("会话令牌缺失或端口不符时，读取、SSE 与审批均无法进入处理器", async () => {
  const service = { read: () => { throw new Error("should not read"); }, approve: () => { throw new Error("should not approve"); } } as unknown as ConversationService;
  const noToken = createConversationsRouter(service, {} as WorkbenchService, { port: 3722 });
  assert.equal((await noToken.request("http://localhost:3722/conversations/thread-1")).status, 401);
  const app = createConversationsRouter(service, {} as WorkbenchService, { port: 3722, sessionToken: "test-secret" });
  assert.equal((await app.request("http://localhost:3722/conversations/thread-1")).status, 401);
  assert.equal((await app.request("http://localhost:3722/conversations/thread-1/events", { headers: { Cookie: "tuyan_session_9999=test-secret" } })).status, 401);
  assert.equal((await app.request("http://localhost:3722/conversations/thread-1/approvals/1", {
    method: "POST", headers: { "X-Tuyan-Session": "wrong", "Content-Type": "application/json" }, body: JSON.stringify({ decision: "accept" })
  })).status, 401);
});

test("列表路由仅在 scan=1 时请求补齐旧索引", async () => {
  const calls: unknown[][] = [];
  const service = { list: async (...args: unknown[]) => { calls.push(args); return { threads: [], nextCursor: null }; } } as unknown as ConversationService;
  const app = createConversationsRouter(service, {} as WorkbenchService, { port: 3722, sessionToken: "test-secret" });
  const headers = { "X-Tuyan-Session": "test-secret" };
  assert.equal((await app.request("http://localhost:3722/conversations", { headers })).status, 200);
  assert.equal((await app.request("http://localhost:3722/conversations?cwd=%2Ftmp&cursor=opaque&scan=1", { headers })).status, 200);
  assert.deepEqual(calls, [[undefined, undefined, false], ["/tmp", "opaque", true]]);
});

test("会话偏好路由支持读取和保存，并沿用令牌及 Origin 保护", async () => {
  const service = new ConversationService(path.join(os.tmpdir(), randomUUID()));
  const app = createConversationsRouter(service, {} as WorkbenchService, { port: 3722, sessionToken: "test-secret" });
  const url = "http://localhost:3722/conversations/preferences";
  const headers = { "X-Tuyan-Session": "test-secret" };
  assert.equal((await app.request(url)).status, 401);
  const initial = await app.request(url, { headers });
  assert.deepEqual(await initial.json(), { pinnedThreads: [], collapsedCwds: [] });
  const body = { pinnedThreads: [{ id: "one", title: "标题", cwd: "/tmp" }], collapsedCwds: ["/tmp"] };
  const crossOrigin = await app.request(url, { method: "PUT", headers: { ...headers, Origin: "https://other.example", "Content-Type": "application/json" }, body: JSON.stringify(body) });
  assert.equal(crossOrigin.status, 403);
  const saved = await app.request(url, { method: "PUT", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  assert.equal(saved.status, 200);
  assert.deepEqual(await saved.json(), body);
  assert.deepEqual(await (await app.request(url, { headers })).json(), body);
  const invalid = await app.request(url, { method: "PUT", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ ...body, turns: [] }) });
  assert.equal(invalid.status, 400);
});

test("分页与媒体路由沿用同源认证，媒体不接受调用方文件路径", async () => {
  const calls: unknown[][] = [];
  const service = {
    readPage: async (...args: unknown[]) => { calls.push(args); return { thread: { id: "t" }, turns: [], nextCursor: null,
      historyMode: "native", eventCursor: 0, eventEpoch: "epoch" }; },
    readMedia: async (...args: unknown[]) => { calls.push(args); return { bytes: Buffer.from("GIF89a1234567;"), contentType: "image/gif" }; }
  } as unknown as ConversationService;
  const app = createConversationsRouter(service, {} as WorkbenchService, { port: 3722, sessionToken: "test-secret" });
  const base = "http://localhost:3722/conversations/t";
  assert.equal((await app.request(`${base}/page?cursor=older`)).status, 401);
  const headers = { "X-Tuyan-Session": "test-secret" };
  const page = await app.request(`${base}/page?cursor=older`, { headers });
  assert.equal(page.status, 200);
  assert.deepEqual(calls[0], ["t", "older"]);
  const media = await app.request(`${base}/media/item?path=%2Fetc%2Fpasswd`, { headers });
  assert.equal(media.status, 200);
  assert.equal(media.headers.get("x-content-type-options"), "nosniff");
  assert.deepEqual(calls[1], ["t", "item"]);
});
