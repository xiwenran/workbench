import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { confirmProjectContent, getProjectContent, listProjectContents, listProjectKnowledgeIngest, listProjectKnowledgeIntake, saveProjectTextContent, saveProjectIntakeDraft, trashSavedProjectContent } from "./project-content-store.js";
import { createHash, randomUUID } from "node:crypto";

test("同项目并发确认保留每条状态，损坏记录拒绝覆盖", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "content-confirm-"));
  await fs.mkdir(path.join(root, "content"));
  await fs.mkdir(path.join(root, "text-tools", "format"), { recursive: true });
  await fs.writeFile(path.join(root, "content", "normalized.md"), "当前正文");
  await fs.writeFile(path.join(root, "text-tools", "format", "one.md"), "文字成品");
  const items = await listProjectContents(root);
  assert.equal(items.length, 2);
  await Promise.all(items.map(item => confirmProjectContent(root, item.id)));
  assert.ok((await listProjectContents(root)).every(item => item.status === "confirmed"));
  const statusPath = path.join(root, "content", "status.json");
  await fs.writeFile(statusPath, "{");
  await assert.rejects(confirmProjectContent(root, items[0]!.id), /确认记录无法读取或已损坏/);
  assert.equal(await fs.readFile(statusPath, "utf8"), "{");
  await fs.writeFile(statusPath, JSON.stringify({ [items[1]!.id]: "confirmed" }));
  await fs.chmod(path.join(root, "content"), 0o000);
  try { await assert.rejects(confirmProjectContent(root, items[0]!.id), /确认记录无法读取或已损坏/); }
  finally { await fs.chmod(path.join(root, "content"), 0o755); }
  assert.deepEqual(JSON.parse(await fs.readFile(statusPath, "utf8")), { [items[1]!.id]: "confirmed" });
});

test("公共项目保存拒绝伪造hostSyncContext，只有内部草稿保存可保留已核验宿主小引用", async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "knowledge-capture-handoff-20261013-store-")));
  const hostSyncContext = { routeId: "fixed", sourceFileSha256: "a".repeat(64), mapFingerprint: "b".repeat(64), targetZoneSha256: "c".repeat(64) };
  await assert.rejects(saveProjectTextContent(root, { title: "伪来源", text: "正文", source: { threadId: "thread", hostSyncContext } }), /来源信息无效/);
  await assert.rejects(saveProjectTextContent(root, { title: "伪来源", text: "正文", source: { hostSyncContext: "伪JSON" } as never }), /来源信息无效/);
  assert.deepEqual(await fs.readdir(root), []);
  const text = "完整同步项目稿", input = { id: randomUUID(), title: "合成同步稿", text, expectedSha256: createHash("sha256").update(text).digest("hex"), source: { threadId: "thread", turnId: "turn", itemId: "final", hostSyncContext } };
  const saved = await saveProjectIntakeDraft(root, input); assert.equal((await getProjectContent(root, saved.id)).text, text); assert.deepEqual((await listProjectContents(root))[0]!.source, input.source);
  await assert.rejects(saveProjectIntakeDraft(root, { ...input, source: { ...input.source, hostSyncContext: { ...hostSyncContext, routeId: "other" } } }, true), /来源未核验/);
});

test("可靠草稿首次安全初始化、恢复不补半份文件、符号链接拒绝", async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "capture-store-")));
  const input = { id: randomUUID(), title: "知识记录草稿", text: "  正文\n", expectedSha256: createHash("sha256").update("  正文\n").digest("hex"), source: { threadId: "thread", turnId: "turn", itemId: "item" } };
  const saved = await saveProjectIntakeDraft(root, input); assert.equal(await fs.readFile(saved.path, "utf8"), input.text);
  assert.deepEqual(await saveProjectIntakeDraft(root, input, true), saved);
  await assert.rejects(saveProjectIntakeDraft(root, { ...input, source: { ...input.source, itemId: "other" } }, true));
  const partial = { ...input, id: randomUUID() }; await fs.writeFile(path.join(root, "content", "items", `${partial.id}.md`), input.text);
  await assert.rejects(saveProjectIntakeDraft(root, partial, true));
  await assert.rejects(fs.stat(path.join(root, "content", "items", `${partial.id}.json`)), /ENOENT/);
  const linked = path.join(root, "linked"); const outside = path.join(root, "outside"); await fs.mkdir(linked); await fs.mkdir(outside);
  await fs.symlink(outside, path.join(linked, "content")); await assert.rejects(saveProjectIntakeDraft(linked, { ...input, id: randomUUID() }), /符号链接/);
  assert.deepEqual(await fs.readdir(outside), []);
});

