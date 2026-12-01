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

test("协作 API 编码对象身份，读写分离并保留合同、版本和操作 ID", async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init }); return new Response(JSON.stringify({ tasks: [], messages: [], questions: [] }));
  }) as typeof fetch;
  try {
    const contract = { name: "任务", goal: "改文件", references: [], writableFiles: ["a.ts"], completionCriteria: ["通过检查"], resultLocations: ["a.ts"] };
    const prepare = { operationId: "p", contract, sourceMessage: { turnId: "turn", itemId: "user-message", textSha256: "a".repeat(64) } };
    const confirm = { operationId: "c", previewId: "preview", expectedContractHash: "hash", confirmed: true as const };
    const send = { operationId: "m", expectedRevision: 2, contractHash: "hash", text: "继续" };
    const stop = { operationId: "s", expectedRevision: 3, expectedTurnId: "turn" };
    const answer = { operationId: "a", expectedRevision: 4, answers: { choice: { answers: ["A"] } } };
    const verify = { operationId: "v", expectedRevision: 5, accepted: true, evidenceRefs: ["a.ts"] };
    const signal = new AbortController().signal;
    await conversationApi.readCollaboration("thread/1", signal);
    await conversationApi.prepareCollaboration("thread/1", prepare);
    await assert.rejects(conversationApi.confirmCollaboration("thread/1", confirm), /桌面应用/);
    await Promise.all([conversationApi.sendCollaboration("thread/1", "task/2", send), conversationApi.sendCollaboration("thread/1", "task/2", send)]);
    await conversationApi.stopCollaboration("thread/1", "task/2", stop);
    await conversationApi.answerCollaboration("thread/1", "question/3", answer);
    await conversationApi.verifyCollaboration("thread/1", "task/2", verify);
    const base = "/api/conversations/thread%2F1/collaboration";
    assert.deepEqual(calls.map((call) => call.url), [base, `${base}/prepare`, `${base}/tasks/task%2F2/messages`, `${base}/tasks/task%2F2/messages`, `${base}/tasks/task%2F2/stop`, `${base}/questions/question%2F3/answer`, `${base}/tasks/task%2F2/verify`]);
    assert.equal(calls[0]?.init?.method, "GET"); assert.equal(calls[0]?.init?.body, undefined); assert.equal(calls[0]?.init?.signal, signal);
    assert.deepEqual(calls.slice(1).map((call) => JSON.parse(String(call.init?.body))), [prepare, send, send, stop, answer, verify]);
    for (const call of calls.slice(1)) { assert.equal(call.init?.method, "POST"); assert.deepEqual(call.init?.headers, { "Content-Type": "application/json" }); }
  } finally { globalThis.fetch = original; }
});

test("创建只走桌面桥，取消与响应丢失不回退 HTTP", async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "window");
  const native = { location: { protocol: "http:", hostname: "127.0.0.1", port: "49001" }, top: null as unknown, tuyanDesktop: { confirmCollaboration: async (_id: string, _input: unknown): Promise<unknown> => null } };
  native.top = native;
  Object.defineProperty(globalThis, "window", { configurable: true, value: native });
  const input = { operationId: "confirm-operation", previewId: "preview-one", expectedContractHash: "hash", confirmed: true as const };
  try {
    await assert.rejects(conversationApi.confirmCollaboration("parent", input), /已取消/);
    native.tuyanDesktop.confirmCollaboration = async () => ({ rejected: true, error: "服务连接已变化" });
    await assert.rejects(conversationApi.confirmCollaboration("parent", input), (error: unknown) => error instanceof Error && error.message === "服务连接已变化" && "status" in error && error.status === 403);
    native.tuyanDesktop.confirmCollaboration = async (id, value) => { assert.equal(id, "parent"); assert.deepEqual(value, input); return { taskId: "created" }; };
    assert.deepEqual(await conversationApi.confirmCollaboration("parent", input), { taskId: "created" });
    const controllerResult = { kind: "controller-handoff", controllerThreadId: "new-controller", previousControllerThreadId: "parent", tasks: [] };
    native.tuyanDesktop.confirmCollaboration = async () => controllerResult;
    assert.deepEqual(await conversationApi.confirmCollaboration("parent", input), controllerResult);
    native.tuyanDesktop.confirmCollaboration = async () => { throw new Error("响应丢失"); };
    await assert.rejects(conversationApi.confirmCollaboration("parent", input), /响应丢失/);
  } finally { if (original) Object.defineProperty(globalThis, "window", original); else Reflect.deleteProperty(globalThis, "window"); }
});

