import { withLocalHttp } from "../test-http.js";
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { KnowledgeLibrary } from "../../../packages/core/src/knowledge-library.js";
import { EchoPipelineReviewService } from "../../../packages/core/src/echo-pipeline-review.js";
import { KnowledgeReaderStore } from "../../../packages/core/src/knowledge-reader-store.js";
import { createKnowledgeRouter } from "./knowledge.js";
test('pipeline HTTP 仅接受来源标识与宿主票据，拒绝模型正文或确认字段', async () => {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'pipeline-http-'))), appData = path.join(base, 'app'), vault = path.join(base, 'vault'), project = path.join(base, 'project'); await fs.mkdir(path.join(vault, '允许'), { recursive: true }); await fs.mkdir(project);
  const library = new KnowledgeLibrary(appData); await library.register({ root: vault, allowedDirectories: ['允许'], enabled: true, readonly: true }); const connection = (await library.status()).connection!;
  const review = new EchoPipelineReviewService(appData, library, new KnowledgeReaderStore(library, appData), async () => ({ projectId: 'p', projectPath: project, result: { command: 'usage-artifacts', writes: false, libraryId: connection.id, authorizationRevision: connection.authorizationRevision, activationNonce: connection.activationNonce, sources: [], generatedDocuments: [{ kind: 'usage', markdown: '# 实际成品', layer: 'project', onlyCreate: true, suggestedRelativePath: '成品.md' }] } }));
  const app = createKnowledgeRouter(library, { port: 1234, sessionToken: 'fixture' }, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, review); withLocalHttp(app, 1234);
  const headers = { cookie: 'tuyan_session_1234=fixture', 'content-type': 'application/json' }, source = { threadId: 't', turnId: 'turn', itemId: 'i' };
  const post = (action: string, body: unknown) => app.request(`http://localhost/knowledge/pipeline/${action}`, { method: 'POST', headers, body: JSON.stringify(body) });
  assert.equal((await app.request('http://localhost/knowledge/pipeline/preview', { method: 'POST', body: '{}' })).status, 401);
  assert.equal((await post('preview', { ...source, confirmed: true, markdown: '伪造正文' })).status, 400);
  const preview = await post('preview', source); assert.equal(preview.status, 200); const value = await preview.json();
  assert.equal((await post('draft', { reviewId: value.id, confirmed: true })).status, 400);
  assert.equal((await post('draft', { reviewId: value.id })).status, 200); assert.equal((await fs.readdir(path.join(project, 'content/items'))).length, 2);
});
import { KnowledgeWorkflowRules } from "../../../packages/core/src/knowledge-workflow-rules.js";
import { KnowledgeInitializer, KnowledgeInitializerError } from "../../../packages/core/src/knowledge-initializer.js";
import { KnowledgeLintService } from "../../../packages/core/src/knowledge-lint-service.js";
import { KnowledgeSaveService } from "../../../packages/core/src/knowledge-save-service.js";
import { saveProjectTextContent } from "../../../packages/core/src/project-content-store.js";
import { createHash } from "node:crypto";
import { KnowledgeIngestService } from "../../../packages/core/src/knowledge-ingest-service.js";
import { KnowledgeIntakeError, type KnowledgeIntakeService } from "../../../packages/core/src/knowledge-intake-service.js";
import type { CodexThread, ConversationLink } from "../../../packages/core/src/conversation-types.js";
import { KnowledgeCurrentCapture, CURRENT_CAPTURE_SOURCES } from "../../../packages/core/src/knowledge-current-capture.js";
import { KnowledgeCurrentReader } from "../../../packages/core/src/knowledge-current-reader.js";
import { EchoSyncWriteService } from "../../../packages/core/src/echo-sync-write-service.js";

test('随包资源失效在路由入口拒绝依赖操作，巡检不会先读取知识页', async () => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'echo-unavailable-gate-')));
  const library = new KnowledgeLibrary(temp); let calls = 0;
  const lint = new KnowledgeLintService(library); lint.run = async () => { calls++; throw new Error('不应执行'); };
  const app = createKnowledgeRouter(library, { port: 1234, sessionToken: 'fixture' }, undefined, undefined, lint, undefined, undefined, undefined, undefined, { available: false, reason: '资源校验未通过' });
  withLocalHttp(app, 1234); const headers = { cookie: 'tuyan_session_1234=fixture', 'content-type': 'application/json' };
  assert.equal((await app.request('http://localhost/knowledge/lint', { method: 'POST', body: '{}' })).status, 401);
  for (const action of ['lint', 'save/preview', 'save/confirm', 'sync/preview', 'ingest/start']) {
    const response = await app.request(`http://localhost/knowledge/${action}`, { method: 'POST', headers, body: '{}' });
    assert.equal(response.status, 503); assert.equal((await response.json()).code, 'ECHO_RUNTIME_UNAVAILABLE');
  }
  assert.equal(calls, 0);
  assert.equal((await app.request('http://localhost/knowledge/status', { headers })).status, 200);
});

test("同步HTTP会话gate与严格宿主参数、原CLI命名区保存、普通入口不能消费", async () => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "echo-sync-write-20261013-http-")));
  const echo = path.join(temp, "echo"), appData = path.join(temp, "app"), root = path.join(temp, "vault"), project = path.join(temp, "project");
  for (const relative of Object.keys(CURRENT_CAPTURE_SOURCES)) { const target = path.join(echo, relative); await fs.mkdir(path.dirname(target), { recursive: true }); await fs.copyFile(path.join(os.homedir(), "Echo", relative), target); }
  await fs.mkdir(path.join(echo, "config")); await fs.mkdir(path.join(echo, "docs")); await fs.writeFile(path.join(echo, "config/CLAUDE.md"), "## 规则\n来源\n"); await fs.writeFile(path.join(echo, "docs/obsidian-sync-map.yml"), "fixture\n");
  await fs.mkdir(path.join(root, "规范"), { recursive: true }); await fs.mkdir(project);
  const target = path.join(root, "规范/页.md"), before = '<!-- sync:start section="rules" -->\n旧\n<!-- sync:end -->\n外文'; await fs.writeFile(target, before);
  const library = new KnowledgeLibrary(appData); await library.register({ root, allowedDirectories: ["规范"], enabled: true, readonly: true });
  const item = await saveProjectTextContent(project, { title: "稿", text: "人读稿" });
  const saver = new KnowledgeSaveService(library, async () => ({ path: project }), Date.now, new KnowledgeCurrentCapture(appData, echo));
  const sync = new EchoSyncWriteService(library, saver, new KnowledgeCurrentReader(library, appData, echo), echo, async () => ({ state: "attention", checkedRules: 0, coverage: "matrix-validation", issues: [], sources: [], routeConfig: { state: "passed", approvedArticles: 1, mappings: 1, zones: 1, targetVerification: "not_checked", issues: [], root, targets: [{ article: "规范/页.md", zone: "rules", sourceFile: "config/CLAUDE.md", section: "规则" }] } }));
  const app = createKnowledgeRouter(library, { port: 1234, sessionToken: "fixture" }, undefined, undefined, undefined, saver, undefined, undefined, sync);
  withLocalHttp(app, 1234);
  const headers = { cookie: "tuyan_session_1234=fixture", "content-type": "application/json" };
  const post = (action: string, body: unknown) => app.request(`http://localhost/knowledge/${action}`, { method: "POST", headers, body: JSON.stringify(body) });
  assert.equal((await app.request("http://localhost/knowledge/sync/routes")).status, 401);
  assert.equal((await app.request("http://localhost/knowledge/sync/routes?zone=bad", { headers })).status, 400);
  const routes = await (await app.request("http://localhost/knowledge/sync/routes", { headers })).json(); const input = { projectId: "p", contentId: item.id, routeId: routes.routes[0].routeId };
  assert.equal((await post("sync/preview", { ...input, zone: "rules" })).status, 400);
  const response = await post("sync/preview", input); assert.equal(response.status, 200); const preview = await response.json();
  const confirmation = { previewId: preview.previewId, expectedPreviewHash: preview.previewHash, confirmed: true };
  assert.equal((await post("save/confirm", confirmation)).status, 403);
  assert.equal(await fs.readFile(target, "utf8"), before);
  assert.equal((await post("sync/confirm", { ...confirmation, confirmed: false })).status, 400);
  assert.equal((await post("sync/confirm", confirmation)).status, 200);
  assert.equal((await post("sync/confirm", confirmation)).status, 409);
  assert.equal(await fs.readFile(target, "utf8"), preview.content);
});