test("知识处理历史只查已保存记录，不扫描图片和文字工具成品目录", async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "knowledge-history-scope-")));
  await saveProjectTextContent(root, { title: "合成草稿", text: "仅用于记录目录检查", source: { threadId: "fixture", turnId: "fixture", itemId: "fixture" } });
  const original = fs.readdir; let artifactReads = 0;
  fs.readdir = (async (...args: Parameters<typeof fs.readdir>) => {
    const target = String(args[0]);
    if (target === path.join(root, "visuals") || target === path.join(root, "text-tools")) ++artifactReads;
    return original(...args);
  }) as typeof fs.readdir;
  try { assert.deepEqual(await listProjectKnowledgeIngest(root), []); assert.deepEqual(await listProjectKnowledgeIntake(root), []); assert.equal(artifactReads, 0); }
  finally { fs.readdir = original; }
});

test("内容清单枚举旧正文、文字工具、图片和 PPT；保存与确认只更新项目内轻量文件", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "content-store-"));
  try {
    await fs.mkdir(path.join(root, "content"));
    await fs.writeFile(path.join(root, "content", "normalized.md"), "旧正文");
    await fs.mkdir(path.join(root, "text-tools", "format"), { recursive: true });
    await fs.writeFile(path.join(root, "text-tools", "format", "format-1700000000000.md"), "工具正文");
    await fs.mkdir(path.join(root, "visuals"));
    await fs.writeFile(path.join(root, "visuals", "baoyu-cover-image-1700000000001-1.png"), "image");
    await fs.writeFile(path.join(root, "visuals", "baoyu-slide-deck-1700000000002-1.png"), "page");
    await fs.writeFile(path.join(root, "visuals", "baoyu-slide-deck-1700000000002-1.pptx"), "slides");
    const rongjingImage = path.join(root, "visuals", "rongjing-1700000000003-1.jpg");
    await fs.writeFile(rongjingImage, "old composition");

    const initial = await listProjectContents(root);
    assert.equal(initial.length, 4);
    assert.ok(initial.every(item => item.tool !== "rongjing"));
    assert.equal(await fs.readFile(rongjingImage, "utf8"), "old composition");
    assert.ok(initial.every((item) => item.status === "draft"));
    assert.equal(initial.find((item) => item.kind === "pptx")?.preview?.endsWith(".png"), true);

    const saved = await saveProjectTextContent(root, { title: "新文案", text: "仅保存正文", source: { threadId: "thread-1" } });
    assert.equal(saved.status, "draft");
    assert.equal((await getProjectContent(root, saved.id)).text, "仅保存正文");
    assert.equal((await getProjectContent(root, "normalized")).text, "旧正文");
    await confirmProjectContent(root, saved.id);
    await confirmProjectContent(root, "visual:baoyu-cover-image::1700000000001");
    const final = await listProjectContents(root);
    assert.equal(final.find((item) => item.id === saved.id)?.status, "confirmed");
    assert.equal(final.find((item) => item.id === "visual:baoyu-cover-image::1700000000001")?.status, "confirmed");
    assert.equal(await fs.readFile(path.join(root, "visuals", "baoyu-cover-image-1700000000001-1.png"), "utf8"), "image");
    await assert.rejects(() => getProjectContent(root, "../../outside"), /不存在/);
    await assert.rejects(() => confirmProjectContent(root, "../../outside"), /不存在/);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test("符号链接指向项目外文件时不出现在清单中", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "content-store-safe-"));
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), "content-store-outside-"));
  try {
    await fs.mkdir(path.join(root, "content"));
    await fs.writeFile(path.join(outside, "secret.md"), "outside");
    await fs.symlink(path.join(outside, "secret.md"), path.join(root, "content", "normalized.md"));
    assert.deepEqual(await listProjectContents(root), []);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  }
});

test("新保存正文经校验后连同元数据移入废纸篓", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "content-store-trash-"));
  const trash = await fs.mkdtemp(path.join(os.tmpdir(), "content-store-trash-target-"));
  try {
    const saved = await saveProjectTextContent(root, { title: "待移除", text: "内容" });
    await assert.rejects(() => trashSavedProjectContent(root, "../../other", trash), /只能删除/);
    const result = await trashSavedProjectContent(root, saved.id, trash);
    assert.equal(result.failed.length, 0);
    assert.equal(result.trashed.length, 2);
    assert.equal((await listProjectContents(root)).length, 0);
    assert.equal((await fs.readdir(trash)).length, 2);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(trash, { recursive: true, force: true });
  }
});
