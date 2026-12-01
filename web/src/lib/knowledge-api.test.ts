import assert from "node:assert/strict";
import test from "node:test";
import { knowledgeApi, KnowledgeApiError } from "./knowledge-api.js";

test("同步API只发送固定route与保存稿引用，确认不携带正文或zone", async () => {
  const original = globalThis.fetch; const calls: { url: string; body: unknown }[] = [];
  globalThis.fetch = async (url, init) => { calls.push({ url: String(url), body: init?.body ? JSON.parse(String(init.body)) : undefined }); return new Response("{}"); };
  try {
    const input = { projectId: "p", contentId: "c", routeId: "route" }, confirmation = { previewId: "preview", expectedPreviewHash: "hash", confirmed: true as const };
    const preparation = { projectId: input.projectId, routeId: input.routeId };
    const draft = { projectId: input.projectId, runId: "run", threadId: "thread", turnId: "turn", itemId: "item", expectedTextSha256: "sha", confirmed: true as const };
    await knowledgeApi.syncRoutes(); await knowledgeApi.startSyncDraft(preparation); await knowledgeApi.saveSyncDraft(draft); await knowledgeApi.syncPreview(input); await knowledgeApi.syncConfirm(confirmation);
    assert.deepEqual(calls, [{ url: "/api/knowledge/sync/routes", body: undefined }, { url: "/api/knowledge/sync/start", body: preparation }, { url: "/api/knowledge/sync/draft", body: draft }, { url: "/api/knowledge/sync/preview", body: input }, { url: "/api/knowledge/sync/confirm", body: confirmation }]);
  } finally { globalThis.fetch = original; }
});