test("章节追加真实 HTTP 授权读取、唯一章节、完整预览、显式确认与拒绝重复", async () => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "echo-section-update-20261013-http-")));
  const root = path.join(temp, "vault"), project = path.join(temp, "project"), appData = path.join(temp, "app"), echo = path.join(temp, "echo");
  await fs.mkdir(path.join(root, "项目/样本"), { recursive: true }); await fs.mkdir(project);
  for (const relative of Object.keys(CURRENT_CAPTURE_SOURCES)) { const target = path.join(echo, relative); await fs.mkdir(path.dirname(target), { recursive: true }); await fs.copyFile(path.join(os.homedir(), "Echo", relative), target); }
  const targetPath = "项目/样本/踩坑记录.md", target = path.join(root, targetPath); const before = "# 记录\n## 工具\n旧\n## 后文\n尾文"; await fs.writeFile(target, before);
  const library = new KnowledgeLibrary(appData); await library.register({ root, allowedDirectories: ["项目/样本"], enabled: true, readonly: true });
  const item = await saveProjectTextContent(project, { title: "合成踩坑", text: "新经验" });
  const saver = new KnowledgeSaveService(library, async () => ({ path: project }), Date.now, new KnowledgeCurrentCapture(appData, echo));
  const app = createKnowledgeRouter(library, { port: 1234, sessionToken: "fixture" }, undefined, undefined, undefined, saver);
  withLocalHttp(app, 1234);
  const headers = { cookie: "tuyan_session_1234=fixture", "content-type": "application/json" };
  const getSections = (captureType: string, targetPath: string, extra = "") => app.request(`http://localhost/knowledge/save/sections?captureType=${captureType}&targetPath=${encodeURIComponent(targetPath)}${extra}`, { headers });
  assert.equal((await app.request("http://localhost/knowledge/save/sections?captureType=pitfall&targetPath=项目/样本/踩坑记录.md")).status, 401);
  assert.equal((await getSections("standard", "规范/内容系统总规范.md")).status, 403);
  assert.equal((await getSections("pitfall", targetPath, "&protocol=bad")).status, 400);
  assert.deepEqual((await (await getSections("pitfall", targetPath)).json()).anchors, ["# 记录", "## 工具", "## 后文"]);
  const post = (action: string, body: unknown) => app.request(`http://localhost/knowledge/save/${action}`, { method: "POST", headers, body: JSON.stringify(body) });
  const input = { projectId: "p", contentId: item.id, targetPath, operation: "section_append", captureType: "pitfall", anchor: "## 工具" };
  assert.equal((await post("preview", { ...input, anchor: "伪章节" })).status, 409);
  assert.equal((await post("preview", { ...input, protocol: {} })).status, 400);
  const response = await post("preview", input); assert.equal(response.status, 200); const p = await response.json();
  assert.equal(p.content, "# 记录\n## 工具\n旧\n\n新经验\n## 后文\n尾文"); assert.equal(await fs.readFile(target, "utf8"), before);
  const confirm = { previewId: p.previewId, expectedPreviewHash: p.previewHash, confirmed: true };
  assert.equal((await post("confirm", { ...confirm, confirmed: false })).status, 400);
  assert.equal((await post("confirm", confirm)).status, 200); assert.equal(await fs.readFile(target, "utf8"), p.content);
  assert.equal((await post("confirm", confirm)).status, 409);
});

test("current 实际HTTP沿原保存路由：鉴权、严格字段、预览零目标写入和原CLI确认", async () => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "current-save-http-")));
  const root = path.join(temp, "vault"); const project = path.join(temp, "project"); const appData = path.join(temp, "app"); const echo = path.join(temp, "echo");
  await fs.mkdir(path.join(root, "allowed"), { recursive: true }); await fs.mkdir(project);
  for (const relative of Object.keys(CURRENT_CAPTURE_SOURCES)) { const target = path.join(echo, relative); await fs.mkdir(path.dirname(target), { recursive: true }); await fs.copyFile(path.join(os.homedir(), "Echo", relative), target); }
  const target = path.join(root, "allowed/page.md"); const before = '# page\n<!-- sync:start section="current" -->\n旧\n<!-- sync:end -->\n尾文'; await fs.writeFile(target, before);
  const library = new KnowledgeLibrary(appData); await library.register({ root, allowedDirectories: ["allowed"], enabled: true, readonly: true });
  const item = await saveProjectTextContent(project, { title: "current HTTP fixture", text: "新状态\n下一步" });
  const saver = new KnowledgeSaveService(library, async () => ({ path: project }), Date.now, new KnowledgeCurrentCapture(appData, echo));
  const app = createKnowledgeRouter(library, { port: 1234, sessionToken: "fixture" }, undefined, undefined, undefined, saver);
  withLocalHttp(app, 1234);
  const headers: Record<string, string> = { cookie: "tuyan_session_1234=fixture", "content-type": "application/json" };
  const request = (action: string, body: unknown, h = headers) => app.request(`http://localhost:1234/knowledge/save/${action}`, { method: "POST", headers: h, body: JSON.stringify(body) });
  const input = { projectId: "fixture", contentId: item.id, targetPath: "allowed/page.md", operation: "replace_zone" };
  assert.equal((await request("preview", input, {})).status, 401); assert.equal((await request("preview", input, { ...headers, origin: "https://other.example" })).status, 403);
  for (const field of ["content", "selector", "sourceRoot", "backupPath", "protocol"]) assert.equal((await request("preview", { ...input, [field]: "injected" })).status, 400);
  assert.equal((await request("preview", { ...input, targetPath: "../outside.md" })).status, 403);
  const response = await request("preview", input); assert.equal(response.status, 200); const p = await response.json();
  assert.equal(p.operation, "replace_zone"); assert.equal(p.originalContent, before); assert.equal(await fs.readFile(target, "utf8"), before);
  const confirm = { previewId: p.previewId, expectedPreviewHash: p.previewHash, confirmed: true };
  assert.equal((await request("confirm", { ...confirm, confirmed: false })).status, 400);
  const saved = await request("confirm", confirm); assert.equal(saved.status, 200); assert.equal((await saved.json()).operation, "replace_zone"); assert.equal(await fs.readFile(target, "utf8"), p.content);
  assert.equal((await request("confirm", confirm)).status, 409);
});

