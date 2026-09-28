import assert from "node:assert/strict";
import test from "node:test";
import { conversationApi } from "./conversation-api.js";

test("会话 API 使用原生 thread 接口并保留审批结果结构", async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify({ threads: [], nextCursor: null, ok: true }), {
      headers: { "Content-Type": "application/json" }
    });
  }) as typeof fetch;
  try {
    await conversationApi.list("/workspace/project", "next page");
    await conversationApi.send("thread/1", { text: "继续" });
    await conversationApi.approve("thread/1", "approval/2", { decision: "decline" });
    assert.match(calls[0]!.url, /cwd=%2Fworkspace%2Fproject/);
    assert.match(calls[0]!.url, /cursor=next\+page/);
    assert.equal(calls[1]!.url, "/api/conversations/thread%2F1/turns");
    assert.deepEqual(JSON.parse(String(calls[1]!.init?.body)), { text: "继续" });
    assert.equal(calls[2]!.url, "/api/conversations/thread%2F1/approvals/approval%2F2");
    assert.deepEqual(JSON.parse(String(calls[2]!.init?.body)), { decision: "decline" });
  } finally {
    globalThis.fetch = original;
  }
});