test("只读知识请求可取消且超时如实报错，写入不附读取超时且不自动重试", async () => {
  const original = globalThis.fetch; let calls = 0;
  globalThis.fetch = async (_url, init) => {
    calls++; const signal = init?.signal!;
    assert.ok(signal);
    return new Promise((_resolve, reject) => {
      if (signal.aborted) reject(signal.reason);
      else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  };
  try {
    const controller = new AbortController(); const read = knowledgeApi.ingestList("fixture", controller.signal); controller.abort();
    await assert.rejects(read, { name: "AbortError" }); assert.equal(calls, 1);
    const timeout = new AbortController(); timeout.abort(new DOMException("fixture timeout", "TimeoutError"));
    await assert.rejects(knowledgeApi.status(timeout.signal), (error: any) => error.code === "KNOWLEDGE_READ_TIMEOUT"); assert.equal(calls, 2);
    globalThis.fetch = async (_url, init) => { calls++; assert.equal(init?.signal, undefined); throw new Error("write disconnected"); };
    await assert.rejects(knowledgeApi.ingestInboxConfirm({ projectId: "fixture", runId: "fixture", previewId: "fixture", expectedPreviewHash: "fixture", confirmed: true }), /write disconnected/);
    assert.equal(calls, 3);
  } finally { globalThis.fetch = original; }
});

test("资料分流冻结正文和独立飞书开关，审阅与保存只传宿主绑定和摘要", async () => {
  const original = globalThis.fetch; const calls: { url: string; input: unknown }[] = [];
  globalThis.fetch = async (url, init) => { calls.push({ url: String(url), input: init?.body ? JSON.parse(String(init.body)) : undefined }); return new Response("{}", { status: 200 }); };
  try {
    const binding = { projectId: "project & 1", runId: "run/1" };
    const snapshot = { projectId: binding.projectId, sourceText: "正文里写着发飞书", sourceUrl: "https://example.com/one", intent: "判断去向", requestFeishuSuggestion: false, referencePaths: ["项目/参考.md"] };
    const review = { ...binding, threadId: "thread" }; const save = { ...binding, expectedReviewHash: "review-hash", confirmed: true as const };
    await knowledgeApi.intakeSnapshot(snapshot); await knowledgeApi.intakeStart({ ...binding, cwd: "/fixture" }); await knowledgeApi.intakeReview(review); await knowledgeApi.intakeSave(save); await knowledgeApi.intakeList(binding.projectId); await knowledgeApi.intakeRun(binding);
    assert.deepEqual(calls.slice(0, 4).map((call) => call.input), [snapshot, { ...binding, cwd: "/fixture" }, review, save]);
    assert.deepEqual(calls.slice(0, 4).map((call) => call.url), ["snapshot", "start", "review", "save"].map((action) => `/api/knowledge/intake/${action}`));
    assert.equal(calls[4].url, `/api/knowledge/intake/list?projectId=${encodeURIComponent(binding.projectId)}`);
    assert.equal(calls[5].url, `/api/knowledge/intake/run?projectId=${encodeURIComponent(binding.projectId)}&runId=${encodeURIComponent(binding.runId)}`);
  } finally { globalThis.fetch = original; }
});

test("沉淀接口只传绑定、显式选择与冻结预览，不上传模型正文或任意写操作", async () => {
  const original = globalThis.fetch; const calls: { url: string; input: unknown }[] = [];
  globalThis.fetch = async (url, init) => { calls.push({ url: String(url), input: init?.body ? JSON.parse(String(init.body)) : undefined }); return new Response("{}", { status: 200 }); };
  try {
    const binding = { projectId: "p & 1", runId: "r/1" }; const entry = { ...binding, entryId: "e" };
    const confirm = { ...entry, previewId: "preview", expectedPreviewHash: "hash", confirmed: true as const };
    await knowledgeApi.ingestSnapshot({ projectId: binding.projectId, inboxPath: "收件箱/今日.md", referencePaths: ["主题/参考.md"] });
    await knowledgeApi.ingestStart({ ...binding, cwd: "/fixture" }); await knowledgeApi.ingestReview({ ...binding, threadId: "thread" });
    await knowledgeApi.ingestPreview(entry); await knowledgeApi.ingestConfirm(confirm); await knowledgeApi.ingestCancel(binding);
    await knowledgeApi.ingestMocPreview(entry); await knowledgeApi.ingestMocConfirm(confirm); await knowledgeApi.ingestList(binding.projectId); await knowledgeApi.ingestRun(binding);
    assert.deepEqual(calls.slice(2, 8).map((call) => call.input), [{ ...binding, threadId: "thread" }, entry, confirm, binding, entry, confirm]);
    assert.deepEqual(calls.slice(0, 8).map((call) => call.url.split("/").at(-1)), ["snapshot", "start", "review", "preview", "confirm", "cancel", "moc-preview", "moc-confirm"]);
    assert.equal(calls[8].url, `/api/knowledge/ingest/list?projectId=${encodeURIComponent(binding.projectId)}`);
    assert.equal(calls[9].url, `/api/knowledge/ingest/run?projectId=${encodeURIComponent(binding.projectId)}&runId=${encodeURIComponent(binding.runId)}`);
    await knowledgeApi.ingestInboxPreview(binding);
    await knowledgeApi.ingestInboxConfirm({ ...binding, previewId: "inbox-preview", expectedPreviewHash: "inbox-hash", confirmed: true });
    assert.deepEqual(calls.slice(10).map(call => call.url.split("/").at(-1)), ["inbox-preview", "inbox-confirm"]);
    assert.deepEqual(calls[10].input, binding);
  } finally { globalThis.fetch = original; }
});

test("MOC API 只发送待核实源路径摘要、具体导航页及一次确认", async () => {
  const original = globalThis.fetch; const calls: { url: string; init?: RequestInit }[] = [];
  globalThis.fetch = async (url, init) => { calls.push({ url: String(url), init }); return new Response("{}", { status: 200 }); };
  try {
    const input = { sourcePath: "项目/样本/页.md", expectedSourceSha: "a".repeat(64), mocPath: "项目/样本/MOC.md" };
    const confirm = { previewId: "id", expectedPreviewHash: "b".repeat(64), confirmed: true as const };
    await knowledgeApi.previewMoc(input); await knowledgeApi.confirmMoc(confirm);
    assert.deepEqual(calls.map((call) => [call.url, call.init?.method, call.init?.body]), [["/api/knowledge/moc/preview", "POST", JSON.stringify(input)], ["/api/knowledge/moc/confirm", "POST", JSON.stringify(confirm)]]);
  } finally { globalThis.fetch = original; }
});

test("知识库 API 保留显式范围、只读标记、查询编码与错误码", async () => {
  const original = globalThis.fetch;
  const calls: Array<[string, RequestInit | undefined]> = [];
  globalThis.fetch = async (input, init) => { calls.push([String(input), init]); return new Response("{}", { status: 200 }); };
  try {
    const connection = { root: "/fixture/vault", allowedDirectories: ["项目/工作台"], enabled: false, readonly: true as const };
    await knowledgeApi.status(); await knowledgeApi.register(connection); await knowledgeApi.remove();
    await knowledgeApi.list("项目/工作台"); await knowledgeApi.search("内容 & 标题"); await knowledgeApi.read("项目/工作台/说明.md");
    assert.deepEqual(calls.map(([url, init]) => [url, init?.method, init?.body]), [
      ["/api/knowledge/status", "GET", undefined], ["/api/knowledge/register", "PUT", JSON.stringify(connection)], ["/api/knowledge/remove", "DELETE", undefined],
      [`/api/knowledge/list?directory=${encodeURIComponent("项目/工作台")}`, "GET", undefined],
      [`/api/knowledge/search?q=${encodeURIComponent("内容 & 标题")}`, "GET", undefined],
      [`/api/knowledge/read?path=${encodeURIComponent("项目/工作台/说明.md")}`, "GET", undefined]
    ]);
    assert.ok(calls.every(([, init]) => init?.cache === "no-store" && init.credentials === "same-origin"));
    globalThis.fetch = async () => new Response(JSON.stringify({ error: "目录不在允许范围内", code: "OUTSIDE_SCOPE" }), { status: 403 });
    await assert.rejects(knowledgeApi.list("其他"), (cause: unknown) => cause instanceof KnowledgeApiError && cause.code === "OUTSIDE_SCOPE" && /允许范围/.test(cause.message));
    globalThis.fetch = async () => new Response("upstream failed", { status: 500 });
    await assert.rejects(knowledgeApi.status(), /知识库读取失败/);
  } finally { globalThis.fetch = original; }
});

test("保存预览使用项目内容ID；确认只提交冻结预览标识，部分创建回执如实保留", async () => {
  const original = globalThis.fetch; const calls: { url: string; init?: RequestInit }[] = [];
  globalThis.fetch = async (url, init) => { calls.push({ url: String(url), init }); return new Response("{}", { status: 200 }); };
  try {
    const input = { projectId: "project", contentId: "draft", targetPath: "项目/样本/页.md", operation: "create_only" as const };
    const confirm = { previewId: "preview", expectedPreviewHash: "a".repeat(64), confirmed: true as const };
    await knowledgeApi.previewSave(input); await knowledgeApi.confirmSave(confirm);
    assert.deepEqual(calls.map((call) => [call.url, call.init?.method, call.init?.body]), [["/api/knowledge/save/preview", "POST", JSON.stringify(input)], ["/api/knowledge/save/confirm", "POST", JSON.stringify(confirm)]]);
    assert.ok(calls.every((call) => call.init?.credentials === "same-origin" && call.init.cache === "no-store"));
    globalThis.fetch = async () => new Response(JSON.stringify({ error: "文件创建未完成", code: "WRITE_FAILED", partialCreatedPaths: ["/fixture/页.md"], target: "/fixture/页.md" }), { status: 500 });
    await assert.rejects(knowledgeApi.confirmSave(confirm), (error) => error instanceof KnowledgeApiError && error.code === "WRITE_FAILED" && error.partialCreatedPaths[0] === "/fixture/页.md");
    globalThis.fetch = async () => new Response(JSON.stringify({ error: "追加未完成", code: "APPEND_FAILED", target: "/fixture/已有.md", stage: "append_partial" }), { status: 500 });
    await assert.rejects(knowledgeApi.confirmSave(confirm), (error) => error instanceof KnowledgeApiError && error.stage === "append_partial" && error.target === "/fixture/已有.md" && error.partialCreatedPaths.length === 0);
  } finally { globalThis.fetch = original; }
});


test('阅读目录分页显式传排序、游标与连接身份，保持旧 list 路径', async () => {
 const original=globalThis.fetch; const urls:string[]=[];
 globalThis.fetch=async url=>{urls.push(String(url));return new Response('{}');};
 try{
  await knowledgeApi.listPage('主题 & 项目','modified','cursor/1','nonce');await knowledgeApi.list('主题 & 项目');
  const query=new URL('http://fixture'+urls[0]).searchParams;
  assert.equal(new URL('http://fixture'+urls[0]).pathname,'/api/knowledge/directory');assert.deepEqual(Object.fromEntries(query),{directory:'主题 & 项目',order:'modified',cursor:'cursor/1',activationNonce:'nonce'});
  assert.equal(urls[1],'/api/knowledge/list?directory='+encodeURIComponent('主题 & 项目'));
 }finally{globalThis.fetch=original;}
});
