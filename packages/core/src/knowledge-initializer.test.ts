import assert from "node:assert/strict";
import test from "node:test";
import fs, { type FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { KnowledgeInitializer, KnowledgeInitializerError } from "./knowledge-initializer.js";

const fixtureSource = `## 目录结构

\`\`\`
想法库/          → 想法
选题库/          → 选题
来源资料/        → 外部资料
  小红书商品/    → 调研
关于我/          → 简介
项目/{项目名}/   → 项目记录
方案/            → 中文分类
  工程项目/      → 工程
  内容产品/      → 产品
  内容档案/      → 档案
  暂缓决策/      → 暂缓
  历史归档/      → 历史
复盘/            → 复盘
分享/            → 文章（草稿/ + 已发布/）
认知/            → 认知（经验性/ + 哲科性/）
决策/            → 决策（行业动态/ + 平台讯息/）
操作/            → 操作（工作/ + 学习/）
_templates/      → 模板
\`\`\`

## Step 1：识别记录类型
| standard-doc | \`standard-doc\` | plan | \`规范\` |

### 2a — Frontmatter
\`\`\`yaml
---
title: <标题>
date: <YYYY-MM-DD>
type: <类型>
project: <项目>
tags: [<标签>]
status: <draft|done>
---
\`\`\`

### 2b — 正文（按类型）
**project-update**：
\`\`\`markdown
## 本次更新内容
- <变更1>

## 技术决策
<为什么这么做>

## 下一步计划
<接下来要做什么>
\`\`\`

**project-pitfall**（追加格式）：
私人内容不可复制
`;
async function fixture() {
  const parentDirectory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "knowledge-init-")));
  const sourcePath = path.join(parentDirectory, "SKILL.md");
  await fs.writeFile(sourcePath, fixtureSource);
  return { parentDirectory, sourcePath, name: "隔离知识库" };
}

test("预览零写入，创建目录与空白模板精确匹配预览，不复制其他源正文", async () => {
  const input = await fixture();
  const initializer = new KnowledgeInitializer(input.sourcePath);
  const before = await fs.readdir(input.parentDirectory);
  const plan = await initializer.plan(input);
  assert.deepEqual(await fs.readdir(input.parentDirectory), before);
  assert.ok(plan.directories.includes("方案/内容档案"));
  assert.ok(plan.directories.includes("来源资料/小红书商品"));
  assert.ok(plan.directories.includes("分享/草稿"));
  assert.ok(plan.directories.includes("规范"));
  assert.ok(plan.directories.includes("项目"));
  assert.equal(plan.directories.some((directory) => directory.includes("{")), false);
  assert.match(plan.files.find((file) => file.path === "_templates/通用记录.md")!.content, /title: <标题>/);
  assert.doesNotMatch(JSON.stringify(plan.files), /私人内容/);
  const result = await initializer.create({ ...input, expectedPreviewHash: plan.previewHash });
  assert.deepEqual(result.createdDirectories, plan.directories);
  assert.deepEqual(result.createdFiles, plan.files.map((file) => file.path));
  assert.equal(result.sourceHash, plan.sourceHash);
  for (const directory of plan.directories) assert.equal((await fs.lstat(path.join(plan.target, directory))).isDirectory(), true);
  for (const file of plan.files) assert.equal(await fs.readFile(path.join(plan.target, file.path), "utf8"), file.content);
  const readme = await fs.readFile(path.join(plan.target, "README.md"), "utf8");
  await assert.rejects(initializer.create({ ...input, expectedPreviewHash: plan.previewHash }), { code: "TARGET_EXISTS" });
  assert.equal(await fs.readFile(path.join(plan.target, "README.md"), "utf8"), readme);
});

test("路径穿越、非法名、预览缺失/不匹配、源变化及规则格式异常全部拒绝", async () => {
  const input = await fixture();
  const initializer = new KnowledgeInitializer(input.sourcePath);
  for (const name of ["", ".", "..", "../escape", "foo/bar", "foo\\bar", "nul", "CON.txt", "COM1", "name.", " leading", "trailing ", "bad\0name", "bad\nname"]) {
    await assert.rejects(initializer.plan({ ...input, name }), { code: "INVALID_NAME" });
  }
  await assert.rejects(initializer.plan({ ...input, parentDirectory: "relative" }), { code: "INVALID_PARENT" });
  const plan = await initializer.plan(input);
  await assert.rejects(initializer.create({ ...input, expectedPreviewHash: "" }), { code: "PREVIEW_REQUIRED" });
  await assert.rejects(initializer.create({ ...input, expectedPreviewHash: "0".repeat(64) }), { code: "PREVIEW_CHANGED" });
  await fs.writeFile(input.sourcePath, fixtureSource + "\n来源已变更\n");
  await assert.rejects(initializer.create({ ...input, expectedPreviewHash: plan.previewHash }), { code: "PREVIEW_CHANGED" });
  await fs.writeFile(input.sourcePath, fixtureSource.replace("## 目录结构", "## 已修改目录"));
  await assert.rejects(initializer.plan(input), { code: "SOURCE_STRUCTURE_INVALID" });
  await assert.rejects(fs.lstat(plan.target), { code: "ENOENT" });
  await fs.writeFile(input.sourcePath, fixtureSource.replace("  内容产品/", "  ../escape/"));
  await assert.rejects(initializer.plan(input));
});