test("资料收件路由沿本机会话鉴权、严格引用字段与显式保存确认，客户端不能传草稿正文", async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-intake-api-"));
  const calls: Array<{ method: string; input: unknown }> = [];
  const intake = Object.fromEntries(["snapshot", "start", "review", "save", "list", "get"].map(method => [method, async (input: unknown) => {
    calls.push({ method, input });
    if (method === "save" && (input as { confirmed?: unknown }).confirmed !== true) throw new KnowledgeIntakeError("保存需要明确确认", "CONFIRMATION_REQUIRED");
    return { id: "run-1", method };
  }])) as unknown as KnowledgeIntakeService;
  const app = createKnowledgeRouter(new KnowledgeLibrary(path.join(base, "app")), { port: 1234, sessionToken: "fixture" }, undefined, undefined, undefined, undefined, undefined, intake);
  withLocalHttp(app, 1234);
  const headers = { cookie: "tuyan_session_1234=fixture", "content-type": "application/json" };
  const request = (action: string, input: unknown, extra = {}, suffix = "") => app.request(`http://localhost/knowledge/intake/${action}${suffix}`, { method: "POST", headers: { ...headers, ...extra }, body: JSON.stringify(input) });
  const snapshot = { projectId: "p", sourceText: "用户资料", sourceUrl: null, intent: "本地草稿", requestFeishuSuggestion: false, referencePaths: [] };
  assert.equal((await app.request("http://localhost/knowledge/intake/snapshot", { method: "POST", body: "{}" })).status, 401);
  assert.equal((await request("snapshot", snapshot, { origin: "https://other.test" })).status, 403);
  assert.equal((await request("snapshot", { ...snapshot, root: "/other" })).status, 400);
  assert.equal((await request("snapshot", snapshot, {}, "?path=/other")).status, 400);
  const response = await request("snapshot", snapshot); assert.equal(response.status, 200); assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(calls.at(-1), { method: "snapshot", input: snapshot });
  assert.equal((await request("start", { projectId: "p", runId: "run-1", cwd: base })).status, 200);
  assert.equal((await request("review", { projectId: "p", runId: "run-1", threadId: "t", text: "伪造AI报告" })).status, 400);
  assert.equal((await request("review", { projectId: "p", runId: "run-1", threadId: "t" })).status, 200);
  const save = { projectId: "p", runId: "run-1", expectedReviewHash: "a".repeat(64), confirmed: true };
  assert.equal((await request("save", { ...save, draftMarkdown: "替换宿主草稿" })).status, 400);
  assert.equal((await request("save", { ...save, confirmed: false })).status, 400);
  assert.equal((await request("save", save)).status, 200);
  assert.deepEqual(calls.at(-1), { method: "save", input: save });
  assert.equal((await app.request("http://localhost/knowledge/intake/list?projectId=p&root=/other", { headers })).status, 400);
  assert.equal((await app.request("http://localhost/knowledge/intake/list?projectId=p", { headers })).status, 200);
  assert.equal((await app.request("http://localhost/knowledge/intake/run?projectId=p&runId=run-1", { headers })).status, 200);
  assert.deepEqual(calls.at(-1), { method: "get", input: { projectId: "p", runId: "run-1" } });
});

