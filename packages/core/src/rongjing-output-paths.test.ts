import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { allocateDewatermarkFile, allocateUniqueDirectory, allocateUniqueFile, cleanFilename, copyPublishedTree, sanitizeSourceName, uniqueTemplateLabels } from "./rongjing-output-paths.js";

test("cleanFilename 去掉书名号、平台水印并限制长度", () => {
  assert.equal(cleanFilename("【课件】一年级语文（上）@老师 公众号：测试号"), "一年级语文");
  assert.equal(cleanFilename("a/b:c*d"), "abcd");
  assert.equal(cleanFilename("con"), "con_file");
  assert.equal(cleanFilename("").length, 8);
  assert.equal(cleanFilename("x".repeat(200)).length, 80);
  assert.equal(sanitizeSourceName("/tmp/课件A.pptx"), "课件A");
});

test("allocateUniqueDirectory 在占用时追加 _2", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "rj-paths-"));
  try {
    const first = await allocateUniqueDirectory(root, "课件A");
    assert.equal(path.basename(first), "课件A");
    const second = await allocateUniqueDirectory(root, "课件A");
    assert.equal(path.basename(second), "课件A_2");
    const file = await allocateUniqueFile(root, "photo.jpg");
    assert.equal(path.basename(file), "photo.jpg");
    await fs.writeFile(file, "one");
    const collision = await allocateUniqueFile(root, "photo.jpg");
    assert.equal(path.basename(collision), "photo_2.jpg");
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test("copyPublishedTree 按来源分配独立目录再写相对路径", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "rj-copy-"));
  try {
    const visuals = path.join(root, "visuals");
    await fs.mkdir(visuals, { recursive: true });
    const a = path.join(visuals, "a.jpg");
    const b = path.join(visuals, "b.jpg");
    await fs.writeFile(a, "A");
    await fs.writeFile(b, "B");
    const target = path.join(root, "out");
    await fs.mkdir(target);
    const files = await copyPublishedTree(target, [
      { sourceName: "课件A", publishRel: "教室1/1.jpg", imagePath: "visuals/a.jpg" },
      { sourceName: "课件A", publishRel: "教室1/2.jpg", imagePath: "visuals/b.jpg" },
    ], async (imagePath) => path.join(root, imagePath));
    assert.deepEqual(files.map((file) => path.relative(target, file)), ["课件A/教室1/1.jpg", "课件A/教室1/2.jpg"]);
    const again = path.join(root, "out2");
    await fs.mkdir(again);
    await copyPublishedTree(again, [{ sourceName: "课件A", publishRel: "教室1/1.jpg", imagePath: "visuals/a.jpg" }], async (imagePath) => path.join(root, imagePath));
    await copyPublishedTree(again, [{ sourceName: "课件A", publishRel: "教室1/1.jpg", imagePath: "visuals/a.jpg" }], async (imagePath) => path.join(root, imagePath));
    assert.equal((await fs.readFile(path.join(again, "课件A/教室1/1.jpg"), "utf8")), "A");
    assert.equal((await fs.readFile(path.join(again, "课件A_2/教室1/1.jpg"), "utf8")), "A");
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test("uniqueTemplateLabels 重名时带上分类", () => {
  const labels = uniqueTemplateLabels([
    { key: "a", name: "教室", category: "室内" },
    { key: "b", name: "教室", category: "室外" },
    { key: "c", name: "课件", category: "室内" },
  ], ["a", "b", "c"]);
  assert.equal(labels.get("a"), "室内 教室");
  assert.equal(labels.get("b"), "室外 教室");
  assert.equal(labels.get("c"), "课件");
});

test("allocateDewatermarkFile 先用原名，冲突时 _1", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "rj-dw-"));
  try {
    const first = await allocateDewatermarkFile(root, "photo.jpg");
    assert.equal(path.basename(first), "photo.jpg");
    await fs.writeFile(first, "one");
    const second = await allocateDewatermarkFile(root, "photo.jpg");
    assert.equal(path.basename(second), "photo_1.jpg");
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});
