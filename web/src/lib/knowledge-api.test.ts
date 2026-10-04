import assert from "node:assert/strict";
import test from "node:test";
import { knowledgeApi, KnowledgeApiError } from "./knowledge-api.js";

test("知识库 API 保留显式范围、只读标记、查询编码与错误码", async () => {
  const original = globalThis.fetch;
  const calls: Array<[string, RequestInit | undefined]> = [];
  globalThis.fetch = async (input, init) => { calls.push([String(input), init]); return new Response("{}", { status: 200 }); };
  try {
    const connection = { root: "/fixture/vault", allowedDirectories: ["项目/图言"], enabled: false, readonly: true as const };
    await knowledgeApi.status(); await knowledgeApi.register(connection); await knowledgeApi.remove();
    await knowledgeApi.list("项目/图言"); await knowledgeApi.search("内容 & 标题"); await knowledgeApi.read("项目/图言/说明.md");
    assert.deepEqual(calls.map(([url, init]) => [url, init?.method, init?.body]), [
      ["/api/knowledge/status", "GET", undefined], ["/api/knowledge/register", "PUT", JSON.stringify(connection)], ["/api/knowledge/remove", "DELETE", undefined],
      [`/api/knowledge/list?directory=${encodeURIComponent("项目/图言")}`, "GET", undefined],
      [`/api/knowledge/search?q=${encodeURIComponent("内容 & 标题")}`, "GET", undefined],
      [`/api/knowledge/read?path=${encodeURIComponent("项目/图言/说明.md")}`, "GET", undefined]
    ]);
    assert.ok(calls.every(([, init]) => init?.cache === "no-store" && init.credentials === "same-origin"));
    globalThis.fetch = async () => new Response(JSON.stringify({ error: "目录不在允许范围内", code: "OUTSIDE_SCOPE" }), { status: 403 });
    await assert.rejects(knowledgeApi.list("其他"), (cause: unknown) => cause instanceof KnowledgeApiError && cause.code === "OUTSIDE_SCOPE" && /允许范围/.test(cause.message));
    globalThis.fetch = async () => new Response("upstream failed", { status: 500 });
    await assert.rejects(knowledgeApi.status(), /知识库读取失败/);
  } finally { globalThis.fetch = original; }
});