test("沉淀API鉴权、字段限制与真实隔离逐条确认/结果重开", async () => {
  const base=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),"tuyan-ingest-api-")));const root=path.join(base,"vault");const project=path.join(base,"project");
  await fs.mkdir(path.join(root,"notes"),{recursive:true});await fs.mkdir(project);await fs.writeFile(path.join(root,"notes/inbox.md"),"- [x] 实际条目\n测试资料\n- [ ] 不选\n不应注入\n");
  const library=new KnowledgeLibrary(path.join(base,"app"));await library.register({root,allowedDirectories:["notes"],readonly:true,enabled:true});const resolver=async()=>({path:project});const saver=new KnowledgeSaveService(library,resolver);
  let text="";const ingest=new KnowledgeIngestService(library,saver,resolver,{startPreparation:async()=>({thread:{id:"t"} as CodexThread,link:{threadId:"t",cwd:project,createdAt:"fixture"} as ConversationLink}),readFinalMessage:async()=>({threadId:"t",turnId:"turn",itemId:"final",text})});
  const app=createKnowledgeRouter(library,{port:1234,sessionToken:"fixture"},undefined,undefined,undefined,saver,ingest);
  withLocalHttp(app, 1234);const headers={cookie:"tuyan_session_1234=fixture","content-type":"application/json"};
  const request=(action:string,body:unknown,extra={},suffix="")=>app.request(`http://localhost/knowledge/ingest/${action}${suffix}`,{method:"POST",headers:{...headers,...extra},body:JSON.stringify(body)});
  assert.equal((await app.request("http://localhost/knowledge/ingest/snapshot",{method:"POST",body:"{}"})).status,401);assert.equal((await request("snapshot",{}, {origin:"https://other.test"})).status,403);
  const input={projectId:"p",inboxPath:"notes/inbox.md",referencePaths:[]};assert.equal((await request("snapshot",input,{},"?root=/other")).status,400);assert.equal((await request("snapshot",{...input,text:"伪造"})).status,400);
  const r=await request("snapshot",input);assert.equal(r.status,200);const run=await r.json();await request("start",{projectId:"p",runId:run.id,cwd:project});
  text=JSON.stringify({runId:run.id,inboxSha256:run.inboxSha256,decisions:[{entryId:run.entries[0].id,decision:"create",targetPath:"notes/new.md",newContent:"# 实际保存",linkToPath:"",mocPath:null,reason:"长期参考"}]});
  assert.equal((await request("review",{projectId:"p",runId:run.id,threadId:"t",text})).status,400);assert.equal((await request("review",{projectId:"p",runId:run.id,threadId:"t"})).status,200);
  const item={projectId:"p",runId:run.id,entryId:run.entries[0].id};const p=await(await request("preview",item)).json();assert.equal((await request("confirm",{...item,previewId:p.previewId,expectedPreviewHash:p.previewHash,confirmed:false})).status,400);
  assert.equal((await app.request("http://localhost/knowledge/save/confirm",{method:"POST",headers,body:JSON.stringify({previewId:p.previewId,expectedPreviewHash:p.previewHash,confirmed:true})})).status,403);
  const confirmation={...item,previewId:p.previewId,expectedPreviewHash:p.previewHash,confirmed:true};assert.equal((await request("confirm",confirmation)).status,200);assert.equal((await request("confirm",confirmation)).status,409);
  const saved=await(await app.request(`http://localhost/knowledge/ingest/run?projectId=p&runId=${run.id}`,{headers})).json();assert.equal(saved.state,"completed");assert.equal((await(await app.request("http://localhost/knowledge/ingest/list?projectId=p",{headers})).json()).length,1);assert.match(await fs.readFile(path.join(root,"notes/new.md"),"utf8"),/实际保存/);
  const markInput = { projectId: "p", runId: run.id };
  assert.equal((await app.request("http://localhost/knowledge/ingest/inbox-confirm", { method: "POST", body: "{}" })).status, 401);
  assert.equal((await request("inbox-preview", markInput, { origin: "https://other.test" })).status, 403);
  assert.equal((await request("inbox-preview", { ...markInput, target: "/outside" })).status, 400);
  const markPreview = await (await request("inbox-preview", markInput)).json();
  const markConfirm = { ...markInput, previewId: markPreview.previewId, expectedPreviewHash: markPreview.previewHash, confirmed: true };
  assert.equal((await request("inbox-confirm", { ...markConfirm, confirmed: false })).status, 400);
  assert.equal((await request("inbox-confirm", markConfirm)).status, 200);
  assert.equal((await request("inbox-confirm", markConfirm)).status, 409);
  assert.match(await fs.readFile(path.join(root, "notes/inbox.md"), "utf8"), /✅ 已 ingest → \[\[notes\/new\]\]/);
});

test("MOC API 本机会话防护、真实源校验及独立预览确认", async () => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-moc-api-"))); const root = path.join(temp, "vault");
  await fs.mkdir(path.join(root, "项目", "样本"), { recursive: true });
  const library = new KnowledgeLibrary(path.join(temp, "app")); await library.register({ root, allowedDirectories: ["项目/样本"], enabled: true, readonly: true });
  const source = "# 已有真实知识页\n"; await fs.writeFile(path.join(root, "项目/样本/页.md"), source); await fs.writeFile(path.join(root, "项目/样本/MOC.md"), "# 导航\n");
  const saver = new KnowledgeSaveService(library, async () => { throw new Error("MOC 不读会话草稿"); });
  const app = createKnowledgeRouter(library, { port: 1234, sessionToken: "fixture" }, undefined, undefined, undefined, saver);
  withLocalHttp(app, 1234);
  const headers = { cookie: "tuyan_session_1234=fixture", "content-type": "application/json" };
  const input = { sourcePath: "项目/样本/页.md", expectedSourceSha: createHash("sha256").update(source).digest("hex"), mocPath: "项目/样本/MOC.md" };
  const req = (operation: string, body: unknown, extra = {}, suffix = "") => app.request(`http://localhost/knowledge/moc/${operation}${suffix}`, { method: "POST", headers: { ...headers, ...extra }, body: JSON.stringify(body) });
  assert.equal((await app.request("http://localhost/knowledge/moc/preview", { method: "POST", body: JSON.stringify(input) })).status, 401);
  assert.equal((await req("preview", input, { origin: "https://other.example" })).status, 403);
  assert.equal((await req("preview", input, {}, "?root=/other")).status, 400);
  assert.equal((await req("preview", { ...input, text: "任意正文" })).status, 400);
  const response = await req("preview", input); assert.equal(response.status, 200); const preview = await response.json();
  assert.equal(preview.sourcePath, input.sourcePath); assert.equal(await fs.readFile(path.join(root, input.mocPath), "utf8"), "# 导航\n");
  const confirmation = { previewId: preview.previewId, expectedPreviewHash: preview.previewHash, confirmed: true };
  assert.equal((await req("confirm", { ...confirmation, confirmed: false })).status, 400);
  assert.equal((await req("confirm", confirmation)).status, 200); assert.equal((await req("confirm", confirmation)).status, 409);
  assert.equal((await (await req("preview", input)).json()).status, "already_linked");
});

test("新页保存API鉴权、来源与字段限制；预览零目标写入、单次确认只创建隔离页", async () => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-save-api-")));
  const root = path.join(temp, "vault"); const project = path.join(temp, "project");
  await fs.mkdir(path.join(root, "项目", "样本"), { recursive: true }); await fs.mkdir(project);
  const library = new KnowledgeLibrary(path.join(temp, "app"));
  await library.register({ root, allowedDirectories: ["项目/样本"], enabled: true, readonly: true });
  const item = await saveProjectTextContent(project, { title: "API合成草稿", text: "# 合成正文\nAPI_READBACK_END" });
  const saver = new KnowledgeSaveService(library, async () => ({ path: project }));
  const app = createKnowledgeRouter(library, { port: 1234, sessionToken: "fixture" }, undefined, undefined, undefined, saver);
  withLocalHttp(app, 1234);
  const headers = { cookie: "tuyan_session_1234=fixture", "content-type": "application/json" };
  const input = { projectId: "fixture", contentId: item.id, targetPath: "项目/样本/API页.md", operation: "create_only" };
  const req = (operation: string, body: unknown, extra = {}, suffix = "") => app.request(`http://localhost/knowledge/save/${operation}${suffix}`, { method: "POST", headers: { ...headers, ...extra }, body: JSON.stringify(body) });
  assert.equal((await app.request("http://localhost/knowledge/save/preview", { method: "POST", body: JSON.stringify(input) })).status, 401);
  assert.equal((await req("preview", input, { origin: "https://other.example" })).status, 403);
  assert.equal((await app.request("http://localhost/knowledge/save/confirm", { headers })).status, 404);
  assert.equal((await req("preview", { ...input, content: "替换" })).status, 400);
  assert.equal((await req("preview", input, {}, "?root=/arbitrary")).status, 400);
  const response = await req("preview", input); assert.equal(response.status, 200); assert.equal(response.headers.get("cache-control"), "no-store");
  const preview = await response.json(); assert.deepEqual(await fs.readdir(path.join(root, "项目", "样本")), []);
  const confirm = { previewId: preview.previewId, expectedPreviewHash: preview.previewHash, confirmed: true };
  assert.equal((await req("confirm", confirm, { origin: "https://other.example" })).status, 403);
  assert.equal((await req("confirm", { ...confirm, targetPath: "其他.md" })).status, 400);
  assert.equal((await req("confirm", { ...confirm, confirmed: false })).status, 400);
  const savedResponse = await req("confirm", confirm); assert.equal(savedResponse.status, 200);
  const saved = await savedResponse.json(); assert.equal(saved.status, "saved"); assert.equal(saved.content, preview.content);
  assert.equal(await fs.readFile(saved.target, "utf8"), preview.content);
  assert.equal((await req("confirm", confirm)).status, 409);
  assert.equal((await library.status()).connection!.readonly, true);
  const appendResponse = await req("preview", { ...input, operation: "append" }); assert.equal(appendResponse.status, 200);
  const appendPreview = await appendResponse.json(); assert.equal(appendPreview.originalContent, saved.content);
  const appended = await req("confirm", { previewId: appendPreview.previewId, expectedPreviewHash: appendPreview.previewHash, confirmed: true });
  assert.equal(appended.status, 200); assert.equal((await appended.json()).operation, "append");
  assert.equal(await fs.readFile(saved.target, "utf8"), appendPreview.content);
  const staleResponse = await req("preview", { ...input, operation: "append" }); const stale = await staleResponse.json();
  await fs.appendFile(saved.target, "外部追加");
  const refused = await req("confirm", { previewId: stale.previewId, expectedPreviewHash: stale.previewHash, confirmed: true });
  assert.equal(refused.status, 409); const failure = await refused.json(); assert.equal(failure.stage, "not_written"); assert.equal(failure.target, saved.target);
});

