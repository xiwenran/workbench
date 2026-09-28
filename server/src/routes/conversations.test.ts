import assert from "node:assert/strict";
import test from "node:test";
import { createConversationsRouter } from "./conversations.js";
import type { ConversationService } from "../../../packages/core/src/conversation-service.js";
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