test("可靠交接准备原样传递动作、现场、轮次和未知操作，不混入创建合同", async () => {
  const previous = globalThis.fetch, seen: { url: string; input: unknown }[] = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const input = JSON.parse(String(init?.body)); seen.push({ url: String(url), input });
    return new Response(JSON.stringify({ action: input.action, previewId: "frozen-preview", contractHash: "snapshot-hash" }));
  }) as typeof fetch;
  try {
    const input = { action: "executor-handoff" as const, operationId: "prepare-handoff", taskId: "fixed-task", expectedRevision: 3, summary: "已完成读取", nextStep: "检查产物", unresolvedOperations: ["发送结果待核实"] };
    assert.equal((await conversationApi.prepareCollaboration("thread/source", input)).action, "executor-handoff");
    const controller = { action: "controller-handoff" as const, operationId: "prepare-controller", summary: "现有任务保持运行", nextStep: "查看任务结果", unresolvedOperations: [] };
    await conversationApi.prepareCollaboration("thread/source", controller);
    assert.deepEqual(seen, [{ url: "/api/conversations/thread%2Fsource/collaboration/prepare", input }, { url: "/api/conversations/thread%2Fsource/collaboration/prepare", input: controller }]);
  } finally { globalThis.fetch = previous; }
});

test("成果 API 编码任务与会话身份，预览和保存保持独立请求", async () => {
  const original = globalThis.fetch, calls: Array<[string, RequestInit | undefined]> = [];
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => { calls.push([String(url), init]); return new Response("{}"); }) as typeof fetch;
  const notes = { summary: "实际结果", solved: "", lessons: "", limitations: "" };
  try {
    await conversationApi.listCollaborationOutcomes("thread/one");
    await conversationApi.prepareCollaborationOutcome("thread/one", "task/one", { operationId: "preview-op", expectedRevision: 5, notes });
    await conversationApi.saveCollaborationOutcome("thread/one", "task/one", { outcomeId: "record", expectedHash: "hash", expectedRevision: 5, confirmed: true });
    assert.deepEqual(calls.map(call => call[0]), ["/api/conversations/thread%2Fone/collaboration/outcomes", "/api/conversations/thread%2Fone/collaboration/tasks/task%2Fone/outcomes/prepare", "/api/conversations/thread%2Fone/collaboration/tasks/task%2Fone/outcomes/save"]);
    assert.equal(calls[0]![1]!.method, "GET"); assert.deepEqual(JSON.parse(String(calls[1]![1]!.body)), { operationId: "preview-op", expectedRevision: 5, notes });
  } finally { globalThis.fetch = original; }
});

test("协作失败保留服务端可读错误，未知响应不伪报成功且不自动重试", async () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => { calls += 1; return new Response(JSON.stringify({ error: "执行轮次已变化" }), { status: 409 }); }) as typeof fetch;
  try {
    await assert.rejects(conversationApi.stopCollaboration("t", "task", { operationId: "s", expectedRevision: 2, expectedTurnId: "turn" }), /执行轮次已变化/);
    assert.equal(calls, 1);
    for (const status of [409, 503]) {
      globalThis.fetch = (async () => new Response(JSON.stringify({ error: "保留服务端说明" }), { status })) as typeof fetch;
      await assert.rejects(conversationApi.readCollaboration("t"), (error: unknown) => error instanceof Error && error.message === "保留服务端说明" && "status" in error && error.status === status);
    }
    globalThis.fetch = (async () => new Response("not JSON", { status: 500 })) as typeof fetch;
    await assert.rejects(conversationApi.readCollaboration("t"), /请求失败（500）/);
    globalThis.fetch = (async () => { throw new Error("连接中断，结果未知"); }) as typeof fetch;
    await assert.rejects(conversationApi.sendCollaboration("t", "task", { operationId: "c", expectedRevision: 1, contractHash: "h", text: "同范围补充" }), /结果未知/);
  } finally { globalThis.fetch = original; }
});

test("自然语言范围卡取消只发送当前聊天和预览身份",async()=>{
 const original=globalThis.fetch;const calls:{url:string;init?:RequestInit}[]=[];
 globalThis.fetch=(async(url:string|URL|Request,init?:RequestInit)=>{calls.push({url:String(url),init});return new Response(JSON.stringify({cancelled:true}));}) as typeof fetch;
 try{await conversationApi.cancelCollaborationPreview("thread/one","preview-one");assert.equal(calls[0]?.url,"/api/conversations/thread%2Fone/collaboration/cancel-preview");assert.deepEqual(JSON.parse(String(calls[0]?.init?.body)),{previewId:"preview-one"});}finally{globalThis.fetch=original;}
});

test("自然范围卡领取绑定聊天、预览、操作及范围哈希",async()=>{
 const previous=globalThis.fetch;const calls:{url:string;init?:RequestInit}[]=[];
 globalThis.fetch=(async(url:string|URL|Request,init?:RequestInit)=>{calls.push({url:String(url),init});return new Response(JSON.stringify({claimed:true}));}) as typeof fetch;
 try{const input={previewId:"preview",operationId:"operation",expectedContractHash:"hash"};await conversationApi.claimCollaborationPreview("thread/one",input);assert.equal(calls[0]?.url,"/api/conversations/thread%2Fone/collaboration/claim-preview");assert.deepEqual(JSON.parse(String(calls[0]?.init?.body)),input);}finally{globalThis.fetch=previous;}
});
