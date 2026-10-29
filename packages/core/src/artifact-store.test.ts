import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { listProjectVisualArtifacts, trashArtifactFiles } from "./artifact-store.js";

async function writeVisualFixture(projectPath: string) {
  const visualsDir = path.join(projectPath, "visuals");
  await fs.mkdir(visualsDir, { recursive: true });

  // 一次单图生成（cover）
  await fs.writeFile(path.join(visualsDir, "prompt-baoyu-cover-image-1700000000000-1.md"), "prompt A", "utf8");
  await fs.writeFile(path.join(visualsDir, "baoyu-cover-image-1700000000000-1.png"), "img A", "utf8");

  // 一次多图生成（xhs，2 张卡片，同一 timestamp）
  await fs.writeFile(path.join(visualsDir, "prompt-baoyu-xhs-images-1700000000001-1.md"), "prompt B1", "utf8");
  await fs.writeFile(path.join(visualsDir, "baoyu-xhs-images-1700000000001-1.png"), "img B1", "utf8");
  await fs.writeFile(path.join(visualsDir, "prompt-baoyu-xhs-images-1700000000001-2.md"), "prompt B2", "utf8");
  await fs.writeFile(path.join(visualsDir, "baoyu-xhs-images-1700000000001-2.png"), "img B2", "utf8");

  return visualsDir;
}

test("listProjectVisualArtifacts 按 skillName+timestamp 分组，时间倒序", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cw-artifact-store-list-"));
  const projectPath = path.join(tempRoot, "project-one");
  await writeVisualFixture(projectPath);

  const groups = await listProjectVisualArtifacts(projectPath);

  assert.equal(groups.length, 2);
  // 最新的（xhs, timestamp 1700000000001）排在前面
  assert.equal(groups[0]?.skillName, "baoyu-xhs-images");
  assert.equal(groups[0]?.timestamp, 1700000000001);
  assert.equal(groups[0]?.imagePaths.length, 2);
  assert.equal(groups[0]?.promptPaths.length, 2);

  assert.equal(groups[1]?.skillName, "baoyu-cover-image");
  assert.equal(groups[1]?.timestamp, 1700000000000);
  assert.equal(groups[1]?.imagePaths.length, 1);
  assert.equal(groups[1]?.promptPaths.length, 1);
});

test("listProjectVisualArtifacts 在 visuals 目录不存在时返回空数组", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cw-artifact-store-empty-"));
  const projectPath = path.join(tempRoot, "project-none");
  await fs.mkdir(projectPath, { recursive: true });

  const groups = await listProjectVisualArtifacts(projectPath);
  assert.deepEqual(groups, []);
});

test("trashArtifactFiles 把产物文件移入指定废纸篓目录", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cw-artifact-store-trash-"));
  const projectPath = path.join(tempRoot, "project-one");
  const trashDir = path.join(tempRoot, "trash");
  const visualsDir = await writeVisualFixture(projectPath);

  const imagePath = path.join(visualsDir, "baoyu-cover-image-1700000000000-1.png");
  const promptPath = path.join(visualsDir, "prompt-baoyu-cover-image-1700000000000-1.md");

  const result = await trashArtifactFiles([imagePath, promptPath], trashDir);

  assert.equal(result.trashed.length, 2);
  assert.equal(result.failed.length, 0);
  await assert.rejects(fs.stat(imagePath));
  await assert.rejects(fs.stat(promptPath));

  const trashEntries = await fs.readdir(trashDir);
  assert.equal(trashEntries.length, 2);
});

test("trashArtifactFiles 单个文件失败不影响其余文件继续处理，ENOENT 视为已完成跳过", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cw-artifact-store-partial-"));
  const projectPath = path.join(tempRoot, "project-one");
  const trashDir = path.join(tempRoot, "trash");
  const visualsDir = await writeVisualFixture(projectPath);

  const missingPath = path.join(visualsDir, "does-not-exist-1700000000000-1.png");
  const imagePath = path.join(visualsDir, "baoyu-cover-image-1700000000000-1.png");

  const result = await trashArtifactFiles([missingPath, imagePath], trashDir);

  // missingPath 视为已不存在，跳过继续；imagePath 正常移入废纸篓
  assert.deepEqual(result.trashed.sort(), [imagePath, missingPath].sort());
  assert.equal(result.failed.length, 0);
  await assert.rejects(fs.stat(imagePath));

  const trashEntries = await fs.readdir(trashDir);
  assert.equal(trashEntries.length, 1);
});

test("trashArtifactFiles 同名冲突时加时间戳后缀，不覆盖已有文件", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cw-artifact-store-trash-conflict-"));
  const projectPath = path.join(tempRoot, "project-one");
  const trashDir = path.join(tempRoot, "trash");
  const visualsDir = await writeVisualFixture(projectPath);

  const imagePath = path.join(visualsDir, "baoyu-cover-image-1700000000000-1.png");
  await fs.mkdir(trashDir, { recursive: true });
  const preexisting = path.join(trashDir, "baoyu-cover-image-1700000000000-1.png");
  await fs.writeFile(preexisting, "existing", "utf8");

  await trashArtifactFiles([imagePath], trashDir);

  const preexistingContent = await fs.readFile(preexisting, "utf8");
  assert.equal(preexistingContent, "existing");

  const trashEntries = await fs.readdir(trashDir);
  assert.equal(trashEntries.length, 2);
  const suffixed = trashEntries.find((entry) => entry !== "baoyu-cover-image-1700000000000-1.png");
  assert.ok(suffixed);
  assert.ok(suffixed.startsWith("baoyu-cover-image-1700000000000-1 "));
});

test("trashArtifactFiles 同一秒内多个同名文件移入时全部保留，不互相覆盖", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cw-artifact-store-trash-same-second-"));
  const trashDir = path.join(tempRoot, "trash");
  await fs.mkdir(trashDir, { recursive: true });
  await fs.writeFile(path.join(trashDir, "cover.png"), "existing", "utf8");
  const sources = await Promise.all(["a", "b", "c"].map(async (name) => {
    const dir = path.join(tempRoot, name);
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, "cover.png");
    await fs.writeFile(file, name, "utf8");
    return file;
  }));

  const result = await trashArtifactFiles(sources, trashDir);

  assert.equal(result.trashed.length, 3);
  const entries = await fs.readdir(trashDir);
  assert.equal(entries.length, 4);
  const contents = (await Promise.all(entries.map((entry) => fs.readFile(path.join(trashDir, entry), "utf8")))).sort();
  assert.deepEqual(contents, ["a", "b", "c", "existing"]);
});
