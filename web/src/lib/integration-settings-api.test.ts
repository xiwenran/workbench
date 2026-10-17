import assert from "node:assert/strict";
import test from "node:test";
import { workbenchApi } from "./workbench-api.js";

test("integration APIs use central same-origin routes and keep secret writes separate", async () => {
  const original = globalThis.fetch;
  const calls: { url: string; method: string; body?: string }[] = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), method: init?.method ?? "GET", body: init?.body as string | undefined });
    return new Response("{}", { status: 200 });
  };
  try {
    await workbenchApi.getRongjingSettings();
    await workbenchApi.updateRongjingSettings({ cache: { retentionDays: 30 } });
    await workbenchApi.getZhifaSettings();
    await workbenchApi.updateZhifaSettings({ aiWriting: { enabled: false } });
    await workbenchApi.setIntegrationSecret("zhifa", "feishuAppSecret", "synthetic-only");
    assert.deepEqual(calls.map(({ url, method }) => [url, method]), [
      ["/api/settings/integrations/rongjing", "GET"], ["/api/settings/integrations/rongjing", "PATCH"],
      ["/api/settings/integrations/zhifa", "GET"], ["/api/settings/integrations/zhifa", "PATCH"],
      ["/api/settings/integrations/zhifa/secret", "POST"]
    ]);
    assert.deepEqual(JSON.parse(calls[4]!.body!), { name: "feishuAppSecret", value: "synthetic-only" });
    assert.ok(calls.slice(0, 4).every(call => !call.body?.includes("synthetic-only")));
  } finally { globalThis.fetch = original; }
});

test("full integration clients send project-owned identifiers and stream uploaded files without JSON encoding", async () => {
  const original = globalThis.fetch;
  const calls: { url: string; init?: RequestInit }[] = [];
  globalThis.fetch = async (url, init) => { calls.push({ url: String(url), init }); return new Response("{}", { status: 200 }); };
  const file = new File([new Uint8Array([1, 2, 3])], "示例素材.mp4");
  try {
    await workbenchApi.uploadRongjingAsset("project/id", file, "video");
    assert.equal(calls[0]?.init?.body, file); assert.equal((calls[0]?.init?.headers as Record<string, string>)["Content-Type"], "application/octet-stream");
    assert.match(calls[0]!.url, /projects\/project%2Fid\/rongjing\/assets\?name=/);
    await workbenchApi.createZhifaUploadSession("sample-project", "示例目录");
    await workbenchApi.uploadZhifaSourceFile("sample-project", "sample-upload", "主题/笔记/示例素材.mp4", file);
    assert.equal(calls[2]?.init?.body, file); const query = new URL(calls[2]!.url, "http://localhost").searchParams;
    assert.equal(query.get("relativePath"), "主题/笔记/示例素材.mp4"); assert.equal(query.get("uploadId"), "sample-upload");
    await workbenchApi.completeZhifaUploadSession("sample-project", "sample-upload"); assert.equal(calls[3]?.url, "/api/zhifa/sources/upload/complete");
    await workbenchApi.testZhifaConnection("sample-project", "feishu");
    assert.deepEqual(JSON.parse(calls[4]!.init!.body as string), { projectId: "sample-project", target: "feishu" });
    assert.ok(calls.every(call => !call.url.includes("apiKey") && !call.url.includes("/Users/")));
  } finally { globalThis.fetch = original; }
});
