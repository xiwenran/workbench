import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { KnowledgeLibrary } from "./knowledge-library.js";
import { KnowledgeSaveService, KnowledgeSaveError } from "./knowledge-save-service.js";
import { KnowledgeCurrentCapture, CURRENT_CAPTURE_SOURCES } from "./knowledge-current-capture.js";
import { KnowledgeCurrentReader } from "./knowledge-current-reader.js";
import { saveProjectTextContent } from "./project-content-store.js";
import { EchoSyncWriteService } from "./echo-sync-write-service.js";
import type { EchoMatrixAudit } from "./echo-matrix-audit.js";
import { reserveKnowledgeTargets } from "./knowledge-target-lock.js";

async function fixture() {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "echo-sync-write-20261013-")));
  const echo = path.join(temp, "echo"), app = path.join(temp, "app"), root = path.join(temp, "vault"), project = path.join(temp, "project");
  for (const relative of Object.keys(CURRENT_CAPTURE_SOURCES)) { const target = path.join(echo, relative); await fs.mkdir(path.dirname(target), { recursive: true }); await fs.copyFile(path.join(os.homedir(), "Echo", relative), target); }
  await fs.mkdir(path.join(echo, "config")); await fs.mkdir(path.join(echo, "docs"));
  const source = path.join(echo, "config/CLAUDE.md"); await fs.writeFile(source, "# 规则\n## 沟通原则\n规则要求\n## 其他\n保留\n");
  const map = path.join(echo, "docs/obsidian-sync-map.yml"); await fs.writeFile(map, "synthetic-map\n");
  await fs.mkdir(path.join(root, "规范"), { recursive: true }); await fs.mkdir(project);
  const targetPath = "规范/样本.md", target = path.join(root, targetPath);
  const before = '# 页\r\n区外前文\r\n<!-- sync:start section="communication" -->\r\n旧规则\r\n<!-- sync:end -->\r\n区外后文';
  await fs.writeFile(target, before);
  const library = new KnowledgeLibrary(app); const connection = { root, allowedDirectories: ["规范"], enabled: true, readonly: true as const }; await library.register(connection);
  const item = await saveProjectTextContent(project, { title: "人读稿", text: "面向本人整理的沟通说明", source: { threadId: "conversation", turnId: "turn" } });
  const capture = new KnowledgeCurrentCapture(app, echo), reader = new KnowledgeCurrentReader(library, app, echo);
  const saver = new KnowledgeSaveService(library, async () => ({ path: project }), Date.now, capture);
  const matrix: EchoMatrixAudit = { state: "attention", checkedRules: 1, coverage: "matrix-validation", issues: ["无关旧标题"], sources: [], routeConfig: { state: "passed", approvedArticles: 1, mappings: 1, zones: 1, targetVerification: "not_checked", issues: [], root, targets: [{ article: targetPath, zone: "communication", sourceFile: "config/CLAUDE.md", section: "沟通原则" }] } };
  const service = new EchoSyncWriteService(library, saver, reader, echo, async () => matrix);
  const routeId = (await service.routes()).routes[0]!.routeId;
  const input = { projectId: "p", contentId: item.id, routeId };
  return { temp, echo, app, root, project, target, targetPath, before, source, map, library, connection, item, capture, reader, saver, service, matrix, input };
}
const confirm = (p: { previewId: string; previewHash: string }) => ({ previewId: p.previewId, expectedPreviewHash: p.previewHash, confirmed: true });

