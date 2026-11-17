import { withLocalHttp } from "../test-http.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createConversationsRouter } from "./conversations.js";
import { ConversationService, InvalidSkillConfigError, SkillConfigReadOnlyError, SkillConfigVerificationError } from "../../../packages/core/src/conversation-service.js";
import type { WorkbenchService } from "../../../packages/core/src/workbench-service.js";
import type { CodexConversationClient } from "../../../packages/core/src/codex-conversation-client.js";

test("恢复清单只读且受本机会话保护，续做须明确确认", async () => {
  const sends: string[] = [];
  const service = {
    recoveryCandidates: async () => [{ id: "recovery-id", state: "ready" }],
    resumeRecovery: async (id: string) => { sends.push(id); return { turnId: "new-turn" }; }
  } as unknown as ConversationService;
  const app = createConversationsRouter(service, {} as WorkbenchService, { port: 3722, sessionToken: "fixture-token" });
  withLocalHttp(app, 3722);
  const url = "http://localhost:3722/conversations/recovery";
  const headers = { "X-Tuyan-Session": "fixture-token", "Content-Type": "application/json" };
  assert.equal((await app.request(url)).status, 401);
  assert.equal((await app.request(url, { headers })).status, 200);
  assert.equal((await app.request(`${url}/recovery-id`, { method: "POST", headers, body: "{}" })).status, 400);
  assert.equal((await app.request(`${url}/recovery-id`, {
    method: "POST", headers: { ...headers, Origin: "https://external.example" }, body: '{"confirmed":true}'
  })).status, 403);
  assert.deepEqual(sends, []);
  assert.equal((await app.request(`${url}/recovery-id`, { method: "POST", headers, body: '{"confirmed":true}' })).status, 201);
  assert.deepEqual(sends, ["recovery-id"]);
});

test('忽略恢复提醒走独立受保护路由，只透传明确确认的本次提醒ID',async()=>{
  const ignored:unknown[]=[];let starts=0;
  const service={dismissRecovery:async(ids:unknown)=>{ignored.push(ids);return{dismissed:ids};},resumeRecovery:async()=>{starts++;}} as unknown as ConversationService;
  const app=createConversationsRouter(service,{} as WorkbenchService,{port:3722,sessionToken:'fixture-token'});withLocalHttp(app,3722);
  const url='http://localhost:3722/conversations/recovery/dismiss',headers={'X-Tuyan-Session':'fixture-token','Content-Type':'application/json'};
  assert.equal((await app.request(url,{method:'POST',body:'{}'})).status,401);
  assert.equal((await app.request(url,{method:'POST',headers,body:JSON.stringify({ids:['old']})})).status,400);
  assert.equal((await app.request(url,{method:'POST',headers:{...headers,Origin:'https://external.example'},body:JSON.stringify({ids:['old'],confirmed:true})})).status,403);
  const response=await app.request(url,{method:'POST',headers,body:JSON.stringify({ids:['old'],confirmed:true})});
  assert.equal(response.status,200);assert.deepEqual(await response.json(),{dismissed:['old']});assert.deepEqual(ignored,[['old']]);assert.equal(starts,0);
});

test("捕获计划与取消路由：真实 HTTP 令牌、来源与 JSON 门禁，显式取消归属透传", async () => {
  const calls: unknown[] = [];
  const service = { prepareCapturePlan: async (id: string, input: unknown) => { calls.push(["prepare", id, input]); return { planId: "fixture-plan" }; }, cancelCapturePlan: async (id: string, input: unknown) => { calls.push(["cancel", id, input]); return { cancelled: true }; } } as unknown as ConversationService;
  const app = createConversationsRouter(service, {} as WorkbenchService, { port: 3722, sessionToken: "fixture-token" });
  withLocalHttp(app, 3722);
  const headers = { "X-Tuyan-Session": "fixture-token", "Content-Type": "application/json" };
  for (const suffix of ["capture-plan", "capture-plan/cancel"]) {
    const url = `http://localhost:3722/conversations/thread/${suffix}`;
    assert.equal((await app.request(url, { method: "POST", body: "{}" })).status, 401);
    assert.equal((await app.request(url, { method: "POST", body: "{}", headers: { ...headers, Origin: "https://external.example" } })).status, 403);
    assert.equal((await app.request(url, { method: "POST", body: "{", headers })).status, 400);
  }
  assert.equal(calls.length, 0);
  assert.equal((await app.request("http://localhost:3722/conversations/thread/capture-plan", { method: "POST", headers, body: JSON.stringify({ title: "标题" }) })).status, 200);
  assert.equal((await app.request("http://localhost:3722/conversations/thread/capture-plan/cancel", { method: "POST", headers, body: JSON.stringify({ planId: "fixture-plan" }) })).status, 200);
  assert.deepEqual(calls, [["prepare", "thread", { title: "标题" }], ["cancel", "thread", { planId: "fixture-plan" }]]);
});

