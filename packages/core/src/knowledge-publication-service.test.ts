import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { KnowledgeLibrary } from "./knowledge-library.js";
import { KnowledgeCurrentCapture, CURRENT_CAPTURE_SOURCES, type CurrentCaptureCase } from "./knowledge-current-capture.js";
import { KnowledgePublicationService } from "./knowledge-publication-service.js";
import { KnowledgeMaintenanceError, KnowledgeMaintenanceMover } from "./knowledge-maintenance-io.js";

const bio = "# 个人简介\r\n前文\r\n## 发布记录\r\n已有记录\r\n## 其它\r\n最后原文";
const article = Buffer.from("\uFEFF# 原文章\r\n包含中文和独立换行\r\n末尾没有换行");
async function fixture() {
  const base = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "knowledge-maintenance-20261013-publication-")), root = path.join(base, "vault"), appData = path.join(base, "app"), echo = path.join(base, "echo");
  for (const directory of ["分享/草稿", "分享/已发布", "关于我"]) await fs.mkdir(path.join(root, directory), { recursive: true });
  const source = path.join(root, "分享/草稿/原文章.md"), target = path.join(root, "分享/已发布/原文章.md"), bioPath = path.join(root, "关于我/个人简介.md"); await fs.writeFile(source, article); await fs.writeFile(bioPath, bio);
  for (const relative of Object.keys(CURRENT_CAPTURE_SOURCES)) { const file = path.join(echo, relative); await fs.mkdir(path.dirname(file), { recursive: true }); await fs.copyFile(path.join(os.homedir(), "Echo", relative), file); }
  const library = new KnowledgeLibrary(appData), connection = { root, allowedDirectories: ["分享", "关于我"], enabled: true, readonly: true as const }; await library.register(connection);
  const capture = new KnowledgeCurrentCapture(appData, echo); let version = "fixture-v1";
  const service = new KnowledgePublicationService(library, appData, capture, new KnowledgeMaintenanceMover(), async () => version);
  const prepare = async () => { const i = await service.inspect(); return service.preview({ inspectId: i.inspectId, sourceId: i.sources[0]!.id, sectionId: i.sections.find(section => section.title === "## 发布记录")!.id, date: "2026-10-13", title: "真实原文测试", platform: "合成平台" }); };
  return { base, root, appData, echo, source, target, bioPath, library, connection, service, capture, prepare, version: () => { version = "fixture-v2"; } };
}
const confirm = (p: { previewId: string; previewHash: string }) => ({ previewId: p.previewId, expectedPreviewHash: p.previewHash, confirmed: true });

test("publication 使用真实article-publish章节协议，确认前零目标写，全文移动+原文备份+双确认一次", async () => {
  const f = await fixture(), p = await f.prepare(); assert.equal(p.changes.length, 2); assert.equal(p.changes[0]!.sourcePath, "分享/草稿/原文章.md"); assert.equal(p.changes[0]!.path, "分享/已发布/原文章.md"); assert.equal(p.changes[1]!.section, "## 发布记录"); assert.equal(p.changes[1]!.before, bio); assert.match(p.changes[1]!.after, /- 2026-10-13《真实原文测试》- \[合成平台\]/);
  assert.deepEqual(await fs.readFile(f.source), article); assert.equal(await fs.readFile(f.bioPath, "utf8"), bio); await assert.rejects(fs.lstat(f.target), { code: "ENOENT" });
  const directory = (await fs.readdir(f.appData)).find(name => name.startsWith("current-capture-"))!; const protocol = JSON.parse(await fs.readFile(path.join(f.appData, directory, "protocol.json"), "utf8")); assert.equal(protocol.route_id, "article-publish"); assert.equal(protocol.template_id, "article-publish"); assert.equal(protocol.operation, "append"); assert.equal(protocol.allowed_anchor, "## 发布记录");
  await assert.rejects(f.service.confirm({ ...confirm(p), confirmed: false })); assert.deepEqual(await fs.readFile(f.source), article);
  const [a, b] = await Promise.allSettled([f.service.confirm(confirm(p)), f.service.confirm(confirm(p))]); assert.equal(a.status, "fulfilled"); assert.equal(b.status, "rejected");
  const result = (a as PromiseFulfilledResult<Awaited<ReturnType<typeof f.service.confirm>>>).value; assert.equal(result.status, "saved"); await assert.rejects(fs.lstat(f.source), { code: "ENOENT" }); assert.deepEqual(await fs.readFile(f.target), article); assert.equal(await fs.readFile(f.bioPath, "utf8"), p.changes[1]!.after); assert.deepEqual(await fs.readFile(result.backupPaths[0]!), article); assert.equal(await fs.readFile(result.backupPaths[1]!, "utf8"), bio);
});

test("publication 权限缺项零正文读，未知对象/重复/围栏章节、目标碰撞和路径注入拒绝", async () => {
  const f = await fixture(); await f.library.register({ ...f.connection, allowedDirectories: ["分享/草稿"] }); let reads = 0; const snapshot = f.library.snapshotAppendTarget.bind(f.library); f.library.snapshotAppendTarget = async (...args) => { reads++; return snapshot(...args); }; await assert.rejects(f.service.inspect(), error => error instanceof KnowledgeMaintenanceError && error.missingPaths!.includes("关于我/个人简介.md")); assert.equal(reads, 0);
  const g = await fixture(); await fs.writeFile(g.bioPath, "# 简介\n## 相同\n内容\n## 相同\n其它\n```md\n## 假章节\n```\n## 真实\n"); const i = await g.service.inspect(); assert.ok(!i.sections.some(section => section.title === "## 相同" || section.title === "## 假章节"));
  await assert.rejects(g.service.preview({ inspectId: i.inspectId, sourceId: "../outside", sectionId: i.sections[0]!.id, date: "2026-10-13", title: "样本", platform: "合成" })); await assert.rejects(g.service.inspect({ root: "/other" }));
  const h = await fixture(); await fs.writeFile(h.target, "已有文件"); await assert.rejects(h.prepare(), /目标已存在/); assert.deepEqual(await fs.readFile(h.source), article); assert.equal(await fs.readFile(h.target, "utf8"), "已有文件");
});