test("知识库API复用cookie鉴权，跨来源拒绝，真实tmp注册/搜索/读取/取消", async () => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-knowledge-router-")));
  const root = path.join(temp, "vault"); await fs.mkdir(path.join(root, "方案"), { recursive: true });
  await fs.writeFile(path.join(root, "方案", "例.md"), "# 正文\n知识样本");
  const app = new Hono(); app.route("/api", createKnowledgeRouter(new KnowledgeLibrary(path.join(temp, "appData")), { port: 1234, sessionToken: "sample-session" }));
  withLocalHttp(app, 1234);
  const headers = { cookie: "tuyan_session_1234=sample-session", "content-type": "application/json" };
  const req = (route: string, method = "GET", body?: unknown, extra = {}) => app.request(`http://localhost/api/knowledge/${route}`, { method, headers: { ...headers, ...extra }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  assert.equal((await app.request("http://localhost/api/knowledge/status")).status, 401);
  assert.equal((await req("status", "GET", undefined, { origin: "https://other.example" })).status, 403);
  assert.equal((await req("read?path=方案/例.md")).status, 403);
  assert.equal((await req("status")).headers.get("cache-control"), "no-store");
  const connection = { root, allowedDirectories: ["方案"], enabled: true, readonly: true };
  assert.equal((await req("register", "PUT", { ...connection, arbitrary: true })).status, 400);
  const register = await req("register", "PUT", connection); assert.equal(register.status, 200); assert.equal((await register.json()).connection.readonly, true);
  assert.equal((await req("list?directory=方案")).status, 200);
  const search = await req("search?q=知识"); assert.equal((await search.json()).results[0].path, "方案/例.md");
  const read = await req("read?path=方案/例.md"); assert.match((await read.json()).content, /知识样本/);
  assert.equal((await req("read?path=../例.md")).status, 403);
  assert.equal((await req("list")).status, 400);
  const remove = await req("remove", "DELETE"); assert.equal(remove.status, 200); assert.equal((await remove.json()).configured, false);
  assert.equal((await req("status")).status, 200);
});

test("只读巡检仅显式 POST、继承本地鉴权，拒绝自定义范围，错误码如实返回", async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-lint-router-"));
  const library = new KnowledgeLibrary(path.join(temp, "app")); let calls = 0; let failure: Error | undefined;
  const lint = { run: async () => { calls++; if (failure) throw failure; return { scope: ["允许"], documentsRead: 2, truncated: true }; } } as unknown as KnowledgeLintService;
  const app = createKnowledgeRouter(library, { port: 1234, sessionToken: "fixture" }, undefined, undefined, lint);
  withLocalHttp(app, 1234);
  const headers = { cookie: "tuyan_session_1234=fixture", "content-type": "application/json" };
  const req = (body: unknown, extra = {}, suffix = "") => app.request(`http://localhost/knowledge/lint${suffix}`, { method: "POST", headers: { ...headers, ...extra }, body: JSON.stringify(body) });
  assert.equal((await app.request("http://localhost/knowledge/lint", { method: "POST", body: "{}" })).status, 401);
  assert.equal((await req({}, { origin: "https://other.example" })).status, 403);
  assert.equal((await app.request("http://localhost/knowledge/lint", { headers })).status, 404);
  for (const body of [null, [], { root: "/vault" }, { directory: "allowed" }]) assert.equal((await req(body)).status, 400);
  assert.equal((await req({}, {}, "?directory=extra")).status, 400); assert.equal(calls, 0);
  const response = await req({}); assert.equal(response.status, 200); assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { scope: ["允许"], documentsRead: 2, truncated: true }); assert.equal(calls, 1);
  failure = new (await import("../../../packages/core/src/knowledge-library.js")).KnowledgeLibraryError("未找到 Python 3.10+", "PYTHON_MISSING", 500);
  assert.deepEqual(await (await req({})).json(), { error: "未找到 Python 3.10+", code: "PYTHON_MISSING" });
});