test("capture AI建议读取只传回合与正文校验身份，保留HTTP同源令牌门禁", async () => {
  const calls: unknown[] = [];
  const service = { readCaptureSuggestion: async (id: string, input: unknown) => { calls.push([id, input]); return { suggestion: null }; } } as unknown as ConversationService;
  const app = createConversationsRouter(service, {} as WorkbenchService, { port: 3722, sessionToken: "fixture-token" });
  withLocalHttp(app, 3722);
  const identity = { turnId: "completed", itemId: "final", expectedTextSha256: "a".repeat(64) };
  const url = `http://localhost:3722/conversations/thread/capture-suggestion?${new URLSearchParams(identity)}`;
  assert.equal((await app.request(url)).status, 401);
  assert.equal((await app.request(url, { headers: { "X-Tuyan-Session": "fixture-token", Origin: "https://external.example" } })).status, 403);
  assert.equal(calls.length, 0);
  const response = await app.request(url, { headers: { "X-Tuyan-Session": "fixture-token" } }); assert.equal(response.status, 200); assert.deepEqual(await response.json(), { suggestion: null });
  assert.deepEqual(calls, [["thread", identity]]);
});

test("技能启停路由保留令牌与来源门禁并区分非法输入、只读和未生效", async () => {
  let error: Error | undefined; const calls: unknown[] = [];
  const service = { setSkillEnabled: async (input: unknown) => { calls.push(input); if (error) throw error; return { cwd: "/tmp", skills: [], errors: [], configWritable: true }; } } as unknown as ConversationService;
  const app = createConversationsRouter(service, {} as WorkbenchService, { port: 3722, sessionToken: "fixture-token" });
  withLocalHttp(app, 3722);
  const url = "http://localhost:3722/conversations/skills/config";
  const headers = { "X-Tuyan-Session": "fixture-token", "Content-Type": "application/json" };
  const input = { cwd: "/tmp", path: "/tmp/SKILL.md", enabled: false }; const body = JSON.stringify(input);
  assert.equal((await app.request(url, { method: "POST", body })).status, 401);
  assert.equal((await app.request(url, { method: "POST", body, headers: { ...headers, Origin: "https://evil.example" } })).status, 403);
  assert.equal(calls.length, 0);
  assert.equal((await app.request(url, { method: "POST", body: "{", headers })).status, 400);
  assert.equal((await app.request(url, { method: "POST", body, headers })).status, 200);
  assert.deepEqual(calls, [input]);
  for (const [cause, status] of [[new InvalidSkillConfigError("非法路径"), 400], [new SkillConfigReadOnlyError("只读"), 403], [new SkillConfigVerificationError("策略覆盖"), 409], [new Error("原生错误"), 500]] as const) {
    error = cause; const response = await app.request(url, { method: "POST", body, headers });
    assert.equal(response.status, status); assert.equal((await response.json()).error, cause.message);
  }
});

test("原记录来源路由沿用令牌与Origin保护，只有公开读取和显式导入，无path和来源写回入口", async () => {
  const calls: Array<unknown[]> = [];
  const service = {
    listSources: async (...args: unknown[]) => { calls.push(["list", ...args]); return { sources: [], nextCursor: null, warnings: [] }; },
    readSourcePage: async (...args: unknown[]) => { calls.push(["page", ...args]); return { source: {}, items: [], nextCursor: null, warnings: [], readOnly: true }; },
    importSource: async (...args: unknown[]) => { calls.push(["import", ...args]); return { thread: { id: "new" }, link: {} }; }
  } as unknown as ConversationService;
  const app = createConversationsRouter(service, {} as WorkbenchService, { port: 3722, sessionToken: "test-secret" });
  withLocalHttp(app, 3722);
  const headers = { "X-Tuyan-Session": "test-secret", "Content-Type": "application/json" };
  for (const [method, url] of [["GET", "/conversations/sources"], ["GET", "/conversations/sources/opaque/page?revision=rev"], ["POST", "/conversations/sources/opaque/import"]]) {
    const body = method === "POST" ? JSON.stringify({ revision: "rev", cwd: "/tmp" }) : undefined;
    assert.equal((await app.request(`http://localhost:3722${url}`, { method, body })).status, 401);
    assert.equal((await app.request(`http://localhost:3722${url}`, { method, body, headers: { ...headers, Origin: "https://evil.example" } })).status, 403);
  }
  assert.equal(calls.length, 0);
  assert.equal((await app.request("http://localhost:3722/conversations/sources?cursor=list", { headers })).status, 200);
  assert.equal((await app.request("http://localhost:3722/conversations/sources/opaque/page?revision=rev&cursor=page", { headers })).status, 200);
  assert.equal((await app.request("http://localhost:3722/conversations/sources/opaque/import", { method: "POST", headers, body: JSON.stringify({ revision: "rev", cwd: "/tmp" }) })).status, 201);
  assert.deepEqual(calls, [["list", "list"], ["page", "opaque", "rev", "page"], ["import", "opaque", { revision: "rev", cwd: "/tmp" }]]);
  for (const suffix of ["turns", "approvals/1", "interrupt"]) assert.equal((await app.request(`http://localhost:3722/conversations/sources/opaque/${suffix}`, { method: "POST", headers, body: "{}" })).status, 404);
});