test("publication 源/个人简介/父root/连接/版本变化拒绝，双确认不重试", async () => {
  for (const change of ["source", "bio", "parent", "root", "connection", "version", "protocol"] as const) {
    const f = await fixture(), p = await f.prepare();
    if (change === "source") await fs.appendFile(f.source, "新正文"); if (change === "bio") await fs.appendFile(f.bioPath, "变化");
    if (change === "parent") { await fs.rename(path.dirname(f.target), path.dirname(f.target) + "-original"); await fs.mkdir(path.dirname(f.target)); }
    if (change === "root") { await fs.rename(f.root, f.root + "-original"); for (const directory of ["分享/草稿", "分享/已发布", "关于我"]) await fs.mkdir(path.join(f.root, directory), { recursive: true }); await fs.writeFile(f.source, article); await fs.writeFile(f.bioPath, bio); }
    if (change === "connection") await f.library.register({ ...f.connection, enabled: false }); if (change === "version") f.version();
    if (change === "protocol") { const directory = (await fs.readdir(f.appData)).find(name => name.startsWith("current-capture-"))!; await fs.appendFile(path.join(f.appData, directory, "protocol.json"), "changed"); }
    const beforeSource = await fs.readFile(f.source), beforeBio = await fs.readFile(f.bioPath); await assert.rejects(f.service.confirm(confirm(p))); assert.deepEqual(await fs.readFile(f.source), beforeSource); assert.deepEqual(await fs.readFile(f.bioPath), beforeBio); await assert.rejects(fs.lstat(f.target), { code: "ENOENT" }); await assert.rejects(f.service.confirm(confirm(p)), /已消费/);
  }
});

test("publication 移动完成后发布记录失败：诚实partial列变动/未核验与备份，源不回滚", async () => {
  const f = await fixture(); let calls = 0;
  class FailedCapture extends KnowledgeCurrentCapture { override async confirm(_value: CurrentCaptureCase, _parent: string, guard: () => Promise<void>) { calls++; await guard(); throw new Error("fixture: publication record write failed"); } }
  const service = new KnowledgePublicationService(f.library, f.appData, new FailedCapture(f.appData, f.echo), new KnowledgeMaintenanceMover(), async () => "fixture"), i = await service.inspect();
  const p = await service.preview({ inspectId: i.inspectId, sourceId: i.sources[0]!.id, sectionId: i.sections.find(section => section.title === "## 发布记录")!.id, date: "2026-10-13", title: "合成资料", platform: "合成平台" });
  await assert.rejects(service.confirm(confirm(p)), asyncError => { assert.ok(asyncError instanceof KnowledgeMaintenanceError); assert.equal(asyncError.result!.status, "partial"); assert.deepEqual(asyncError.result!.changed, ["分享/草稿/原文章.md", "分享/已发布/原文章.md"]); assert.deepEqual(asyncError.result!.unverified, ["关于我/个人简介.md"]); assert.equal(asyncError.result!.backupPaths.length, 2); return true; });
  await assert.rejects(fs.lstat(f.source), { code: "ENOENT" }); assert.deepEqual(await fs.readFile(f.target), article); assert.equal(await fs.readFile(f.bioPath, "utf8"), bio); await assert.rejects(service.confirm(confirm(p)), /已消费/); assert.equal(calls, 1);
});

test("publication 发布记录完成期间归档文章变化：最终事务不能冒称saved，新内容保持", async () => {
  const f = await fixture(); class ChangedMovedArticle extends KnowledgeCurrentCapture { override async confirm(value: CurrentCaptureCase, parent: string, guard: () => Promise<void>, identity?: { dev: number; ino: number }) { await super.confirm(value, parent, guard, identity); await fs.appendFile(f.target, "并发新内容"); } }
  const service = new KnowledgePublicationService(f.library, f.appData, new ChangedMovedArticle(f.appData, f.echo), new KnowledgeMaintenanceMover(), async () => "fixture"), i = await service.inspect();
  const p = await service.preview({ inspectId: i.inspectId, sourceId: i.sources[0]!.id, sectionId: i.sections.find(section => section.title === "## 发布记录")!.id, date: "2026-10-13", title: "合成终验", platform: "合成平台" });
  await assert.rejects(service.confirm(confirm(p)), error => { assert.ok(error instanceof KnowledgeMaintenanceError); assert.equal(error.result!.status, "partial"); assert.ok(error.result!.unverified.includes("分享/已发布/原文章.md")); assert.ok(!error.result!.changed.includes("分享/已发布/原文章.md")); return true; });
  assert.deepEqual(await fs.readFile(f.target), Buffer.concat([article, Buffer.from("并发新内容")])); assert.equal(await fs.readFile(f.bioPath, "utf8"), p.changes[1]!.after); await assert.rejects(service.confirm(confirm(p)), /已消费/);
});