test("新库接口分开预览和创建、严格字段与鉴权、冲突和部分创建返回实际清单", async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-init-router-"));
  const calls: unknown[] = []; let failure: Error | undefined;
  const initializer = {
    plan: async (input: unknown) => { calls.push(["plan", input]); return { target: "/fixture/new", directories: [], files: [], previewHash: "a".repeat(64), sourceHash: "b".repeat(64) }; },
    create: async (input: unknown) => { calls.push(["create", input]); if (failure) throw failure; return { target: "/fixture/new", createdDirectories: [], createdFiles: ["README.md"] }; }
  } as unknown as KnowledgeInitializer;
  const app = createKnowledgeRouter(new KnowledgeLibrary(path.join(temp, "app")), { port: 1234, sessionToken: "fixture" }, new KnowledgeWorkflowRules(path.join(temp, "skills")), initializer);
  withLocalHttp(app, 1234);
  const headers = { cookie: "tuyan_session_1234=fixture", "content-type": "application/json" };
  const req = (operation: string, body: unknown, extra = {}) => app.request(`http://localhost/knowledge/initialize/${operation}`, { method: "POST", headers: { ...headers, ...extra }, body: JSON.stringify(body) });
  const planInput = { parentDirectory: "/fixture", name: "new" }; const createInput = { ...planInput, expectedPreviewHash: "a".repeat(64) };
  assert.equal((await app.request("http://localhost/knowledge/initialize/create", { method: "POST", body: JSON.stringify(createInput) })).status, 401);
  assert.equal((await req("create", createInput, { origin: "https://other.example" })).status, 403); assert.equal(calls.length, 0);
  for (const body of [null, [], { ...planInput, path: "/arbitrary" }, { ...planInput, name: false }, { ...planInput, expectedPreviewHash: "a".repeat(64) }]) assert.equal((await req("plan", body)).status, 400);
  for (const body of [planInput, { ...createInput, expectedPreviewHash: "wrong" }, { ...createInput, arbitrary: true }]) assert.equal((await req("create", body)).status, 400);
  assert.equal(calls.length, 0);
  assert.equal((await req("plan", planInput)).status, 200); assert.deepEqual(calls, [["plan", planInput]]);
  assert.equal((await req("create", createInput)).status, 200); assert.deepEqual(calls.at(-1), ["create", createInput]);
  failure = new KnowledgeInitializerError("预览已变化", "PREVIEW_CHANGED"); assert.equal((await req("create", createInput)).status, 409);
  failure = new KnowledgeInitializerError("目标已存在", "TARGET_EXISTS"); assert.equal((await req("create", createInput)).status, 409);
  failure = new KnowledgeInitializerError("部分创建", "CREATE_FAILED", ["/fixture/new/README.md"], "/fixture/new");
  const partial = await req("create", createInput); assert.equal(partial.status, 500);
  assert.deepEqual(await partial.json(), { error: "部分创建", code: "CREATE_FAILED", partialCreatedPaths: ["/fixture/new/README.md"], target: "/fixture/new" });
  assert.equal((await app.request("http://localhost/knowledge/initialize/create", { headers })).status, 404);
});

test("真实新库API在隔离目录先零写入预览再创建，清单匹配且不自动登记连接", async () => {
  const parentDirectory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-init-api-roundtrip-")));
  const sourcePath = path.join(parentDirectory, "SKILL.md");
  const source = ["## 目录结构", "", "```", ...["想法库", "选题库", "来源资料", "关于我", "项目/{项目名}", "方案", "复盘", "分享", "认知", "决策", "操作", "_templates"].map((directory) => `${directory}/ → 基础目录`), "```", "",
    "## Step 1：识别记录类型", "| standard-doc | 文档 | plan | `规范` |", "", "### 2a — Frontmatter", "```yaml", "---", "title: <标题>", "date: <日期>", "type: <类型>", "project: <项目>", "tags: []", "status: draft", "---", "```", "",
    "### 2b — 正文（按类型）", "**project-update**：", "```markdown", "## 本次更新内容", "<内容>", "## 技术决策", "<决策>", "## 下一步计划", "<计划>", "```", "", "**project-pitfall**（追加格式）：", "未授权正文样例"].join("\n");
  await fs.writeFile(sourcePath, source);
  const library = new KnowledgeLibrary(path.join(parentDirectory, "app"));
  const app = createKnowledgeRouter(library, { port: 1234, sessionToken: "fixture" }, new KnowledgeWorkflowRules(path.join(parentDirectory, "skills")), new KnowledgeInitializer(sourcePath));
  withLocalHttp(app, 1234);
  const headers = { cookie: "tuyan_session_1234=fixture", "content-type": "application/json" };
  const input = { parentDirectory, name: "隔离基础库" };
  const req = (operation: string, body: unknown) => app.request(`http://localhost/knowledge/initialize/${operation}`, { method: "POST", headers, body: JSON.stringify(body) });
  const before = await fs.readdir(parentDirectory);
  const previewResponse = await req("plan", input); assert.equal(previewResponse.status, 200);
  const plan = await previewResponse.json(); assert.deepEqual(await fs.readdir(parentDirectory), before);
  assert.equal(plan.target, path.join(parentDirectory, input.name)); assert.ok(plan.files.length > 0);
  const resultResponse = await req("create", { ...input, expectedPreviewHash: plan.previewHash }); assert.equal(resultResponse.status, 200);
  const result = await resultResponse.json();
  assert.deepEqual(result.createdFiles, plan.files.map((file: { path: string }) => file.path));
  assert.deepEqual(result.createdDirectories, plan.directories);
  for (const file of plan.files) {
    const actual = await fs.readFile(path.join(plan.target, file.path), "utf8"); assert.equal(actual, file.content);
    assert.doesNotMatch(actual, /未授权正文样例|\/Users\//);
  }
  assert.equal((await library.status()).configured, false);
  assert.equal((await req("create", { ...input, expectedPreviewHash: plan.previewHash })).status, 409);
  assert.equal(await fs.readFile(sourcePath, "utf8"), source);
});

test("规则来源接口鉴权、固定id懒读、缺失逐项展示，知识库未连接仍可查看规则", async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-rule-router-"));
  const skillRoot = path.join(temp, "skills"); const source = path.join(skillRoot, "obsidian-capture", "SKILL.md");
  await fs.mkdir(path.dirname(source), { recursive: true }); await fs.writeFile(source, "---\nname: fixture\n---\n仅隔离规则正文");
  const app = createKnowledgeRouter(new KnowledgeLibrary(path.join(temp, "appData")), { port: 1234, sessionToken: "fixture" }, new KnowledgeWorkflowRules(skillRoot));
  withLocalHttp(app, 1234);
  const headers = { cookie: "tuyan_session_1234=fixture" };
  const req = (route: string, extra = {}) => app.request(`http://localhost/knowledge/${route}`, { headers: { ...headers, ...extra } });
  assert.equal((await app.request("http://localhost/knowledge/workflow-rules")).status, 401);
  assert.equal((await req("workflow-rules", { origin: "https://other.example" })).status, 403);
  assert.equal((await req("status").then((response) => response.json())).configured, false);
  const listing = await req("workflow-rules"); assert.equal(listing.headers.get("cache-control"), "no-store");
  const metadata = await listing.json(); assert.equal(metadata.rules.length, 5); assert.equal(metadata.rules[0].readable, true);
  assert.equal(JSON.stringify(metadata).includes("仅隔离规则正文"), false);
  assert.equal((await req("workflow-rules/obsidian-capture").then((response) => response.json())).content, "---\nname: fixture\n---\n仅隔离规则正文");
  assert.equal((await req("workflow-rules/unknown")).status, 400);
  assert.equal((await req("workflow-rules/obsidian-capture?path=/arbitrary/SKILL.md")).status, 400);
  assert.equal((await req("workflow-rules?path=/arbitrary/SKILL.md")).status, 400);
  assert.equal((await req("workflow-rules/obsidian-wiki")).status, 404);
  assert.equal((await app.request("http://localhost/knowledge/workflow-rules/obsidian-capture", { method: "PUT", headers })).status, 404);
  assert.equal(await fs.readFile(source, "utf8"), "---\nname: fixture\n---\n仅隔离规则正文");
});