test("普通目录登记路由沿用会话保护，移出登记保留工程文件并报告目录失效", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-directory-routes-"));
  const cwd = path.join(root, "工程");
  await fs.mkdir(cwd);
  await fs.writeFile(path.join(cwd, "keep.txt"), "保留");
  const service = new ConversationService(path.join(root, "appData"));
  const app = createConversationsRouter(service, {} as WorkbenchService, { port: 3722, sessionToken: "test-secret" });
  withLocalHttp(app, 3722);
  const url = "http://localhost:3722/conversations/directories";
  const headers = { "X-Tuyan-Session": "test-secret", "Content-Type": "application/json" };
  for (const method of ["GET", "POST", "DELETE"]) {
    const mutation = method === "GET" ? {} : { body: JSON.stringify({ cwd }) };
    assert.equal((await app.request(url, { method, ...mutation })).status, 401);
    assert.equal((await app.request(url, { method, headers: { ...headers, Origin: "https://other.example" }, ...mutation })).status, 403);
  }
  assert.deepEqual(await (await app.request(url, { headers })).json(), { directories: [] });
  const saved = await app.request(url, { method: "POST", headers, body: JSON.stringify({ cwd, name: "工程名称" }) });
  assert.equal(saved.status, 201);
  const { directories } = await saved.json() as { directories: Array<{ cwd: string; name: string; status: string }> };
  assert.equal(directories[0]?.name, "工程名称");
  assert.equal(directories[0]?.status, "available");
  assert.deepEqual(await (await app.request(url, { headers })).json(), { directories });
  const removed = await app.request(url, { method: "DELETE", headers, body: JSON.stringify({ cwd: directories[0]!.cwd }) });
  assert.equal(removed.status, 200);
  assert.deepEqual(await removed.json(), { directories: [] });
  assert.equal(await fs.readFile(path.join(cwd, "keep.txt"), "utf8"), "保留");
  assert.equal((await app.request(url, { method: "POST", headers, body: "broken" })).status, 400);
  assert.equal((await app.request(url, { method: "POST", headers, body: JSON.stringify({ cwd: "relative" }) })).status, 400);
  const absent = path.join(root, "absent");
  for (const response of [
    await app.request(url, { method: "POST", headers, body: JSON.stringify({ cwd: absent }) }),
    await app.request("http://localhost:3722/conversations", { method: "POST", headers, body: JSON.stringify({ cwd: absent }) }),
    await app.request(`http://localhost:3722/conversations/skills?cwd=${encodeURIComponent(absent)}`, { headers })
  ]) {
    assert.equal(response.status, 400);
    assert.match((await response.json() as { error: string }).error, /不存在/);
  }
});

test("会话路由拒绝外部网页 Origin，接受同源浏览器和无 Origin 的 CLI", async () => {
  const service = { list: async () => ({ threads: [], nextCursor: null }), start: async () => ({ thread: { id: "one" } }) } as unknown as ConversationService;
  const app = createConversationsRouter(service, {} as WorkbenchService, { port: 3722, sessionToken: "test-secret" });
  withLocalHttp(app, 3722);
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
  withLocalHttp(noToken, 3722);
  assert.equal((await noToken.request("http://localhost:3722/conversations/thread-1")).status, 401);
  const app = createConversationsRouter(service, {} as WorkbenchService, { port: 3722, sessionToken: "test-secret" });
  withLocalHttp(app, 3722);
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
  withLocalHttp(app, 3722);
  const headers = { "X-Tuyan-Session": "test-secret" };
  assert.equal((await app.request("http://localhost:3722/conversations", { headers })).status, 200);
  assert.equal((await app.request("http://localhost:3722/conversations?cwd=%2Ftmp&cursor=opaque&scan=1", { headers })).status, 200);
  assert.deepEqual(calls, [[undefined, undefined, false, {}], ["/tmp", "opaque", true, {}]]);
});

