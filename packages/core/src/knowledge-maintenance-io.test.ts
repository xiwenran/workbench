import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { KnowledgeLibrary } from "./knowledge-library.js";
import { KnowledgeMaintenanceMover, maintenanceUnchanged } from "./knowledge-maintenance-io.js";

async function fixture() {
  const base = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "knowledge-maintenance-20261013-move-")), root = path.join(base, "vault"), app = path.join(base, "app");
  for (const directory of ["分享/草稿", "分享/已发布"]) await fs.mkdir(path.join(root, directory), { recursive: true });
  const sourcePath = "分享/草稿/完整原文.md", targetPath = "分享/已发布/完整原文.md", bytes = Buffer.from("\uFEFF# 完整原文\r\n换行和正文\r\n末尾无换行");
  await fs.writeFile(path.join(root, sourcePath), bytes); const library = new KnowledgeLibrary(app); const registered = await library.register({ root, allowedDirectories: ["分享"], enabled: true, readonly: true as const }); const connection = registered.connection!;
  const source = await library.snapshotAppendTarget(sourcePath, connection), target = await library.validateCreateTarget(targetPath, connection);
  return { base, root, library, connection, source, target, bytes, guard: () => maintenanceUnchanged(library, connection, [source]) };
}

test("同卷原子无覆盖归档：源消失、目标原inode和全文字节相同", async () => {
  const f = await fixture(); let started = false; await new KnowledgeMaintenanceMover().move(f.library, f.connection, f.source, f.target, f.guard, () => { started = true; });
  assert.equal(started, true); await assert.rejects(fs.lstat(f.source.target), { code: "ENOENT" }); assert.deepEqual(await fs.readFile(f.target.target), f.bytes); const stat = await fs.stat(f.target.target); assert.equal(stat.ino, f.source.identity.ino);
});

test("最后身份检查之后编辑器替换源：替代数据被保留，结果未核验，绝不unlink未知对象", async () => {
  const f = await fixture(), replacement = "新的尚未备份内容"; let invoked = 0;
  class ReplacedSource extends KnowledgeMaintenanceMover {
    protected override async beforeCommit(guard: () => Promise<void>) { await guard(); invoked++; await fs.rename(f.source.target, f.source.target + "-original"); await fs.writeFile(f.source.target, replacement); }
  }
  await assert.rejects(new ReplacedSource().move(f.library, f.connection, f.source, f.target, f.guard, () => {}), /对象、全文或目录核对失败/);
  assert.equal(invoked, 1); assert.equal(await fs.readFile(f.target.target, "utf8"), replacement); assert.deepEqual(await fs.readFile(f.source.target + "-original"), f.bytes); await assert.rejects(fs.lstat(f.source.target), { code: "ENOENT" });
});

test("最后提交前目标出现：原子EXCL拒绝覆盖，源和其它目标全文都保留", async () => {
  const f = await fixture(); class TargetCollision extends KnowledgeMaintenanceMover { protected override async beforeCommit(guard: () => Promise<void>) { await guard(); await fs.writeFile(f.target.target, "其它目标"); } }
  await assert.rejects(new TargetCollision().move(f.library, f.connection, f.source, f.target, f.guard, () => {})); assert.deepEqual(await fs.readFile(f.source.target), f.bytes); assert.equal(await fs.readFile(f.target.target, "utf8"), "其它目标");
});

test("移动不支持的环境明确不可用，源保持；源软链/硬链替换也拒绝", async () => {
  const f = await fixture(); await assert.rejects(new KnowledgeMaintenanceMover([path.join(f.base, "no-python")]).move(f.library, f.connection, f.source, f.target, f.guard, () => {}), /归档不可用/); assert.deepEqual(await fs.readFile(f.source.target), f.bytes);
  for (const link of ["soft", "hard"] as const) {
    const g = await fixture(); await fs.rename(g.source.target, g.source.target + "-original"); if (link === "soft") await fs.symlink(g.source.target + "-original", g.source.target); else await fs.link(g.source.target + "-original", g.source.target);
    await assert.rejects(new KnowledgeMaintenanceMover().move(g.library, g.connection, g.source, g.target, g.guard, () => {})); assert.deepEqual(await fs.readFile(g.source.target), g.bytes); await assert.rejects(fs.lstat(g.target.target), { code: "ENOENT" });
  }
});
