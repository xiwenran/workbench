import assert from "node:assert/strict";
import test from "node:test";
import { workbenchApi } from "./workbench-api.js";

test("通用设置保存区分 Rust 桌面版和原网页服务的方法", async () => {
  const originalFetch = globalThis.fetch;
  const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  const calls: [string, string, unknown][] = [];
  const settings = { projectRoot: "/fixture", extensions: [] } as unknown as Parameters<typeof workbenchApi.saveSettings>[0];
  globalThis.fetch = async (url, init) => {
    calls.push([String(url), init?.method ?? "GET", JSON.parse(String(init?.body))]);
    return Response.json(settings);
  };
  try {
    Object.defineProperty(globalThis, "window", { configurable: true, value: { __TAURI_INTERNALS__: { invoke() {} } } });
    await workbenchApi.saveSettings(settings);
    Object.defineProperty(globalThis, "window", { configurable: true, value: {} });
    await workbenchApi.saveSettings(settings);
    assert.deepEqual(calls, [["/api/settings", "PUT", settings], ["/api/settings", "POST", settings]]);
  } finally {
    if (windowDescriptor) Object.defineProperty(globalThis, "window", windowDescriptor);
    else Reflect.deleteProperty(globalThis, "window");
    globalThis.fetch = originalFetch;
  }
});

test("热门榜沿用音乐接口，保留分类与不透明分页并传递取消信号", async () => {
  const original = globalThis.fetch; const controller = new AbortController();
  const calls: { url: string; body: unknown; signal: AbortSignal | null | undefined }[] = [];
  globalThis.fetch = async (url, init) => { calls.push({ url: String(url), body: init?.body ? JSON.parse(String(init.body)) : undefined, signal: init?.signal }); return new Response(JSON.stringify(String(url).includes("categories") ? [] : { list: [], nextPage: null }), { status: 200 }); };
  try {
    await workbenchApi.getZhifaMusicCategories("project A", "account A", controller.signal);
    await workbenchApi.getZhifaMusicLibrary("project A", "account A", { categoryId: "returned-id", categoryName: "热门榜", nextPage: "opaque:+/==" }, controller.signal);
    await workbenchApi.validateZhifaMusic("project A", "account A", { id: "music-id", text: "音乐" }, controller.signal);
    assert.equal(calls[0].url, "/api/zhifa/music/categories?projectId=project+A&accountId=account+A");
    assert.deepEqual(calls[1].body, { categoryId: "returned-id", categoryName: "热门榜", nextPage: "opaque:+/==", projectId: "project A", accountId: "account A" });
    assert.ok(!Object.prototype.hasOwnProperty.call(calls[1].body, "keyword")); assert.ok(calls.every(call => call.signal === controller.signal));
  } finally { globalThis.fetch = original; }
});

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

test("融景备份恢复与缓存client使用冻结合同，ZIP原样上传，提交不因预览取消信号而撤销", async () => {
  const original = globalThis.fetch; const controller = new AbortController();
  const calls: { url: string; init?: RequestInit }[] = [];
  globalThis.fetch = async (url, init) => { calls.push({ url: String(url), init }); return new Response("{}", { status: 200 }); };
  const archive = new Blob([new Uint8Array([80, 75, 3, 4])], { type: "application/zip" });
  try {
    await workbenchApi.createRongjingBackup();
    await workbenchApi.uploadRongjingRestoreArchive(archive, controller.signal);
    await workbenchApi.previewRongjingRestore({ archiveId: "archive-fixture", mode: "replace" }, controller.signal);
    await workbenchApi.commitRongjingRestore({ planId: "restore-plan", confirm: true, otherInstancesClosed: true });
    await workbenchApi.getRongjingCacheStats(30, controller.signal);
    await workbenchApi.previewRongjingCacheCleanup({ days: 30 }, controller.signal);
    await workbenchApi.commitRongjingCacheCleanup({ planId: "cache-plan", confirm: true });
    assert.deepEqual(calls.map(call => [call.url, call.init?.method]), [["/api/rongjing/backups", "POST"], ["/api/rongjing/restore-uploads", "POST"], ["/api/rongjing/restores/preview", "POST"], ["/api/rongjing/restores/commit", "POST"], ["/api/rongjing/cache?days=30", "GET"], ["/api/rongjing/cache/preview", "POST"], ["/api/rongjing/cache/commit", "POST"]]);
    assert.equal(calls[1].init?.body, archive); assert.equal((calls[1].init?.headers as Record<string, string>)["Content-Type"], "application/zip");
    assert.deepEqual(JSON.parse(String(calls[2].init?.body)), { archiveId: "archive-fixture", mode: "replace" });
    assert.deepEqual(JSON.parse(String(calls[3].init?.body)), { planId: "restore-plan", confirm: true, otherInstancesClosed: true });
    assert.deepEqual(JSON.parse(String(calls[6].init?.body)), { planId: "cache-plan", confirm: true });
    for (const index of [1, 2, 4, 5]) assert.equal(calls[index].init?.signal, controller.signal);
    for (const index of [0, 3, 6]) assert.equal(calls[index].init?.signal, undefined);
  } finally { globalThis.fetch = original; }
});

test("融景预览client使用项目归属ID与原DTO，未附加后台固定的尺寸或速度字段", async () => {
  const original = globalThis.fetch; const controller = new AbortController();
  const calls: { url: string; init?: RequestInit }[] = [];
  globalThis.fetch = async (url, init) => { calls.push({ url: String(url), init }); return new Response("{}", { status: 200 }); };
  try {
    const image = { kind: "dewatermark" as const, source: { artifactId: "artifact-fixture", imageIndex: 0 }, strength: "medium" as const };
    const video = { kind: "page-video" as const, sources: [{ sourceId: "source-A" }, { sourceId: "source-B" }], templateKeys: ["screen-fixture"], direction: "right_to_left" as const, realismEnabled: true, realismStrength: 0.5, musicMode: "none" as const, musicIds: [], musicVolume: 0.3 };
    await workbenchApi.createRongjingPreview("project/id", image, controller.signal);
    await workbenchApi.createRongjingPreview("project/id", video, controller.signal);
    await workbenchApi.getRongjingPreview("project/id", "preview/id", controller.signal);
    await workbenchApi.cancelRongjingPreview("project/id", "preview/id");
    await workbenchApi.setRongjingPreviewPlaying("project/id", "preview/id", true);
    assert.deepEqual(JSON.parse(String(calls[0].init?.body)), image); assert.deepEqual(JSON.parse(String(calls[1].init?.body)), video);
    assert.equal(calls[0].url, "/api/projects/project%2Fid/rongjing/preview-jobs");
    assert.equal(calls[2].url, "/api/projects/project%2Fid/rongjing/preview-jobs/preview%2Fid");
    assert.equal(calls[3].url, "/api/projects/project%2Fid/rongjing/preview-jobs/preview%2Fid/cancel");
    assert.equal(calls[4].url, "/api/projects/project%2Fid/rongjing/preview-jobs/preview%2Fid/lease");
    assert.deepEqual(JSON.parse(String(calls[4].init?.body)), { playing: true });
    assert.ok(calls.slice(0, 3).every(call => call.init?.signal === controller.signal)); assert.equal(calls[3].init?.signal, undefined);
  } finally { globalThis.fetch = original; }
});