test("技能清单路由传递原生字段、错误与刷新参数，损坏清单明确返回错误", async () => {
  const calls: unknown[][] = [];
  const inventory = { cwd: "/tmp", skills: [{ name: "demo", description: "说明", path: "/tmp/SKILL.md", enabled: false, scope: "repo" }],
    errors: [{ path: "/tmp/broken", message: "格式错误" }] };
  const service = { skillInventory: async (...args: unknown[]) => { calls.push(args); return inventory; } } as unknown as ConversationService;
  const app = createConversationsRouter(service, {} as WorkbenchService, { port: 3722, sessionToken: "test-secret" });
  withLocalHttp(app, 3722);
  const url = "http://localhost:3722/conversations/skills?cwd=%2Ftmp";
  const headers = { "X-Tuyan-Session": "test-secret" };
  assert.equal((await app.request(url)).status, 401);
  assert.deepEqual(await (await app.request(url, { headers })).json(), inventory);
  assert.deepEqual(await (await app.request(`${url}&forceReload=1`, { headers })).json(), inventory);
  assert.deepEqual(await (await app.request(`${url}&threadId=own%2Fthread`, { headers })).json(), inventory);
  assert.deepEqual(calls, [["/tmp", false, undefined], ["/tmp", true, undefined], ["/tmp", false, "own/thread"]]);
  service.skillInventory = async () => { throw new Error("原生技能清单未返回当前工作目录"); };
  const failed = await app.request(url, { headers });
  assert.equal(failed.status, 500);
  assert.match((await failed.json() as { error: string }).error, /未返回当前工作目录/);
});

test("技能登记路由保存及移出元数据，沿用会话令牌和Origin保护", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-skill-registration-routes-"));
  const service = new ConversationService(root);
  const app = createConversationsRouter(service, {} as WorkbenchService, { port: 3722, sessionToken: "test-secret" });
  withLocalHttp(app, 3722);
  const url = "http://localhost:3722/conversations/skill-registrations";
  const headers = { "X-Tuyan-Session": "test-secret", "Content-Type": "application/json" };
  const registration = { name: "demo", path: path.join(root, "unread-SKILL.md"), source: "https://example.invalid", version: "1" };
  for (const method of ["GET", "POST", "DELETE"]) {
    const mutation = method === "GET" ? {} : { body: JSON.stringify(method === "POST" ? registration : { path: registration.path }) };
    assert.equal((await app.request(url, { method, ...mutation })).status, 401);
    assert.equal((await app.request(url, { method, headers: { ...headers, Origin: "https://other.example" }, ...mutation })).status, 403);
  }
  const saved = await app.request(url, { method: "POST", headers, body: JSON.stringify(registration) });
  assert.equal(saved.status, 201);
  assert.deepEqual(await saved.json(), { registrations: [registration] });
  assert.deepEqual(await (await app.request(url, { headers })).json(), { registrations: [registration] });
  const removed = await app.request(url, { method: "DELETE", headers, body: JSON.stringify({ path: registration.path }) });
  assert.equal(removed.status, 200);
  assert.deepEqual(await removed.json(), { registrations: [] });
  assert.equal((await app.request(url, { method: "POST", headers, body: "broken" })).status, 400);
  assert.equal((await app.request(url, { method: "POST", headers, body: JSON.stringify({ ...registration, path: "relative" }) })).status, 400);
  await fs.writeFile(path.join(root, "skill-registrations.json"), "broken");
  const failed = await app.request(url, { headers });
  assert.equal(failed.status, 500);
  assert.match((await failed.json() as { error: string }).error, /登记文件格式错误/);
});