test("固定映射非current区真实CLI、区外字节保持、备份、关系预览与双确认单次消费", async () => {
  const f = await fixture(); const p = await f.service.preview(f.input);
  assert.match(p.sourceContent, /规则要求/); assert.equal(p.draftContent, "面向本人整理的沟通说明"); assert.equal(p.draftSource?.threadId, "conversation");
  assert.equal(await fs.readFile(f.target, "utf8"), f.before); assert.match(p.diff, /旧规则/);
  assert.ok(p.content.startsWith('# 页\r\n区外前文\r\n')); assert.ok(p.content.endsWith('区外后文'));
  await assert.rejects(f.saver.confirm(confirm(p)), { code: "PREVIEW_OWNER_MISMATCH" });
  const results = await Promise.allSettled([f.service.confirm(confirm(p)), f.service.confirm(confirm(p))]); assert.equal(results.filter(value => value.status === "fulfilled").length, 1);
  assert.equal(await fs.readFile(f.target, "utf8"), p.content);
  const folder = (await fs.readdir(f.app)).find(name => name.startsWith("current-capture-"))!;
  assert.equal(await fs.readFile(path.join(f.app, folder, "backup-before.md"), "utf8"), f.before);
});
test("额外路径协议、未授权映射与无确认零写；空交集零目标读取", async () => {
  const f = await fixture();
  for (const extra of ["body", "zone", "protocol", "target", "sourceRoot"]) await assert.rejects(f.service.preview({ ...f.input, [extra]: "bad" }), { code: "SYNC_REQUEST_INVALID" });
  await assert.rejects(f.service.preview({ ...f.input, routeId: "bad" }), { code: "SYNC_ROUTE_UNAUTHORIZED" });
  const p = await f.service.preview(f.input); await assert.rejects(f.service.confirm({ ...confirm(p), confirmed: false }), { code: "CONFIRMATION_REQUIRED" });
  assert.equal(await fs.readFile(f.target, "utf8"), f.before);
  await fs.mkdir(path.join(f.root, "项目")); await f.library.register({ ...f.connection, allowedDirectories: ["项目"] });
  f.library.snapshotAppendTarget = async () => { throw new Error("不得读目标"); };
  assert.equal((await f.service.routes()).routes.length, 0); await assert.rejects(f.service.preview(f.input), { code: "SYNC_ROUTE_UNAUTHORIZED" });
});
test("source/map/draft/connection/target变化消费预览并拒绝写入", async () => {
  for (const mutation of ["source", "map", "draft", "connection", "target", "parent"] as const) {
    const f = await fixture(); const p = await f.service.preview(f.input);
    if (mutation === "source") await fs.appendFile(f.source, "changed");
    if (mutation === "map") await fs.appendFile(f.map, "changed");
    if (mutation === "draft") await fs.appendFile(f.item.path, "changed");
    if (mutation === "connection") await f.library.register({ ...f.connection, enabled: false });
    if (mutation === "target") await fs.appendFile(f.target, "changed");
    if (mutation === "parent") { await fs.rename(path.dirname(f.target), path.join(f.root, "原目录")); await fs.mkdir(path.dirname(f.target)); await fs.writeFile(f.target, f.before); }
    const before = await fs.readFile(f.target); await assert.rejects(f.service.confirm(confirm(p))); assert.deepEqual(await fs.readFile(f.target), before);
    await assert.rejects(f.service.confirm(confirm(p)), { code: "PREVIEW_UNAVAILABLE" });
  }
});
test("来源凭据路径、softlink、重复/相似/代码伪标题拒绝", async () => {
  const f = await fixture();
  for (const value of ["## 沟通原则扩展\n正文", "## 沟通原则\n一\n## 沟通原则\n二", "```md\n## 沟通原则\n```\n正文", "---\n## 沟通原则\n---\n正文"]) {
    await fs.writeFile(f.source, value); await assert.rejects(f.service.preview(f.input), { code: "SYNC_SECTION_INVALID" });
  }
  await assert.rejects(f.reader.ruleSource("config/.env", "沟通原则"), { code: "SYNC_SOURCE_INVALID" });
  await fs.rename(f.source, f.source + ".original"); await fs.symlink(f.source + ".original", f.source);
  await assert.rejects(f.service.preview(f.input), { code: "SYNC_SOURCE_INVALID" });
});
test("共享目标锁阻止不同保存器重叠写入并释放，publication专用原CLI入口", async () => {
  const f = await fixture(); const p = await f.service.preview(f.input); const release = reserveKnowledgeTargets([f.target])!;
  assert.equal(reserveKnowledgeTargets([f.target]), null);
  await assert.rejects(f.service.confirm(confirm(p)), { code: "TARGET_BUSY" }); release(); release();
  const q = await f.service.preview(f.input); await f.service.confirm(confirm(q));
  let unblock!: () => void, entered!: () => void;
  const gate = new Promise<void>(done => { unblock = done; }), writing = new Promise<void>(done => { entered = done; });
  class HoldingSaver extends KnowledgeSaveService {
    override async writeContent(handle: import("node:fs/promises").FileHandle, content: string) { entered(); await gate; return super.writeContent(handle, content); }
  }
  const other = new HoldingSaver(f.library, async () => ({ path: f.project }));
  const ordinary = { projectId: "p", contentId: f.item.id, targetPath: f.targetPath, operation: "append" };
  const a = await other.preview(ordinary), b = await f.saver.preview(ordinary);
  const saving = other.confirm(confirm(a)); await writing;
  await assert.rejects(f.saver.confirm(confirm(b)), { code: "TARGET_BUSY" }); unblock(); await saving;
  const original = Buffer.from("# 简介\n## 已发表\n旧记录\n## 其他\n保留\n");
  const pub = await f.capture.previewPublicationRecord(original, "新记录", "个人简介.md", "## 已发表");
  assert.match(pub.output.toString(), /新记录/); assert.match(pub.diff, /新记录/);
  await assert.rejects(f.capture.previewPublicationRecord(original, "x", "其他.md", "## 已发表"));
});
test("写入已发生但读回字节变化明确update_unverified且不能重试", async () => {
  const f = await fixture(); let calls = 0;
  class ChangedAfterWrite extends KnowledgeCurrentCapture {
    override async confirm(...args: Parameters<KnowledgeCurrentCapture["confirm"]>) { calls++; await super.confirm(...args); await fs.appendFile(f.target, "外部变化"); }
  }
  const saver = new KnowledgeSaveService(f.library, async () => ({ path: f.project }), Date.now, new ChangedAfterWrite(f.app, f.echo));
  const service = new EchoSyncWriteService(f.library, saver, f.reader, f.echo, async () => f.matrix);
  const p = await service.preview(f.input); await assert.rejects(service.confirm(confirm(p)), { stage: "update_unverified" });
  await assert.rejects(service.confirm(confirm(p)), { code: "PREVIEW_UNAVAILABLE" }); assert.equal(calls, 1);
});

