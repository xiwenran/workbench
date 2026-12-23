import assert from "node:assert/strict";
import test from "node:test";
import { conversationApi, onConversationContinued } from "./conversation-api.js";

test("原生会话读取原发布预览，确认只提交预览编号", async (context) => {
  const requests: { url: string; init?: RequestInit }[] = [];
  const originalWindow = globalThis.window;
  globalThis.window = { __TAURI_INTERNALS__: { invoke() { throw new Error("应走已绑定的会话 HTTP 入口"); } } } as unknown as Window & typeof globalThis;
  context.after(() => { globalThis.window = originalWindow; });
  context.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    requests.push({ url, init });
    return Response.json(init?.method === "GET"
      ? { previewId: "original-preview", records: [{ productCard: { name: "应用文练习", skuId: "sku-12" } }] }
      : { jobId: "original-job" });
  });
  const signal = new AbortController().signal;
  const preview = await conversationApi.publishingImportPreview("original/thread", signal);
  assert.equal(preview?.records[0]?.productCard?.skuId, "sku-12");
  assert.equal(requests[0]?.url, "/api/conversations/original%2Fthread/publishing-preview");
  assert.equal(requests[0]?.init?.signal, signal);
  assert.deepEqual(await conversationApi.confirmPublishingImport("original/thread", preview!.previewId), { jobId: "original-job" });
  assert.equal(requests[1]?.url, "/api/conversations/original%2Fthread/publishing-preview/confirm");
  assert.deepEqual(JSON.parse(String(requests[1]?.init?.body)), { previewId: "original-preview", confirmed: true });
});

test('恢复忽略携带本次ID，发送和追加只在成功且有真实回合ID后通知',async()=>{
  const original=globalThis.fetch;const calls:Array<{url:string;body:unknown}>=[],notified:string[]=[];
  const stop=onConversationContinued(id=>notified.push(id));let failure=false,missingId=false;
  globalThis.fetch=(async(url,init)=>{
    calls.push({url:String(url),body:JSON.parse(String(init?.body))});
    return Response.json(failure?{error:'发送失败'}:missingId?{}:{turnId:'native-turn',dismissed:['reminder']},{status:failure?409:200});
  }) as typeof fetch;
  try{
    await conversationApi.dismissRecovery(['reminder']);
    assert.deepEqual(calls[0],{url:'/api/conversations/recovery/dismiss',body:{ids:['reminder'],confirmed:true}});
    await conversationApi.send('old/thread',{text:'继续'});await conversationApi.steer('old/thread',{text:'补充',expectedTurnId:'native-turn'});
    assert.deepEqual(notified,['old/thread','old/thread']);
    failure=true;await assert.rejects(conversationApi.send('failed',{text:'继续'}),/发送失败/);
    await assert.rejects(conversationApi.steer('failed',{text:'补充',expectedTurnId:'native-turn'}),/发送失败/);
    failure=false;missingId=true;await conversationApi.send('unknown',{text:'继续'});assert.equal(notified.length,2);
    stop();missingId=false;await conversationApi.send('unsubscribed',{text:'继续'});assert.equal(notified.length,2);
  }finally{stop();globalThis.fetch=original;}
});

test("来源目录与只读分页保留revision，导入走独立POST而非源线程续发", async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return new Response("{}");
  }) as typeof fetch;
  try {
    const source = { sourceKey: "source/key", threadId: "old-id", cwd: "/original", title: "旧会话", createdAt: "", updatedAt: "", archived: false, revision: "revision value" };
    await conversationApi.sources();
    await conversationApi.sources("next page");
    await conversationApi.sourcePage(source, "page token");
    await conversationApi.importSource(source, { cwd: "/target", projectId: "content-project" });
    assert.equal(calls[0]?.url, "/api/conversations/sources");
    assert.equal(calls[1]?.url, "/api/conversations/sources?cursor=next%20page");
    assert.equal(calls[2]?.url, "/api/conversations/sources/source%2Fkey/page?revision=revision+value&cursor=page+token");
    assert.equal(calls[3]?.url, "/api/conversations/sources/source%2Fkey/import");
    assert.equal(calls[3]?.init?.method, "POST");
    assert.deepEqual(JSON.parse(String(calls[3]?.init?.body)), { revision: "revision value", cwd: "/target", projectId: "content-project" });
  } finally { globalThis.fetch = original; }
});

test("原生技能按目录强制刷新，用户登记仅传元数据", async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify({ cwd: "/workspace/project", skills: [], errors: [{ path: "/bad", message: "解析失败" }], registrations: [] }));
  }) as typeof fetch;
  try {
    const result = await conversationApi.skills("/workspace/project", true);
    assert.equal(result.errors[0]?.message, "解析失败");
    await conversationApi.skillRegistrations();
    const entry = { name: "例子", path: "/skills/example/SKILL.md", source: "https://example.com/source", version: "v2" };
    await conversationApi.registerSkill(entry);
    await conversationApi.removeSkillRegistration(entry.path);
    assert.equal(calls[0]?.url, "/api/conversations/skills?cwd=%2Fworkspace%2Fproject&forceReload=1");
    assert.equal(calls[1]?.url, "/api/conversations/skill-registrations");
    assert.equal(calls[2]?.init?.method, "POST");
    assert.deepEqual(JSON.parse(String(calls[2]?.init?.body)), entry);
    assert.equal(calls[3]?.init?.method, "DELETE");
    assert.deepEqual(JSON.parse(String(calls[3]?.init?.body)), { path: entry.path });
    await conversationApi.skills("/workspace/project", false, "own/thread");
    assert.equal(calls[4]?.url, "/api/conversations/skills?cwd=%2Fworkspace%2Fproject&threadId=own%2Fthread");
  } finally { globalThis.fetch = original; }
});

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
    await conversationApi.list();
    await conversationApi.list(undefined, undefined, true);
    await conversationApi.preferences();
    await conversationApi.savePreferences({ pinnedThreads: [{ id: "t1", cwd: "/workspace/project", title: "置顶" }], collapsedCwds: [] });
    await conversationApi.send("thread/1", { text: "继续" });
    await conversationApi.approve("thread/1", "approval/2", { decision: "decline" });
    const controller = new AbortController();
    await conversationApi.readPage("thread/1", { cursor: "older page", signal: controller.signal });
    await conversationApi.readItemDetail("thread/1", "turn/2", "item/3", 128);
    assert.match(calls[0]!.url, /cwd=%2Fworkspace%2Fproject/);
    assert.match(calls[0]!.url, /cursor=next\+page/);
    assert.equal(calls[1]!.url, "/api/conversations");
    assert.equal(calls[2]!.url, "/api/conversations?scan=1");
    assert.equal(calls[3]!.url, "/api/conversations/preferences");
    assert.equal(calls[4]!.url, "/api/conversations/preferences");
    assert.equal(calls[4]!.init?.method, "PUT");
    assert.equal(calls[5]!.url, "/api/conversations/thread%2F1/turns");
    assert.deepEqual(JSON.parse(String(calls[5]!.init?.body)), { text: "继续" });
    assert.equal(calls[6]!.url, "/api/conversations/thread%2F1/approvals/approval%2F2");
    assert.deepEqual(JSON.parse(String(calls[6]!.init?.body)), { decision: "decline" });
    assert.equal(calls[7]!.url, "/api/conversations/thread%2F1/page?cursor=older%20page");
    assert.equal(calls[7]!.init?.signal, controller.signal);
    assert.equal(calls[8]!.url, "/api/conversations/thread%2F1/turns/turn%2F2/items/item%2F3?offset=128");
  } finally {
    globalThis.fetch = original;
  }
});