test("父目录/目标/来源符号链接与超限来源拒绝", async () => {
  const input = await fixture();
  const initializer = new KnowledgeInitializer(input.sourcePath);
  const link = path.join(input.parentDirectory, "linked-parent");
  await fs.symlink(input.parentDirectory, link, "dir");
  await assert.rejects(initializer.plan({ ...input, parentDirectory: link }), { code: "PARENT_FORBIDDEN" });
  const plan = await initializer.plan(input);
  await fs.symlink(input.parentDirectory, path.join(input.parentDirectory, input.name), "dir");
  await assert.rejects(initializer.plan(input), { code: "TARGET_EXISTS" });
  await assert.rejects(initializer.create({ ...input, expectedPreviewHash: plan.previewHash }), { code: "TARGET_EXISTS" });
  const sourceDirectory = path.join(input.parentDirectory, "source-link"); await fs.mkdir(sourceDirectory);
  const sourceLink = path.join(sourceDirectory, "SKILL.md"); await fs.symlink(input.sourcePath, sourceLink);
  await assert.rejects(new KnowledgeInitializer(sourceLink).plan({ ...input, name: "第二个库" }), { code: "SOURCE_INVALID" });
  await fs.writeFile(input.sourcePath, "x".repeat(256 * 1024 + 1));
  await assert.rejects(initializer.plan({ ...input, name: "第三个库" }), { code: "SOURCE_INVALID" });
});

test("中途写入失败报告所有已创建路径，保留部分文件，不返回成功或自动删除", async () => {
  const input = await fixture();
  class FailingInitializer extends KnowledgeInitializer {
    writes = 0;
    protected override async writeTemplate(handle: FileHandle, content: string) {
      if (++this.writes === 2) { await handle.writeFile("partial"); throw Object.assign(new Error("fixture IO failure"), { code: "EIO" }); }
      await super.writeTemplate(handle, content);
    }
  }
  const initializer = new FailingInitializer(input.sourcePath);
  const plan = await initializer.plan(input);
  await assert.rejects(initializer.create({ ...input, expectedPreviewHash: plan.previewHash }), (error: unknown) => {
    assert.ok(error instanceof KnowledgeInitializerError);
    assert.equal(error.code, "CREATE_FAILED");
    assert.equal(error.target, plan.target);
    assert.ok(error.partialCreatedPaths.includes(plan.target));
    assert.ok(error.partialCreatedPaths.includes(path.join(plan.target, "_templates/通用记录.md")));
    assert.equal(error.partialCreatedPaths.length, 1 + plan.directories.length + 2);
    return true;
  });
  assert.equal(await fs.readFile(path.join(plan.target, "_templates/通用记录.md"), "utf8"), "partial");
  assert.equal((await fs.lstat(plan.target)).isDirectory(), true);
  await assert.rejects(fs.lstat(path.join(plan.target, "_templates/项目更新.md")), { code: "ENOENT" });
});

test("预览绑定父目录身份，同路径父目录替换后旧 hash 拒绝且零写入", async () => {
  const input = await fixture();
  const initializer = new KnowledgeInitializer(input.sourcePath);
  const plan = await initializer.plan(input);
  await fs.rename(input.parentDirectory, input.parentDirectory + "-original");
  await fs.mkdir(input.parentDirectory);
  await fs.writeFile(input.sourcePath, fixtureSource);
  const before = await fs.readdir(input.parentDirectory);
  const next = await initializer.plan(input);
  assert.equal(next.sourceHash, plan.sourceHash);
  assert.notEqual(next.previewHash, plan.previewHash);
  assert.equal("parentIdentity" in next, false);
  await assert.rejects(initializer.create({ ...input, expectedPreviewHash: plan.previewHash }), (error: unknown) => {
    assert.ok(error instanceof KnowledgeInitializerError);
    assert.equal(error.code, "PREVIEW_CHANGED"); assert.equal(error.target, plan.target);
    assert.deepEqual(error.partialCreatedPaths, []); return true;
  });
  assert.deepEqual(await fs.readdir(input.parentDirectory), before);
  await assert.rejects(fs.lstat(plan.target), { code: "ENOENT" });
});

test("有效计划后源再次改变，零创建错误仍携带 target", async () => {
  const input = await fixture();
  const plan = await new KnowledgeInitializer(input.sourcePath).plan(input);
  class SourceChangedInitializer extends KnowledgeInitializer {
    override async plan(value: Parameters<KnowledgeInitializer["plan"]>[0]) {
      const result = await super.plan(value);
      await fs.appendFile(input.sourcePath, "\nfixture source changed after plan\n");
      return result;
    }
  }
  await assert.rejects(new SourceChangedInitializer(input.sourcePath).create({ ...input, expectedPreviewHash: plan.previewHash }), (error: unknown) => {
    assert.ok(error instanceof KnowledgeInitializerError);
    assert.equal(error.code, "SOURCE_CHANGED"); assert.equal(error.target, plan.target);
    assert.deepEqual(error.partialCreatedPaths, []); return true;
  });
  await assert.rejects(fs.lstat(plan.target), { code: "ENOENT" });
});
