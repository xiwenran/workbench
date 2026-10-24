import test from "node:test";
import assert from "node:assert/strict";
import { knowledgeMaintenanceApi, KnowledgeMaintenanceApiError } from "./knowledge-maintenance-api.js";

test("知识维护API只发送业务对象与固定确认，partial和授权缺项原样呈现", async () => {
  const original = globalThis.fetch, calls: { url: string; options: RequestInit }[] = [];
  let failed = false;
  globalThis.fetch = async (url, options) => { calls.push({ url: String(url), options: options! }); return failed ? new Response(JSON.stringify({ error: "部分完成", code: "MOVE_UNVERIFIED", result: { status: "partial", changed: ["分享/已发布/样本.md"], unverified: ["关于我/个人简介.md"], unchanged: [], backupPaths: ["/fixture/backup.md"] }, missingPaths: ["关于我"] }), { status: 500 }) : new Response(JSON.stringify({ inspectId: "host" }), { status: 200 }); };
  try {
    await knowledgeMaintenanceApi.publicationInspect(); await knowledgeMaintenanceApi.profileInspect();
    const input = { inspectId: "host", operation: "table_update" as const, tableId: "table", rowId: "row", cellValues: ["A", "B"] }; await knowledgeMaintenanceApi.profilePreview(input);
    assert.equal(calls[0]!.url, "/api/knowledge/maintenance/publication/inspect"); assert.equal(calls[0]!.options.body, "{}"); assert.deepEqual(JSON.parse(calls[2]!.options.body as string), input); assert.equal(calls[2]!.options.credentials, "same-origin"); assert.equal(calls[2]!.options.cache, "no-store"); assert.equal(calls[2]!.options.signal, undefined);
    failed = true; await assert.rejects(knowledgeMaintenanceApi.publicationConfirm({ previewId: "preview", expectedPreviewHash: "hash", confirmed: true }), error => { assert.ok(error instanceof KnowledgeMaintenanceApiError); assert.equal(error.result!.status, "partial"); assert.deepEqual(error.missingPaths, ["关于我"]); return true; }); assert.equal(calls.length, 4);
  } finally { globalThis.fetch = original; }
});

test("profile API透传明确选中的知识页相对路径", async () => {
  const original = globalThis.fetch; let body: unknown;
  globalThis.fetch = async (_url, options) => { body = JSON.parse(options!.body as string); return new Response("{}"); };
  try { await knowledgeMaintenanceApi.profileInspect("Projects/Index.md"); assert.deepEqual(body, { path: "Projects/Index.md" }); } finally { globalThis.fetch = original; }
});