test('阅读目录分页路由传递排序游标与连接身份并保留会话门禁', async () => {
 const temp=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'directory-route-')));const library=new KnowledgeLibrary(temp);
 let received:unknown; library.listPage=async(directory,input)=>{received=[directory,input];return {entries:[],scanned:0,total:0,nextCursor:null};};
 const app=createKnowledgeRouter(library,{port:1234,sessionToken:'fixture'});withLocalHttp(app,1234);
 const headers={cookie:'tuyan_session_1234=fixture'};
 assert.equal((await app.request('http://localhost/knowledge/directory?directory=.&order=name')).status,401);
 const response=await app.request('http://localhost/knowledge/directory?directory=.&order=modified&cursor=next&activationNonce=A',{headers});
 assert.equal(response.status,200);assert.deepEqual(received,['.',{order:'modified',cursor:'next',activationNonce:'A'}]);
 assert.equal((await app.request('http://localhost/knowledge/directory?directory=.&order=name&order=modified',{headers})).status,400);
 assert.equal((await app.request('http://localhost/knowledge/directory?directory=.&order=name&root=outside',{headers})).status,400);
});


test('全局排序通过真实 HTTP 在服务重开与端口变化后保留，保存失败如实返回', async () => {
  const { serve } = await import('@hono/node-server');
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'knowledge-global-sort-')));
  const start = async (appData: string) => {
    const options = { port: 0, sessionToken: 'fixture' };
    const app = createKnowledgeRouter(new KnowledgeLibrary(appData), options, undefined, undefined, undefined, undefined, undefined, undefined, undefined, { available: false });
    const server = await new Promise<ReturnType<typeof serve>>(resolve => {
      const instance = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }, info => { options.port = info.port; resolve(instance); });
    });
    const url = `http://127.0.0.1:${options.port}/knowledge/sort-preference`;
    const headers = { 'x-tuyan-session': 'fixture', 'content-type': 'application/json', origin: `http://127.0.0.1:${options.port}` };
    return { url, request: (method = 'GET', input?: unknown) => fetch(url, { method, headers, ...(input === undefined ? {} : { body: JSON.stringify(input) }) }), close: () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) };
  };
  const first = await start(path.join(temp, 'app'));
  let second: Awaited<ReturnType<typeof start>> | undefined, failed: Awaited<ReturnType<typeof start>> | undefined;
  try {
    assert.equal((await fetch(first.url)).status, 401);
    assert.deepEqual(await (await first.request()).json(), { order: 'name' });
    assert.equal((await first.request('PUT', { order: ['modified'] })).status, 400);
    assert.equal((await first.request('PUT', { order: 'modified', libraryId: 'forbidden' })).status, 400);
    assert.deepEqual(await (await first.request('PUT', { order: 'modified' })).json(), { order: 'modified' });
    // 新服务、同 appData、不同端口：没有浏览器 origin 存储参与。
    second = await start(path.join(temp, 'app'));
    assert.notEqual(second.url, first.url);
    await first.close();
    assert.deepEqual(await (await second.request()).json(), { order: 'modified' });
    await fs.mkdir(path.join(temp, 'failed', 'knowledge-sort-preference.json'), { recursive: true });
    failed = await start(path.join(temp, 'failed'));
    const response = await failed.request('PUT', { order: 'modified' });
    assert.equal(response.status, 500); assert.equal((await response.json()).code, 'CONFIG_INVALID');
    assert.deepEqual(await fs.readdir(path.join(temp, 'app')), ['knowledge-sort-preference.json']);
  } finally {
    // 关闭只结束本测试创建的 HTTP 监听，不清理文件。
    if (!second) await first.close();
    await second?.close(); await failed?.close();
  }
});

test('附件HTTP从当前知识页预览到明确确认，新建副本并关联，拒绝无会话与额外参数', async () => {
  const { KnowledgeAttachmentService } = await import('../../../packages/core/src/knowledge-attachments.js');
  const { KnowledgeReaderStore } = await import('../../../packages/core/src/knowledge-reader-store.js');
  const { KnowledgePageEditor } = await import('../../../packages/core/src/knowledge-page-editor.js');
  const temp=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'attachment-http-'))), root=path.join(temp,'vault'), project=path.join(temp,'project'), appData=path.join(temp,'app');
  await fs.mkdir(path.join(root,'notes/assets'),{recursive:true});await fs.mkdir(project);await fs.writeFile(path.join(project,'资料.txt'),'HTTP资料');await fs.writeFile(path.join(root,'notes/页.md'),'# 页\n');
  const library=new KnowledgeLibrary(appData);await library.register({root,allowedDirectories:['notes'],enabled:true,readonly:true});
  const reader=new KnowledgeReaderStore(library,appData), editor=new KnowledgePageEditor(library,reader,appData,'/usr/bin/python3');
  const attachments=new KnowledgeAttachmentService(library,reader,editor,async()=>({path:project}),'/usr/bin/python3',appData);
  const app=createKnowledgeRouter(library,{port:1234,sessionToken:'fixture'},undefined,undefined,undefined,undefined,undefined,undefined,undefined,undefined,reader,editor,undefined,undefined,attachments);withLocalHttp(app,1234);
  const headers={cookie:'tuyan_session_1234=fixture','content-type':'application/json'};const post=(action:string,input:unknown)=>app.request(`http://localhost/knowledge/attachments/${action}`,{method:'POST',headers,body:JSON.stringify(input)});
  assert.equal((await app.request('http://localhost/knowledge/attachments/browse',{method:'POST',body:'{}'})).status,401);
  assert.equal((await post('browse?extra=true',{})).status,400);
  assert.equal((await post('browse',{projectId:'p',sourceDirectory:'.',directory:'notes/assets'})).status,200);
  const doc=await reader.snapshot('notes/页.md');const response=await post('preview',{projectId:'p',sourcePath:'资料.txt',directory:'notes/assets',pagePath:'notes/页.md',expectedPageSha256:doc.document.sha256,expectedDocumentId:doc.state.documentId,expectedLibraryId:doc.state.libraryId});assert.equal(response.status,200);const preview=await response.json();
  assert.equal((await post('confirm',{previewId:preview.previewId,expectedPreviewHash:preview.previewHash,confirmed:false})).status,409);
  assert.equal(await fs.readFile(path.join(root,'notes/页.md'),'utf8'),'# 页\n');
  const result=await post('confirm',{previewId:preview.previewId,expectedPreviewHash:preview.previewHash,confirmed:true});assert.equal(result.status,200);assert.equal((await result.json()).status,'saved');
  assert.equal(await fs.readFile(path.join(root,'notes/assets/资料.txt'),'utf8'),'HTTP资料');assert.equal(await fs.readFile(path.join(root,'notes/页.md'),'utf8'),preview.content);
});