test("会话偏好路由支持读取和保存，并沿用令牌及 Origin 保护", async () => {
  const service = new ConversationService(path.join(os.tmpdir(), randomUUID()));
  const app = createConversationsRouter(service, {} as WorkbenchService, { port: 3722, sessionToken: "test-secret" });
  withLocalHttp(app, 3722);
  const url = "http://localhost:3722/conversations/preferences";
  const headers = { "X-Tuyan-Session": "test-secret" };
  assert.equal((await app.request(url)).status, 401);
  const initial = await app.request(url, { headers });
  assert.deepEqual(await initial.json(), { pinnedThreads: [], collapsedCwds: [], hiddenCwds: [] });
  const body = { pinnedThreads: [{ id: "one", title: "标题", cwd: "/tmp" }], collapsedCwds: ["/tmp"], hiddenCwds: [] };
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
  withLocalHttp(app, 3722);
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

for (const closeMode of ["body-cancel", "signal-abort", "already-aborted"] as const) {
  test(`SSE ${closeMode} 后清除心跳并且只取消订阅一次`, async (t) => {
    let unsubscribed = 0;
    const service = { onEvent: () => () => { unsubscribed++; } } as unknown as ConversationService;
    const app = createConversationsRouter(service, {} as WorkbenchService, { port: 3722, sessionToken: "fixture-token" });
  withLocalHttp(app, 3722);
    const intervals = t.mock.method(globalThis, "setInterval");
    const clears = t.mock.method(globalThis, "clearInterval");
    const controller = new AbortController();
    if (closeMode === "already-aborted") controller.abort();
    const response = await app.request("http://localhost:3722/conversations/t/events", {
      headers: { "X-Tuyan-Session": "fixture-token" }, signal: controller.signal
    });
    try {
      assert.equal(response.status, 200);
      if (closeMode === "body-cancel") {
        await response.body!.cancel();
        assert.equal(controller.signal.aborted, false);
      } else controller.abort();
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(unsubscribed, 1);
      const keepalive = intervals.mock.calls.find((call) => call.arguments[1] === 15_000)?.result;
      assert.ok(keepalive);
      assert.equal(clears.mock.calls.filter((call) => call.arguments[0] === keepalive).length, 1);
      // A second close notification must not run the cleanup twice.
      controller.abort();
      if (closeMode !== "body-cancel") await response.body!.cancel();
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(unsubscribed, 1);
      assert.equal(clears.mock.calls.filter((call) => call.arguments[0] === keepalive).length, 1);
    } finally {
      controller.abort();
      await response.body!.cancel();
    }
  });
}

test("协作专用路由隔离读写、透传版本并拒绝伪造来源和无效 JSON", async () => {
  const calls: unknown[][] = [];
  const contract = { name: "执行", goal: "修改指定文件", references: [], writableFiles: ["a.ts"], completionCriteria: ["验证"], resultLocations: ["a.ts"] };
  const cases = [
    ["prepare", "prepareCollaboration", { operationId: "prepare-1", contract }],
    ["prepare", "prepareCollaboration", { action: "executor-handoff", operationId: "prepare-handoff", taskId: "task-1", expectedRevision: 2, summary: "已有结果", nextStep: "继续核对", unresolvedOperations: ["上传结果未知"] }],
    ["prepare", "prepareCollaboration", { action: "controller-handoff", operationId: "prepare-controller", summary: "管理既有执行任务", nextStep: "处理问题", unresolvedOperations: [] }],
    ["confirm", "confirmCollaboration", { operationId: "confirm-1", previewId: "preview", expectedContractHash: "hash", confirmed: true }],
    ["tasks/task-1/messages", "sendCollaboration", { operationId: "message-1", expectedRevision: 2, contractHash: "hash", text: "继续同范围" }, "task-1"],
    ["tasks/task-1/stop", "stopCollaboration", { operationId: "stop-1", expectedRevision: 2, expectedTurnId: "turn-1" }, "task-1"],
    ["questions/question-1/answer", "answerCollaboration", { operationId: "answer-1", expectedRevision: 2, answers: { choice: { answers: ["A"] } } }, "question-1"],
    ["tasks/task-1/verify", "verifyCollaboration", { operationId: "verify-1", expectedRevision: 2, accepted: true, evidenceRefs: ["a.ts"] }, "task-1"]
  ] as const;
  let failure: Error | undefined;
  const handlers = Object.fromEntries(cases.map(([, method]) => [method, async (...args: unknown[]) => {
    calls.push([method, ...args]); if (failure) throw failure; return { result: method };
  }]));
  const service = { ...handlers, readCollaboration: async (id: string) => {
    calls.push(["readCollaboration", id]); if (failure) throw failure; return { tasks: [], messages: [], questions: [] };
  } } as unknown as ConversationService;
  const app = withLocalHttp(createConversationsRouter(service, {} as WorkbenchService, { port: 3722, sessionToken: "test-secret" }), 3722);
  const headers = { "X-Tuyan-Session": "test-secret", "Content-Type": "application/json" };
  const base = "http://localhost:3722/conversations/thread-1/collaboration";
  for (const [suffix, , body] of cases) {
    const url = `${base}/${suffix}`;
    assert.equal((await app.request(url, { method: "POST", body: JSON.stringify(body) })).status, 401);
    assert.equal((await app.request(url, { method: "POST", headers: { ...headers, Origin: "https://external.example" }, body: JSON.stringify(body) })).status, 403);
    for (const invalid of ["{", "null", "[]", JSON.stringify({ ...body, actor: "user" }), JSON.stringify({ ...body, userApproved: true })]) {
      assert.equal((await app.request(url, { method: "POST", headers, body: invalid })).status, 400);
    }
  }
  assert.equal((await app.request(`${base}/prepare`, { method: "POST", headers, body: JSON.stringify({ operationId: "x", contract: { ...contract, userApproved: true } }) })).status, 400);
  for (const body of [
    { action: "executor-handoff", operationId: "x", summary: "现场", nextStep: "继续", unresolvedOperations: [], contract },
    { action: "controller-handoff", operationId: "x", summary: "现场", nextStep: "继续", unresolvedOperations: [42] },
    { action: "unknown-action", operationId: "x", contract }
  ]) assert.equal((await app.request(`${base}/prepare`, { method: "POST", headers, body: JSON.stringify(body) })).status, 400);
  for (const sourceMessage of [null, [], { turnId: "t", itemId: "i" }, { turnId: "t", itemId: "i", textSha256: "sha", actor: "user" }]) {
    assert.equal((await app.request(`${base}/prepare`, { method: "POST", headers, body: JSON.stringify({ operationId: "p", contract, sourceMessage }) })).status, 400);
  }
  for (const answers of [null, [], { q: { answers: ["A"], userApproved: true } }, { q: { answers: [42] } }]) {
    assert.equal((await app.request(`${base}/questions/q/answer`, { method: "POST", headers, body: JSON.stringify({ operationId: "a", expectedRevision: 2, answers }) })).status, 400);
  }
  assert.equal((await app.request(base)).status, 401);
  assert.equal((await app.request(base, { headers: { ...headers, Origin: "https://external.example" } })).status, 403);
  assert.equal(calls.length, 0);
  assert.deepEqual(await (await app.request(base, { headers })).json(), { tasks: [], messages: [], questions: [] });
  for (const [suffix, method, body, objectId] of cases) {
    const response = await app.request(`${base}/${suffix}`, { method: "POST", headers, body: JSON.stringify(body) });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { result: method });
    assert.deepEqual(calls.at(-1), [method, "thread-1", ...(objectId ? [objectId] : []), body]);
  }
  assert.equal((await app.request(base, { method: "POST", headers, body: "{}" })).status, 404);
  const beforeLimit = calls.length;
  assert.equal((await app.request(`${base}/prepare`, { method: "POST", headers, body: JSON.stringify({ operationId: "large", contract, sourceMessage: "x".repeat(2 * 1024 * 1024) }) })).status, 413);
  assert.equal(calls.length, beforeLimit);
  for (const status of [400, 403, 404, 409, 500, 503] as const) {
    failure = Object.assign(new Error(`失败 ${status}`), { status });
    for (const [suffix, , body] of cases) {
      const response = await app.request(`${base}/${suffix}`, { method: "POST", headers, body: JSON.stringify(body) });
      assert.equal(response.status, status); assert.deepEqual(await response.json(), { error: failure.message });
    }
    assert.equal((await app.request(base, { headers })).status, status);
  }
});

test("成果记录路由沿用认证与来源保护，准确透传任务版本和确认摘要", async () => {
  const seen: unknown[] = [];
  const service = { listCollaborationOutcomes: async (id: string) => { seen.push(["list", id]); return []; },
    prepareCollaborationOutcome: async (...args: unknown[]) => { seen.push(["prepare", ...args]); return { outcome: { id: "record" } }; },
    saveCollaborationOutcome: async (...args: unknown[]) => { seen.push(["save", ...args]); return { status: "saved" }; } } as unknown as ConversationService;
  const app = withLocalHttp(createConversationsRouter(service, {} as WorkbenchService, { port: 3722, sessionToken: "test-secret" }), 3722);
  const headers = { "X-Tuyan-Session": "test-secret", "Content-Type": "application/json" };
  const base = "http://localhost:3722/conversations/thread/collaboration";
  assert.equal((await app.request(`${base}/outcomes`)).status, 401);
  assert.equal((await app.request(`${base}/tasks/task/outcomes/prepare`, { method: "POST", headers: { ...headers, Origin: "https://outside.example" }, body: "{}" })).status, 403);
  assert.equal((await app.request(`${base}/tasks/task/outcomes/save`, { method: "POST", headers, body: "{" })).status, 400); assert.equal(seen.length, 0);
  const prepare = { operationId: "outcome-prepare", expectedRevision: 7, notes: { summary: "实际结果", solved: "", lessons: "", limitations: "" } };
  const save = { expectedRevision: 7, outcomeId: "record", expectedHash: "hash", confirmed: true };
  assert.equal((await app.request(`${base}/outcomes`, { headers })).status, 200);
  assert.equal((await app.request(`${base}/tasks/task/outcomes/prepare`, { method: "POST", headers, body: JSON.stringify(prepare) })).status, 200);
  assert.equal((await app.request(`${base}/tasks/task/outcomes/save`, { method: "POST", headers, body: JSON.stringify(save) })).status, 200);
  assert.deepEqual(seen, [["list", "thread"], ["prepare", "thread", "task", prepare], ["save", "thread", "task", save]]);
});

test("并发协作补充原样传递操作身份与版本，核心冲突不被包装为成功", async () => {
  const seen: unknown[] = [];
  const service = { sendCollaboration: async (id: string, taskId: string, input: unknown) => {
    seen.push([id, taskId, input]);
    if (seen.length > 1) throw Object.assign(new Error("版本冲突"), { status: 409 });
    return { task: { revision: 3 }, message: { status: "pending" } };
  } } as unknown as ConversationService;
  const app = withLocalHttp(createConversationsRouter(service, {} as WorkbenchService, { port: 3722, sessionToken: "test-secret" }), 3722);
  const input = { operationId: "same-operation", expectedRevision: 2, contractHash: "hash", text: "同一条补充" };
  const responses = await Promise.all([1, 2].map(() => app.request("http://localhost:3722/conversations/thread/collaboration/tasks/task/messages", {
    method: "POST", headers: { "X-Tuyan-Session": "test-secret", "Content-Type": "application/json" }, body: JSON.stringify(input)
  })));
  assert.deepEqual(responses.map((response) => response.status).sort(), [200, 409]);
  assert.deepEqual(seen, [["thread", "task", input], ["thread", "task", input]]);
  assert.deepEqual(await responses.find((response) => response.status === 409)!.json(), { error: "版本冲突" });
});

test("自然语言范围卡取消仍走同源令牌门禁并绑定当前聊天",async()=>{
 const seen:unknown[]=[];
 const service={cancelCollaborationPreview:async(id:string,input:unknown)=>{seen.push([id,input]);return {cancelled:true};}} as unknown as ConversationService;
 const app=withLocalHttp(createConversationsRouter(service,{} as WorkbenchService,{port:3722,sessionToken:"fixture-token"}),3722);
 const url="http://localhost:3722/conversations/thread/collaboration/cancel-preview",headers={"X-Tuyan-Session":"fixture-token","Content-Type":"application/json"};
 assert.equal((await app.request(url,{method:"POST",body:"{}"})).status,401);
 assert.equal((await app.request(url,{method:"POST",headers:{...headers,Origin:"https://outside.example"},body:"{}"})).status,403);
 assert.equal(seen.length,0);
 assert.equal((await app.request(url,{method:"POST",headers,body:JSON.stringify({previewId:"own-preview"})})).status,200);
 assert.deepEqual(seen,[["thread",{previewId:"own-preview"}]]);
});

test("自然范围卡领取受同源令牌保护且保留操作与范围身份",async()=>{
 const seen:unknown[]=[];const service={claimCollaborationPreview:async(id:string,input:unknown)=>{seen.push([id,input]);return {claimed:true};}} as unknown as ConversationService;
 const app=withLocalHttp(createConversationsRouter(service,{} as WorkbenchService,{port:3722,sessionToken:"fixture-token"}),3722),url="http://localhost:3722/conversations/thread/collaboration/claim-preview",headers={"X-Tuyan-Session":"fixture-token","Content-Type":"application/json"};
 assert.equal((await app.request(url,{method:"POST",body:"{}"})).status,401);assert.equal((await app.request(url,{method:"POST",headers:{...headers,Origin:"https://outside.example"},body:"{}"})).status,403);assert.equal(seen.length,0);
 const input={previewId:"preview",operationId:"operation",expectedContractHash:"hash"};assert.equal((await app.request(url,{method:"POST",headers,body:JSON.stringify(input)})).status,200);assert.deepEqual(seen,[["thread",input]]);
});


test("新会话辅助任务列表在首发前只验证会话身份", async () => {
  const reads: unknown[] = [];
  const client = Object.assign(new EventEmitter(), {
    async request(method: string, params: { threadId: string; includeTurns: boolean }) {
      reads.push([method, params]);
      assert.equal(method, "thread/read");
      if (params.includeTurns) throw new Error("includeTurns is unavailable before first user message");
      if (params.threadId !== "fresh") throw new Error("会话不存在");
      return { thread: { id: params.threadId, cwd: "/tmp" } };
    },
    async dispose() {}
  });
  const service = new ConversationService(path.join(os.tmpdir(), randomUUID()), client as unknown as CodexConversationClient);
  const lists: string[] = [];
  const aux = { list: async (id: string) => { lists.push(id); return []; }, userRequest: async () => null };
  const app = withLocalHttp(createConversationsRouter(service, {} as WorkbenchService, { port: 3722, sessionToken: "fixture-token" }, aux as never), 3722);
  const get = (id: string) => app.request(`http://localhost:3722/conversations/${id}/aux-workers?turnId=`, { headers: { "X-Tuyan-Session": "fixture-token" } });
  try {
    const fresh = await get("fresh");
    assert.equal(fresh.status, 200);
    assert.deepEqual(await fresh.json(), { jobs: [], request: null });
    assert.equal((await get("unknown")).status, 400);
    assert.deepEqual(lists, ["fresh"]);
    assert.deepEqual(reads, ["fresh", "unknown"].map(threadId => ["thread/read", { threadId, includeTurns: false }]));
  } finally { await service.dispose(); }
});

test("辅助执行沿现有HTTP鉴权，仅从本人来源准备准确预览并核对项目归属", async () => {
  const calls: unknown[] = [];
  const source = {worker:"ark",input:"本人明确输入",mode:"receipt",sourceKey:"source-key",turnId:"turn"};
  const service = {read:async()=>({thread:{cwd:"/project"},link:{cwd:"/project",projectId:"project"},turns:[]})} as unknown as ConversationService;
  const aux = {status:async()=>[],userRequest:async(_thread:string,turn:string)=>turn==="turn"?source:null,prepare:async(...args:unknown[])=>{calls.push(args);return {runId:"fixture"};}};
  const workbench = {getProject:async()=>({id:"project",path:"/project"})} as unknown as WorkbenchService;
  const app = createConversationsRouter(service,workbench,{port:3722,sessionToken:"fixture-token"},aux as never);withLocalHttp(app,3722);
  const headers={"X-Tuyan-Session":"fixture-token","Content-Type":"application/json"};
  const url="http://localhost:3722/conversations/thread/aux-workers/prepare";
  assert.equal((await app.request(url,{method:"POST",body:"{}"})).status,401);
  assert.equal((await app.request(url,{method:"POST",body:"{}",headers:{...headers,Origin:"https://outside.example"}})).status,403);
  assert.equal((await app.request(url,{method:"POST",body:"{",headers})).status,400);
  assert.equal((await app.request(url,{method:"POST",body:JSON.stringify({turnId:"model-turn",worker:"ark",input:"model output"}),headers})).status,400);
  assert.equal(calls.length,0);
  assert.equal((await app.request(url,{method:"POST",body:JSON.stringify({turnId:"turn",worker:"deepseek",input:"substituted input"}),headers})).status,200);
  assert.deepEqual(calls,[["thread","project",{...source,nonSensitive:true},"source-key","receipt"]]);
});

test('会话文件图片响应与文本、真实失败原因分流',async()=>{
 const png=Buffer.alloc(700*1024);Buffer.from([137,80,78,71,13,10,26,10]).copy(png);
 const service={readFilePreview:async(_id:string,file:string)=>{if(file==='/image')return {image:png,mimeType:'image/png'};if(file==='/denied')throw Error('此文件路径不允许预览。');return {content:'# 正文',truncated:false};}} as unknown as ConversationService;
 const app=withLocalHttp(createConversationsRouter(service,{} as WorkbenchService,{port:3722,sessionToken:'fixture-token'}),3722);
 const get=(file:string)=>app.request(`http://localhost:3722/conversations/thread/file-preview?path=${file}`,{headers:{'X-Tuyan-Session':'fixture-token'}});
 const image=await get('/image');assert.equal(image.headers.get('Content-Type'),'image/png');assert.equal(image.headers.get('X-Content-Type-Options'),'nosniff');assert.equal((await image.arrayBuffer()).byteLength,png.length);
 assert.equal((await (await get('/text')).json()).content,'# 正文');assert.equal((await (await get('/denied')).json()).error,'此文件路径不允许预览。');
});
