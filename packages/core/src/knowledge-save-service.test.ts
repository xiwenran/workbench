import assert from "node:assert/strict";
import test from "node:test";
import fs, { type FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { KnowledgeLibrary, type KnowledgeConnection } from "./knowledge-library.js";
import { saveProjectTextContent } from "./project-content-store.js";
import { KnowledgeSaveService, KnowledgeSaveError, KNOWLEDGE_SAVE_TTL_MS } from "./knowledge-save-service.js";
import { KnowledgeCurrentCapture, CURRENT_CAPTURE_SOURCES, type CurrentCaptureCase } from "./knowledge-current-capture.js";

async function currentFixture(prefix?: string) {
  const f = await fixture(prefix); const echo = path.join(f.temp, "echo");
  for (const relative of Object.keys(CURRENT_CAPTURE_SOURCES)) { const target = path.join(echo, relative); await fs.mkdir(path.dirname(target), { recursive: true }); await fs.copyFile(path.join(os.homedir(), "Echo", relative), target); }
  const file = path.join(f.root, f.input.targetPath);
  const before = '# 页\r\n区外前文\r\n<!-- sync:start section="current" -->\r\n旧状态\r\n<!-- sync:end -->\r\n区外后文无末换行';
  await fs.writeFile(file, before);
  const runner = new KnowledgeCurrentCapture(f.appData, echo); let now = 1000;
  const service = new KnowledgeSaveService(f.library, f.resolver, () => now, runner);
  const input = { ...f.input, operation: "replace_zone" as const };
  return { ...f, file, before, echo, runner, service, input, expire: () => { now += KNOWLEDGE_SAVE_TTL_MS; } };
}

test("current 保存使用原 CLI、完整预览与确认读回，单次消费和目标锁保留", async () => {
  const f = await currentFixture(); const oldIdentity = await fs.stat(f.file);
  const preview = await f.service.preview(f.input);
  assert.equal(preview.operation, "replace_zone"); assert.equal(preview.originalContent, f.before); assert.equal(preview.originalSha256, createHash("sha256").update(f.before).digest("hex"));
  assert.equal(await fs.readFile(f.file, "utf8"), f.before); assert.match(preview.diff, /-旧状态/); assert.match(preview.content, /^# 页\r\n区外前文\r\n/); assert.ok(preview.content.endsWith("区外后文无末换行"));
  const result = await f.service.confirm(confirmation(preview)); assert.equal(result.operation, "replace_zone"); assert.equal(result.content, preview.content); assert.equal(await fs.readFile(f.file, "utf8"), preview.content);
  assert.notEqual((await fs.stat(f.file)).ino, oldIdentity.ino);
  await assert.rejects(f.service.confirm(confirmation(preview)), code("PREVIEW_UNAVAILABLE"));
  const cases = (await fs.readdir(f.appData)).filter(name => name.startsWith("current-capture-")); assert.equal(cases.length, 1);
  assert.equal(await fs.readFile(path.join(f.appData, cases[0]!, "backup-before.md"), "utf8"), f.before);
});

test("current 确认拒绝源稿/连接/原页/来源副本变化、过期和额外字段；目标未写", async () => {
  for (const mutation of ["draft", "connection", "target", "source", "protocol", "expired"] as const) {
    const f = await currentFixture(); const p = await f.service.preview(f.input);
    if (mutation === "draft") await fs.appendFile(f.item.path, "changed");
    if (mutation === "connection") await f.library.register({ ...f.connection, enabled: false });
    if (mutation === "target") await fs.appendFile(f.file, "changed");
    if (mutation === "source") await fs.appendFile(path.join(f.echo, "scripts/obsidian_capture/types.yml"), "changed");
    if (mutation === "protocol") { const folder = (await fs.readdir(f.appData)).find(name => name.startsWith("current-capture-"))!; await fs.appendFile(path.join(f.appData, folder, "protocol.json"), "changed"); }
    if (mutation === "expired") f.expire();
    const before = await fs.readFile(f.file); await assert.rejects(f.service.confirm(confirmation(p))); assert.deepEqual(await fs.readFile(f.file), before);
    await assert.rejects(f.service.confirm(confirmation(p)), code("PREVIEW_UNAVAILABLE"));
  }
  const f = await currentFixture(); await assert.rejects(f.service.preview({ ...f.input, selector: "other" }), code("INVALID_SAVE_REQUEST"));
  for (const targetPath of ["../outside.md", "其他/页.md", "项目/样本/missing.md"]) await assert.rejects(f.service.preview({ ...f.input, targetPath }));
  const outside = path.join(f.temp, "outside.md"); await fs.writeFile(outside, f.before); await fs.symlink(outside, path.join(f.root, "项目/样本/link.md"));
  await assert.rejects(f.service.preview({ ...f.input, targetPath: "项目/样本/link.md" }));
  await fs.link(outside, path.join(f.root, "项目/样本/hard.md")); await assert.rejects(f.service.preview({ ...f.input, targetPath: "项目/样本/hard.md" }));
  assert.equal(await fs.readFile(outside, "utf8"), f.before);
});

test("current 实际 CLI 拒绝后标记 update_unverified，重复确认不再调用", async () => {
  const f = await currentFixture(); let calls = 0;
  class ConcurrentChangeFixture extends KnowledgeCurrentCapture {
    override async confirm(value: CurrentCaptureCase, parent: string, guard: () => Promise<void>) {
      calls++;
      return super.confirm(value, parent, async () => { await guard(); await fs.appendFile(f.file, "fixture 外部并发修改"); });
    }
  }
  const service = new KnowledgeSaveService(f.library, f.resolver, Date.now, new ConcurrentChangeFixture(f.appData, f.echo));
  const p = await service.preview(f.input);
  await assert.rejects(service.confirm(confirmation(p)), error => error instanceof KnowledgeSaveError && error.stage === "update_unverified");
  assert.equal(await fs.readFile(f.file, "utf8"), f.before + "fixture 外部并发修改");
  await assert.rejects(service.confirm(confirmation(p)), code("PREVIEW_UNAVAILABLE")); assert.equal(calls, 1);
  const folder = (await fs.readdir(f.appData)).find(name => name.startsWith("current-capture-"))!;
  assert.equal(await fs.readFile(path.join(f.appData, folder, "backup-before.md"), "utf8"), f.before);
});

test("current 预览32容量包含异步占位，已满不生成镜像；同目标确认互斥", async () => {
  const f = await currentFixture(); let release!: () => void; let entered!: () => void; let generated = 0;
  const gate = new Promise<void>(resolve => { release = resolve; }); const ready = new Promise<void>(resolve => { entered = resolve; });
  class PreviewGate extends KnowledgeCurrentCapture {
    override async preview(original: Buffer, content: string, name: string) { generated++; entered(); await gate; return super.preview(original, content, name); }
  }
  const service = new KnowledgeSaveService(f.library, f.resolver, Date.now, new PreviewGate(f.appData, f.echo));
  const first = service.preview(f.input); await ready;
  await Promise.all(Array.from({ length: 31 }, (_, n) => service.preview({ ...f.input, operation: "create_only", targetPath: `项目/样本/new-${n}.md` })));
  await assert.rejects(service.preview(f.input), code("PREVIEW_LIMIT")); assert.equal(generated, 1);
  assert.equal((await fs.readdir(f.appData)).filter(name => name.startsWith("current-capture-")).length, 0);
  release(); await first;
  await assert.rejects(service.preview(f.input), code("PREVIEW_LIMIT")); assert.equal(generated, 1);
  assert.equal((await fs.readdir(f.appData)).filter(name => name.startsWith("current-capture-")).length, 1);

  const target = await currentFixture(); let unlock!: () => void; let reached!: () => void;
  const wait = new Promise<void>(resolve => { unlock = resolve; }); const started = new Promise<void>(resolve => { reached = resolve; });
  class ConfirmGate extends KnowledgeCurrentCapture {
    override async confirm(value: CurrentCaptureCase, parent: string, guard: () => Promise<void>) { reached(); await wait; return super.confirm(value, parent, guard); }
  }
  const locked = new KnowledgeSaveService(target.library, target.resolver, Date.now, new ConfirmGate(target.appData, target.echo));
  const a = await locked.preview(target.input); const b = await locked.preview(target.input); const saving = locked.confirm(confirmation(a)); await started;
  await assert.rejects(locked.confirm(confirmation(b)), code("TARGET_BUSY")); unlock(); await saving;
  await assert.rejects(locked.confirm(confirmation(b)), code("PREVIEW_UNAVAILABLE"));
});

test("current 父路径在guard后换位或软链，fd桥只更新原目录对象，替代与外部目录不写", async () => {
  for (const mode of ["replacement", "symlink"] as const) {
    const f = await currentFixture(); const parent = path.dirname(f.file); const name = path.basename(f.file);
    const moved = path.join(f.temp, "original-parent-moved"); const outside = path.join(f.temp, "outside-parent");
    await fs.mkdir(outside); await fs.writeFile(path.join(outside, name), f.before);
    class ParentSwapFixture extends KnowledgeCurrentCapture {
      override async confirm(value: CurrentCaptureCase, directory: string, guard: () => Promise<void>, expectedParent?: { dev: number; ino: number }) {
        return super.confirm(value, directory, async () => {
          await guard(); await fs.rename(parent, moved);
          if (mode === "symlink") await fs.symlink(outside, parent);
          else { await fs.mkdir(parent); await fs.writeFile(path.join(parent, name), f.before); }
        }, expectedParent);
      }
    }
    const service = new KnowledgeSaveService(f.library, f.resolver, Date.now, new ParentSwapFixture(f.appData, f.echo));
    const p = await service.preview(f.input);
    await assert.rejects(service.confirm(confirmation(p)), error => error instanceof KnowledgeSaveError && error.stage === "update_unverified");
    assert.equal(await fs.readFile(path.join(moved, name), "utf8"), p.content);
    assert.equal(await fs.readFile(path.join(parent, name), "utf8"), f.before);
    assert.equal(await fs.readFile(path.join(outside, name), "utf8"), f.before);
    await assert.rejects(service.confirm(confirmation(p)), code("PREVIEW_UNAVAILABLE"));
  }
});

async function fixture(prefix = "tuyan-knowledge-save-") {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
  const root = path.join(temp, "vault"); const project = path.join(temp, "project"); const appData = path.join(temp, "app");
  await fs.mkdir(path.join(root, "项目", "样本"), { recursive: true }); await fs.mkdir(project);
  const item = await saveProjectTextContent(project, { title: "合成知识草稿", text: "\n# 合成知识\n\n完整正文。\n" + "保留这段内容。".repeat(800) + "\n尾部标记 SYNTHETIC_END\n" });
  const connection: KnowledgeConnection = { root, allowedDirectories: ["项目/样本"], enabled: true, readonly: true };
  const library = new KnowledgeLibrary(appData); await library.register(connection);
  const resolver = async (id: string) => { assert.equal(id, "project"); return { path: project }; };
  const service = new KnowledgeSaveService(library, resolver);
  const input = { projectId: "project", contentId: item.id, targetPath: "项目/样本/知识页.md", operation: "create_only" as const };
  return { temp, root, project, appData, item, library, connection, resolver, service, input };
}
const confirmation = (preview: Awaited<ReturnType<KnowledgeSaveService["preview"]>>) => ({ previewId: preview.previewId, expectedPreviewHash: preview.previewHash, confirmed: true as const });
const code = (expected: string) => (error: unknown) => !!error && typeof error === "object" && (error as { code: string }).code === expected;

async function sectionFixture() {
  const f = await currentFixture("echo-section-update-20261013-"); const targetPath = "项目/样本/踩坑记录.md";
  const file = path.join(f.root, targetPath); const before = "# 踩坑记录\r\n## 工具接入\r\n旧内容\r\n## 后续\r\n尾文\r\n";
  await fs.writeFile(file, before);
  return { ...f, file, before, input: { ...f.input, targetPath, operation: "section_append" as const, captureType: "pitfall" as const, anchor: "## 工具接入" } };
}

test("章节保存固定类型目标、授权章节清单、原 CLI 完整预览与单次确认", async () => {
  const f = await sectionFixture();
  assert.deepEqual(await f.service.sections({ targetPath: f.input.targetPath, captureType: "pitfall" }), { targetPath: f.input.targetPath, captureType: "pitfall", anchors: ["# 踩坑记录", "## 工具接入", "## 后续"] });
  const p = await f.service.preview(f.input);
  assert.equal(p.originalContent, f.before); assert.equal(p.anchor, f.input.anchor); assert.equal(p.captureType, "pitfall");
  assert.ok(p.content.indexOf("SYNTHETIC_END") < p.content.indexOf("## 后续")); assert.equal(p.content.includes("\r"), false);
  assert.equal(await fs.readFile(f.file, "utf8"), f.before);
  const result = await f.service.confirm(confirmation(p)); assert.equal(result.operation, "section_append"); assert.deepEqual(await fs.readFile(f.file), Buffer.from(p.content));
  await assert.rejects(f.service.confirm(confirmation(p)), code("PREVIEW_UNAVAILABLE"));
});

test("章节保存拒绝类型目标不符、越权、伪章节、正文协议注入和变化后重复确认", async () => {
  const f = await sectionFixture();
  await assert.rejects(f.service.preview({ ...f.input, targetPath: "项目/样本/知识页.md" }), code("SECTION_TARGET_INVALID"));
  await assert.rejects(f.service.preview({ ...f.input, captureType: "profile" }), code("SECTION_TARGET_INVALID"));
  await assert.rejects(f.service.sections({ targetPath: "规范/内容系统总规范.md", captureType: "standard" }), code("SECTION_TARGET_UNAUTHORIZED"));
  await assert.rejects(f.service.preview({ ...f.input, captureType: "standard", targetPath: "规范/内容系统总规范.md" }), code("SECTION_TARGET_UNAUTHORIZED"));
  await assert.rejects(f.service.preview({ ...f.input, anchor: "## 不存在" }), code("SECTION_ANCHOR_INVALID"));
  for (const field of ["content", "protocol", "operationCommand"]) await assert.rejects(f.service.preview({ ...f.input, [field]: "注入" }), code("INVALID_SAVE_REQUEST"));
  for (const mutation of ["target", "draft"] as const) {
    const x = await sectionFixture(); const p = await x.service.preview(x.input);
    await fs.appendFile(mutation === "target" ? x.file : x.item.path, "外部变化");
    await assert.rejects(x.service.confirm(confirmation(p)), code(mutation === "target" ? "TARGET_CHANGED" : "SOURCE_CHANGED"));
    await assert.rejects(x.service.confirm(confirmation(p)), code("PREVIEW_UNAVAILABLE"));
    assert.equal(await fs.readFile(x.file, "utf8"), x.before + (mutation === "target" ? "外部变化" : ""));
  }
  await fs.writeFile(f.file, "## 重复\n旧\n## 重复\n尾部");
  assert.deepEqual((await f.service.sections({ targetPath: f.input.targetPath, captureType: "pitfall" })).anchors, []);
  await assert.rejects(f.service.preview({ ...f.input, anchor: "## 重复" }), code("SECTION_ANCHOR_INVALID"));
});

test("内容规范在合成授权目录中可按原章节追加，不扩大真实授权", async () => {
  const f = await sectionFixture(); await fs.mkdir(path.join(f.root, "规范"));
  await f.library.register({ ...f.connection, allowedDirectories: ["项目/样本", "规范"] });
  const targetPath = "规范/内容系统总规范.md"; await fs.writeFile(path.join(f.root, targetPath), "# 规范\n## 内容\n旧\n## 其他\n尾文");
  const p = await f.service.preview({ ...f.input, targetPath, captureType: "standard", anchor: "## 内容" });
  await f.service.confirm(confirmation(p)); assert.deepEqual(await fs.readFile(path.join(f.root, targetPath)), Buffer.from(p.content));
});

test("章节追加写后不一致诚实标记未核实，原文备份保留，确认不自动重试", async () => {
  const f = await sectionFixture(); let calls = 0;
  class ReadbackMismatch extends KnowledgeCurrentCapture {
    override async confirm(...args: Parameters<KnowledgeCurrentCapture["confirm"]>) {
      calls++; await super.confirm(...args); await fs.appendFile(f.file, "外部写后变化");
    }
  }
  const service = new KnowledgeSaveService(f.library, f.resolver, Date.now, new ReadbackMismatch(f.appData, f.echo));
  const p = await service.preview(f.input);
  await assert.rejects(service.confirm(confirmation(p)), error => error instanceof KnowledgeSaveError && error.stage === "update_unverified" && error.code === "READBACK_MISMATCH");
  assert.equal(await fs.readFile(f.file, "utf8"), p.content + "外部写后变化");
  await assert.rejects(service.confirm(confirmation(p)), code("PREVIEW_UNAVAILABLE")); assert.equal(calls, 1);
  const cases = (await fs.readdir(f.appData)).filter(name => name.startsWith("current-capture-")); assert.equal(await fs.readFile(path.join(f.appData, cases[0]!, "backup-before.md"), "utf8"), f.before);
});

async function mocFixture(content = "# 项目\n\n## 延伸阅读\n") {
  const f = await fixture(); const saved = await f.service.confirm(confirmation(await f.service.preview(f.input)));
  const mocPath = "项目/样本/MOC.md"; const mocFile = path.join(f.root, mocPath);
  await fs.writeFile(mocFile, content);
  return { ...f, saved, mocFile, content, request: { sourcePath: saved.path, expectedSourceSha: saved.sha256, mocPath } };
}
test("MOC 预览零写入、完整路径补链真实末尾追加，原字节保留和一次确认", async () => {
  for (const content of ["\uFEFF# 项目\r\n\r\n## 延伸阅读\r\n", "# 项目\n已有原文", "---\ntitle: 示例\n---\n# 项目\n\n```md\n## 延伸阅读\n[[项目/样本/知识页]]\n```\n"]) {
    const f = await mocFixture(content); const original = await fs.readFile(f.mocFile);
    const p = await f.service.previewMoc(f.request); assert.equal(p.status, "preview"); if (p.status !== "preview") throw new Error("未生成预览");
    assert.deepEqual(await fs.readFile(f.mocFile), original); assert.match(p.addedContent, /- \[\[项目\/样本\/知识页\]\]/);
    if (!content.includes("\r\n")) assert.match(p.addedContent, /## 延伸阅读/);
    const result = await f.service.confirmMoc(confirmation(p)); assert.equal(result.status, "saved");
    const raw = await fs.readFile(f.mocFile); assert.deepEqual(raw.subarray(0, original.length), original);
    assert.equal(raw.toString("utf8"), p.content); assert.equal(createHash("sha256").update(raw).digest("hex"), result.sha256);
    await assert.rejects(f.service.confirmMoc(confirmation(p)), code("PREVIEW_UNAVAILABLE"));
    assert.equal((await f.service.previewMoc(f.request)).status, "already_linked");
  }
});
test("MOC alias 去重忽略文档头和代码；非末尾/重复/未闭合结构拒绝", async () => {
  const duplicate = await mocFixture("# 项目\n## 延伸阅读\n- [[项目/样本/知识页|示例别名]]\n");
  assert.equal((await duplicate.service.previewMoc(duplicate.request)).status, "already_linked");
  for (const content of ["## 延伸阅读\n## 其他\n", "## 延伸阅读\n# 新主题\n", "## 延伸阅读\n## 延伸阅读\n", "```md\n示例", "---\ntitle: 未闭合", "## 延伸阅读\n标题\n===\n"]) {
    const f = await mocFixture(content); await assert.rejects(f.service.previewMoc(f.request), code("MOC_STRUCTURE_UNSUPPORTED")); assert.equal(await fs.readFile(f.mocFile, "utf8"), content);
  }
  const f = await mocFixture("---\nrelated: '[[项目/样本/知识页]]'\n---\n## 延伸阅读\n`[[项目/样本/知识页]]`\n");
  assert.equal((await f.service.previewMoc(f.request)).status, "preview");
  for (const content of ["## 延伸阅读\n``示例 ` [[项目/样本/知识页]] 内容``\n", "## 延伸阅读\n`示例\n[[项目/样本/知识页]]\n代码`\n"]) {
    const sample = await mocFixture(content); assert.equal((await sample.service.previewMoc(sample.request)).status, "preview");
  }
  const extension = await mocFixture("## 延伸阅读\n[[项目/样本/知识页.md|别名]]\n");
  assert.equal((await extension.service.previewMoc(extension.request)).status, "already_linked");
  const comment = await mocFixture("# 项目\n<!--\n## 延伸阅读\n[[项目/样本/知识页]]\n-->\n");
  const commentPreview = await comment.service.previewMoc(comment.request); assert.equal(commentPreview.status, "preview");
  if (commentPreview.status === "preview") assert.match(commentPreview.addedContent, /## 延伸阅读/);
});
test("MOC 注入/跨项目/越界/缺页拒绝，源或导航页变化/撤销/过期拒绝旧确认", async () => {
  const f = await mocFixture();
  for (const sourcePath of ["项目/别的/页.md", "项目/样本/../页.md", "项目/样本/页]]\n注入.md", "项目/样本/页|别名.md", "项目/样本/页#节.md", "项目/样本/页[名].md"]) await assert.rejects(f.service.previewMoc({ ...f.request, sourcePath }));
  for (const mocPath of ["MOC.md", "项目/其他/MOC.md", "项目/样本/README.md", "项目/样本/子目录/MOC.md"]) await assert.rejects(f.service.previewMoc({ ...f.request, mocPath }));
  await assert.rejects(f.service.previewMoc({ ...f.request, expectedSourceSha: "a".repeat(64) }), code("SOURCE_CHANGED"));
  await assert.rejects(f.service.previewMoc({ ...f.request, content: "客户端正文" }), code("INVALID_SAVE_REQUEST"));
  for (const change of ["source", "moc", "connection", "expired"] as const) {
    const x = await mocFixture(); let now = 100; const service = new KnowledgeSaveService(x.library, x.resolver, () => now);
    const p = await service.previewMoc(x.request); if (p.status !== "preview") throw new Error("缺预览");
    if (change === "source") await fs.writeFile(x.saved.target, "源已变化");
    if (change === "moc") await fs.appendFile(x.mocFile, "其他程序写入");
    if (change === "connection") await x.library.remove();
    if (change === "expired") now += KNOWLEDGE_SAVE_TTL_MS;
    await assert.rejects(service.confirmMoc(confirmation(p)), code(change === "source" ? "SOURCE_CHANGED" : change === "moc" ? "TARGET_CHANGED" : change === "connection" ? "CONNECTION_CHANGED" : "PREVIEW_CHANGED"));
    await assert.rejects(service.confirmMoc(confirmation(p)), code("PREVIEW_UNAVAILABLE"));
  }
  const missing = await fixture(); const saved = await missing.service.confirm(confirmation(await missing.service.preview(missing.input)));
  await assert.rejects(missing.service.previewMoc({ sourcePath: saved.path, expectedSourceSha: saved.sha256, mocPath: "项目/样本/MOC.md" }), code("PATH_MISSING"));
  assert.equal(await fs.readFile(saved.target, "utf8"), saved.content);
});

test("预览目标零写入、正文完整；明确确认只新建一页并读回，连接仍只读", async () => {
  const f = await fixture(); const before = await fs.readdir(path.join(f.root, "项目", "样本"));
  const preview = await f.service.preview(f.input);
  assert.deepEqual(await fs.readdir(path.join(f.root, "项目", "样本")), before);
  assert.match(preview.content, /SYNTHETIC_END\n$/); assert.match(preview.diff, /--- \/dev\/null/);
  assert.equal(preview.bytes, Buffer.byteLength(preview.content)); assert.equal(preview.sha256, createHash("sha256").update(preview.content).digest("hex"));
  const saved = await f.service.confirm(confirmation(preview)); assert.equal(saved.status, "saved");
  assert.equal(saved.content, preview.content); assert.equal(await fs.readFile(preview.target, "utf8"), preview.content);
  assert.deepEqual(await fs.readdir(path.join(f.root, "项目", "样本")), ["知识页.md"]);
  assert.equal((await f.library.status()).connection!.readonly, true);
  await assert.rejects(f.service.confirm(confirmation(preview)), code("PREVIEW_UNAVAILABLE"));
  assert.equal(await fs.readFile(f.item.path, "utf8"), "\n" + preview.content);
});

test("严格请求、未确认、预览篡改和期限拒绝，确认接口不接受正文/路径替换", async () => {
  const f = await fixture();
  for (const value of [null, [], { ...f.input, text: "伪造正文" }, { ...f.input, contentId: "normalized" }, { ...f.input, targetPath: false }, { ...f.input, operation: undefined }, { ...f.input, operation: "overwrite" }]) await assert.rejects(f.service.preview(value), code("INVALID_SAVE_REQUEST"));
  let preview = await f.service.preview(f.input);
  await assert.rejects(f.service.confirm({ ...confirmation(preview), confirmed: false }), code("CONFIRMATION_REQUIRED"));
  await assert.rejects(f.service.confirm({ ...confirmation(preview), targetPath: "其他.md" }), code("INVALID_SAVE_REQUEST"));
  await assert.rejects(f.service.confirm({ ...confirmation(preview), content: "替换" }), code("INVALID_SAVE_REQUEST"));
  await assert.rejects(f.service.confirm({ ...confirmation(preview), expectedPreviewHash: "f".repeat(64) }), code("PREVIEW_CHANGED"));
  await assert.rejects(f.service.confirm(confirmation(preview)), code("PREVIEW_UNAVAILABLE"));
  let now = 100; const service = new KnowledgeSaveService(f.library, f.resolver, () => now);
  preview = await service.preview(f.input); now += KNOWLEDGE_SAVE_TTL_MS;
  await assert.rejects(service.confirm(confirmation(preview)), code("PREVIEW_CHANGED"));
  assert.deepEqual(await fs.readdir(path.join(f.root, "项目", "样本")), []);
});

test("源草稿变化、连接撤销和父目录替换后旧预览不能写入", async () => {
  for (const change of ["source", "connection", "parent"] as const) {
    const f = await fixture(); const preview = await f.service.preview(f.input);
    if (change === "source") await fs.writeFile(f.item.path, "已经修改");
    if (change === "connection") await f.library.remove();
    if (change === "parent") { await fs.rename(path.join(f.root, "项目", "样本"), path.join(f.root, "项目", "旧样本")); await fs.mkdir(path.join(f.root, "项目", "样本")); }
    await assert.rejects(f.service.confirm(confirmation(preview)), code(change === "source" ? "SOURCE_CHANGED" : change === "connection" ? "CONNECTION_CHANGED" : "TARGET_CHANGED"));
    assert.deepEqual(await fs.readdir(path.join(f.root, "项目", "样本")), []);
  }
});

test("穿越、未授权、敏感/非法文件名、缺父目录、源与目标符号链接拒绝", async () => {
  const f = await fixture();
  for (const targetPath of ["../outside.md", "/outside.md", "其他/知识.md", "项目/样本/.env.md", "项目/样本/token.md", "项目/样本/CON.md", "项目/样本/a?.md", "项目/样本/a.md ", "项目/样本/知识.txt", "项目/样本/缺目录/知识.md", "项目\\样本\\知识.md"]) await assert.rejects(f.service.preview({ ...f.input, targetPath }));
  const external = path.join(f.temp, "external"); await fs.mkdir(external);
  await fs.symlink(external, path.join(f.root, "项目", "样本", "链接目录"));
  await assert.rejects(f.service.preview({ ...f.input, targetPath: "项目/样本/链接目录/知识.md" }), code("SYMLINK_FORBIDDEN"));
  await fs.symlink(path.join(external, "缺文件.md"), path.join(f.root, "项目", "样本", "悬空.md"));
  await assert.rejects(f.service.preview({ ...f.input, targetPath: "项目/样本/悬空.md" }), code("TARGET_EXISTS"));
  await fs.rename(f.item.path, path.join(external, "源.md")); await fs.symlink(path.join(external, "源.md"), f.item.path);
  await assert.rejects(f.service.preview(f.input));
  assert.deepEqual(await fs.readdir(external), ["源.md"]);
});

test("已有目标及预览后抢先创建不覆盖，两个并发确认只有一次实际创建", async () => {
  const f = await fixture(); const a = await f.service.preview(f.input); const b = await f.service.preview(f.input);
  const settled = await Promise.allSettled([f.service.confirm(confirmation(a)), f.service.confirm(confirmation(b))]);
  assert.equal(settled.filter((entry) => entry.status === "fulfilled").length, 1);
  assert.equal(await fs.readFile(a.target, "utf8"), a.content);
  await assert.rejects(f.service.preview(f.input), code("TARGET_EXISTS"));
  const g = await fixture(); const preview = await g.service.preview(g.input); await fs.writeFile(preview.target, "其他作者正文", { flag: "wx" });
  await assert.rejects(g.service.confirm(confirmation(preview)), code("TARGET_EXISTS"));
  assert.equal(await fs.readFile(preview.target, "utf8"), "其他作者正文");
});

test("重复并发提交一次消费；部分写入保留文件并报告真实失败", async () => {
  const f = await fixture(); const preview = await f.service.preview(f.input);
  const settled = await Promise.allSettled([f.service.confirm(confirmation(preview)), f.service.confirm(confirmation(preview))]);
  assert.equal(settled.filter((entry) => entry.status === "fulfilled").length, 1);
  assert.equal(settled.filter((entry) => entry.status === "rejected" && code("PREVIEW_UNAVAILABLE")(entry.reason)).length, 1);
  const g = await fixture();
  class BrokenWriter extends KnowledgeSaveService { protected override async writeContent(handle: FileHandle) { await handle.writeFile("部分正文"); throw new Error("合成磁盘故障"); } }
  const service = new BrokenWriter(g.library, g.resolver); const partial = await service.preview(g.input);
  await assert.rejects(service.confirm(confirmation(partial)), (error) => error instanceof KnowledgeSaveError && error.stage === "partial" && error.partialCreatedPaths[0] === partial.target);
  assert.equal(await fs.readFile(partial.target, "utf8"), "部分正文");
  await assert.rejects(service.confirm(confirmation(partial)), code("PREVIEW_UNAVAILABLE"));
});

test("已创建但读回失败不误报成功、保留真实文件且不复用确认", async () => {
  const f = await fixture();
  class BrokenRead extends KnowledgeLibrary { override async read(): Promise<never> { throw new Error("合成读回故障"); } }
  const service = new KnowledgeSaveService(new BrokenRead(f.appData), f.resolver); const preview = await service.preview(f.input);
  await assert.rejects(service.confirm(confirmation(preview)), (error) => error instanceof KnowledgeSaveError && error.stage === "created_unverified" && error.code === "READBACK_FAILED");
  assert.equal(await fs.readFile(preview.target, "utf8"), preview.content);
  await assert.rejects(service.confirm(confirmation(preview)), code("PREVIEW_UNAVAILABLE"));
});

test("创建后父目录变化被检测；Node路径检查不能防止OS竞争中的已创建文件", async () => {
  const f = await fixture();
  class ChangingWriter extends KnowledgeSaveService {
    protected override async writeContent(handle: FileHandle, content: string) {
      await fs.rename(path.join(f.root, "项目", "样本"), path.join(f.root, "项目", "已移动样本"));
      await fs.mkdir(path.join(f.root, "项目", "样本"));
      await super.writeContent(handle, content);
    }
  }
  const service = new ChangingWriter(f.library, f.resolver); const preview = await service.preview(f.input);
  await assert.rejects(service.confirm(confirmation(preview)), (error) => error instanceof KnowledgeSaveError && error.stage === "created_unverified" && error.code === "TARGET_CHANGED");
  assert.deepEqual(await fs.readdir(path.join(f.root, "项目", "样本")), []);
  assert.equal(await fs.readFile(path.join(f.root, "项目", "已移动样本", "知识页.md"), "utf8"), preview.content);
});

test("确认追加保留 BOM、CRLF 与无尾换行的原字节，预览零写入且一次追加", async () => {
  for (const old of ["\uFEFF# 已有\r\n\r\n原文\r\n", "# 已有\n尾部没有换行", "# 已有\n\n", ""]) {
    const f = await fixture(); const target = path.join(f.root, f.input.targetPath); const original = Buffer.from(old);
    await fs.writeFile(target, original);
    const preview = await f.service.preview({ ...f.input, operation: "append" });
    assert.equal(preview.operation, "append"); assert.equal(preview.originalContent, old);
    assert.deepEqual(await fs.readFile(target), original);
    assert.equal(preview.content, old + preview.addedContent);
    const saved = await f.service.confirm(confirmation(preview));
    const actual = await fs.readFile(target);
    assert.deepEqual(actual.subarray(0, original.length), original);
    assert.deepEqual(actual, Buffer.concat([original, Buffer.from(preview.addedContent)]));
    assert.equal(saved.content, preview.content); assert.equal(saved.operation, "append");
    await assert.rejects(f.service.confirm(confirmation(preview)), code("PREVIEW_UNAVAILABLE"));
    assert.deepEqual(await fs.readFile(target), actual);
  }
});

test("追加预览后源字节、目标同大小正文、目标身份、连接或父目录变化均拒绝未写入", async () => {
  for (const change of ["source", "target", "identity", "connection", "parent"] as const) {
    const f = await fixture(); const target = path.join(f.root, f.input.targetPath); await fs.writeFile(target, "原来正文");
    const preview = await f.service.preview({ ...f.input, operation: "append" });
    let current = target;
    if (change === "source") { const raw = await fs.readFile(f.item.path); raw[raw.length - 2] = 65; await fs.writeFile(f.item.path, raw); }
    if (change === "target") await fs.writeFile(target, "更新正文");
    if (change === "identity") { await fs.rename(target, target + ".old"); await fs.writeFile(target, "原来正文"); }
    if (change === "connection") await f.library.remove();
    if (change === "parent") { const parent = path.dirname(target); await fs.rename(parent, parent + "旧"); await fs.mkdir(parent); current = path.join(parent + "旧", "知识页.md"); }
    const before = await fs.readFile(current);
    await assert.rejects(f.service.confirm(confirmation(preview)), (error) => error instanceof KnowledgeSaveError && error.stage === "not_written");
    assert.deepEqual(await fs.readFile(current), before);
  }
});

test("两份追加预览同目标并发拒绝冲突；旧预览再次确认不会重复追加", async () => {
  const f = await fixture(); const target = path.join(f.root, f.input.targetPath); await fs.writeFile(target, "原文");
  const input = { ...f.input, operation: "append" }; const a = await f.service.preview(input); const b = await f.service.preview(input);
  const results = await Promise.allSettled([f.service.confirm(confirmation(a)), f.service.confirm(confirmation(b))]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.ok(results.some((r) => r.status === "rejected" && code("TARGET_BUSY")(r.reason)));
  assert.equal(await fs.readFile(target, "utf8"), a.content);
  const g = await fixture(); const secondTarget = path.join(g.root, g.input.targetPath); await fs.writeFile(secondTarget, "原文");
  const x = await g.service.preview({ ...g.input, operation: "append" }); const y = await g.service.preview({ ...g.input, operation: "append" });
  await g.service.confirm(confirmation(x)); await assert.rejects(g.service.confirm(confirmation(y)), code("TARGET_CHANGED"));
  assert.equal(await fs.readFile(secondTarget, "utf8"), x.content);
});

test("部分追加、读回失败及写入期间外部改动保留真实文件并返回未核实阶段", async () => {
  for (const scenario of ["partial", "readback", "external", "source"] as const) {
    const f = await fixture(); const target = path.join(f.root, f.input.targetPath); await fs.writeFile(target, "原文");
    class Library extends KnowledgeLibrary {
      failRead = false;
      override async snapshotAppendTarget(...args: Parameters<KnowledgeLibrary["snapshotAppendTarget"]>) {
        if (this.failRead) throw new Error("合成读回故障");
        return super.snapshotAppendTarget(...args);
      }
    }
    const library = new Library(f.appData);
    class Writer extends KnowledgeSaveService {
      protected override async writeContent(handle: FileHandle, content: string) {
        if (scenario === "partial") { await handle.writeFile("部分新增"); throw new Error("合成写入故障"); }
        await super.writeContent(handle, content);
        if (scenario === "external") await fs.appendFile(target, "外部程序内容");
        if (scenario === "source") await fs.writeFile(f.item.path, "源已经修改");
        if (scenario === "readback") library.failRead = true;
      }
    }
    const service = new Writer(library, f.resolver); const preview = await service.preview({ ...f.input, operation: "append" });
    await assert.rejects(service.confirm(confirmation(preview)), (error) => error instanceof KnowledgeSaveError && error.target === target && error.stage === (scenario === "partial" ? "append_partial" : "appended_unverified"));
    const actual = await fs.readFile(target, "utf8"); assert.ok(actual.startsWith("原文"));
    assert.equal(actual, scenario === "partial" ? "原文部分新增" : preview.content + (scenario === "external" ? "外部程序内容" : ""));
    await assert.rejects(service.confirm(confirmation(preview)), code("PREVIEW_UNAVAILABLE"));
  }
});

test("追加拒绝缺失目标、无效UTF-8、符号链接、未授权路径与硬链接", async () => {
  const f = await fixture(); const target = path.join(f.root, f.input.targetPath); const input = { ...f.input, operation: "append" };
  await assert.rejects(f.service.preview(input), code("PATH_MISSING"));
  await fs.writeFile(target, Buffer.from([0xff, 0xfe])); await assert.rejects(f.service.preview(input), code("TARGET_INVALID_UTF8"));
  const external = path.join(f.temp, "outside.md"); await fs.writeFile(external, "外部原文");
  await fs.symlink(external, path.join(f.root, "项目", "样本", "链接.md"));
  await assert.rejects(f.service.preview({ ...input, targetPath: "项目/样本/链接.md" }), code("SYMLINK_FORBIDDEN"));
  await assert.rejects(f.service.preview({ ...input, targetPath: "../outside.md" }), code("PATH_FORBIDDEN"));
  await fs.link(external, path.join(f.root, "项目", "样本", "硬链接.md"));
  await assert.rejects(f.service.preview({ ...input, targetPath: "项目/样本/硬链接.md" }), code("HARDLINK_FORBIDDEN"));
  assert.equal(await fs.readFile(external, "utf8"), "外部原文");
});