test('附件下载HTTP真实PDF与Docx从项目复制关联到渲染链接，再同源读回匹配字节',async()=>{
 const {KnowledgeAttachmentService}=await import('../../../packages/core/src/knowledge-attachments.js');const {KnowledgeReaderStore}=await import('../../../packages/core/src/knowledge-reader-store.js');const {KnowledgePageEditor}=await import('../../../packages/core/src/knowledge-page-editor.js');const {renderKnowledgeMarkdown}=await import('../../../web/src/lib/knowledge-renderer.js');const {parseHTML}=await import('linkedom');const {default:JSZip}=await import('jszip');
 const temp=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'attachment-download-'))),root=path.join(temp,'vault'),project=path.join(temp,'project'),appData=path.join(temp,'app');await fs.mkdir(path.join(root,'notes/assets'),{recursive:true});await fs.mkdir(project);await fs.writeFile(path.join(root,'notes/页.md'),'# 知识页\n');
 const objects=['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Kids [3 0 R] /Count 1 >>','<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>'];let pdf='%PDF-1.4\n';const offsets=[0];for(let i=0;i<objects.length;i++){offsets.push(Buffer.byteLength(pdf));pdf+=`${i+1} 0 obj\n${objects[i]}\nendobj\n`;}const xref=Buffer.byteLength(pdf);pdf+=`xref\n0 4\n0000000000 65535 f \n${offsets.slice(1).map(n=>String(n).padStart(10,'0')+' 00000 n \n').join('')}trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
 const zip=new JSZip();zip.file('[Content_Types].xml','<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');zip.file('_rels/.rels','<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');zip.file('word/document.xml','<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Fixture document</w:t></w:r></w:p></w:body></w:document>');
 const files:[string,Buffer,string][]=[['报告.pdf',Buffer.from(pdf),'application/pdf'],['说明.docx',await zip.generateAsync({type:'nodebuffer'}),'application/vnd.openxmlformats-officedocument.wordprocessingml.document']];
 const library=new KnowledgeLibrary(appData);await library.register({root,allowedDirectories:['notes'],enabled:true,readonly:true});const reader=new KnowledgeReaderStore(library,appData),editor=new KnowledgePageEditor(library,reader,appData,'/usr/bin/python3'),attachments=new KnowledgeAttachmentService(library,reader,editor,async()=>({path:project}),'/usr/bin/python3',appData);const app=createKnowledgeRouter(library,{port:1234,sessionToken:'fixture'},undefined,undefined,undefined,undefined,undefined,undefined,undefined,undefined,reader,editor,undefined,undefined,attachments);withLocalHttp(app,1234);const headers={cookie:'tuyan_session_1234=fixture'};
 for(const [name,bytes,mime]of files){await fs.writeFile(path.join(project,name),bytes);const before=await reader.snapshot('notes/页.md');const preview=await attachments.preview({projectId:'p',sourcePath:name,directory:'notes/assets',pagePath:before.document.path,expectedPageSha256:before.document.sha256,expectedDocumentId:before.state.documentId,expectedLibraryId:before.state.libraryId});assert.equal((await attachments.confirm({previewId:preview.previewId,expectedPreviewHash:preview.previewHash,confirmed:true})).status,'saved');const after=await reader.snapshot('notes/页.md');const rendered=renderKnowledgeMarkdown(after.document.content,after.document.path,after.scopeKey);const dom=parseHTML(rendered.html);const link=[...dom.document.querySelectorAll('a')].find(a=>a.textContent===name)!;assert.ok(link.hasAttribute('download'));assert.equal(link.hasAttribute('data-knowledge-path'),false);const url=link.getAttribute('href')!.replace('/api/knowledge/','/knowledge/');const res=await app.request('http://localhost'+url,{headers});assert.equal(res.status,200);assert.equal(res.headers.get('content-type'),mime);assert.match(res.headers.get('content-disposition')!,/^attachment;/);assert.match(res.headers.get('content-disposition')!,/filename\*=UTF-8/);assert.equal(res.headers.get('x-content-type-options'),'nosniff');assert.deepEqual(Buffer.from(await res.arrayBuffer()),bytes);assert.equal((await app.request('http://localhost'+url)).status,401);assert.equal((await app.request('http://localhost'+url,{headers:{...headers,origin:'https://evil.example'}})).status,403);}
 const snapshot=await reader.snapshot('notes/页.md');const get=(rel:string,scope=snapshot.scopeKey)=>app.request(`http://localhost/knowledge/attachments/download?path=${encodeURIComponent(rel)}&scope=${scope}`,{headers});assert.equal((await get('../outside.pdf')).status,400);assert.equal((await get('notes/页.md')).status,403);assert.equal((await get('notes/assets/报告.pdf','wrong-scope')).status,403);await fs.symlink('报告.pdf',path.join(root,'notes/assets/link.pdf'));assert.equal((await get('notes/assets/link.pdf')).status,403);await fs.link(path.join(root,'notes/assets/报告.pdf'),path.join(root,'notes/assets/hard.pdf'));assert.equal((await get('notes/assets/hard.pdf')).status,403);await library.remove();assert.equal((await get('notes/assets/说明.docx')).status,403);
});

// 已有来源 status 承载类型核对，不新增写入入口。
test('来源维护状态返回类型候选及当前运行镜像差异', async () => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'capture-maintenance-route-')));
  const captureTypes = { state: 'needs_review', reason: '说明书需同步', sourceSha256: { 'scripts/obsidian_capture/types.yml': 'a'.repeat(64) }, runtimeSha256: {}, runtimeDifferences: ['scripts/obsidian_capture/types.yml'], codeVersion: 'known', issues: ['运行包保持旧版本'], rendererSha256: 'b'.repeat(64) };
  const maintenance = { status: async () => ({ configured: true, root: '/fixture/source', reason: '已连接' }), captureTypes: async () => captureTypes } as unknown as import('../../../packages/core/src/echo-maintenance-source.js').EchoMaintenanceSource;
  const app = createKnowledgeRouter(new KnowledgeLibrary(temp), { port: 1234, sessionToken: 'fixture' }, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, maintenance);
  withLocalHttp(app, 1234);
  const response = await app.request('http://localhost/knowledge/maintenance-source/status', { headers: { cookie: 'tuyan_session_1234=fixture' } });
  assert.equal(response.status, 200); assert.deepEqual((await response.json()).captureTypes, captureTypes);
});