test('显式维护来源与capture执行资源分离，未连接不回退作者目录', async () => {
  const f = await fixture(); const maintenance = path.join(f.temp, 'maintenance');
  await fs.mkdir(path.join(maintenance, 'config'), { recursive: true }); await fs.mkdir(path.join(maintenance, 'docs'));
  await fs.writeFile(path.join(maintenance, 'config/CLAUDE.md'), '# 规则\n## 沟通原则\n显式维护目录规则\n');
  await fs.writeFile(path.join(maintenance, 'docs/obsidian-sync-map.yml'), 'explicit-map');
  let configured = true;
  const provider = { root: async () => { if (!configured) throw new KnowledgeSaveError('尚未连接规则维护来源', 'MAINTENANCE_NOT_CONFIGURED', 403); return maintenance; }, audit: async () => { await provider.root(); return f.matrix; } };
  const reader = new KnowledgeCurrentReader(f.library, f.app, f.echo, undefined, undefined, provider.root);
  const service = new EchoSyncWriteService(f.library, f.saver, reader, f.echo, async () => f.matrix, provider);
  const preview = await service.preview(f.input); assert.match(preview.sourceContent, /显式维护目录规则/); assert.doesNotMatch(preview.sourceContent, /规则要求/);
  await fs.appendFile(path.join(maintenance, 'config/CLAUDE.md'), '外部变化');
  await assert.rejects(service.confirm(confirm(preview)), { code: 'SYNC_SOURCE_CHANGED' });
  configured = false; assert.match((await service.routes()).reason, /尚未连接/);
  await assert.rejects(service.preview(f.input), { code: 'MAINTENANCE_NOT_CONFIGURED' });
});
