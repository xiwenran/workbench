import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { backupThreadFileToTrash } from "./conversation-trash-backup.js";

async function fixture() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "trash-backup-")));
  const home = path.join(root, "home"), trash = path.join(root, "trash");
  await fs.mkdir(path.join(home, "archived_sessions"), { recursive: true });
  return { root, home, trash };
}

test("删除前把记录文件复制进废纸篓，原文件保持不动，重名自动加序号", async () => {
  const { home, trash } = await fixture();
  const file = path.join(home, "archived_sessions", "rollout-1.jsonl");
  await fs.writeFile(file, "{\"a\":1}\n");
  const first = await backupThreadFileToTrash({ home, threadId: "t1", threadPath: file, trashDir: trash });
  const second = await backupThreadFileToTrash({ home, threadId: "t1", threadPath: file, trashDir: trash });
  assert.notEqual(first, second);
  assert.equal(await fs.readFile(first, "utf8"), "{\"a\":1}\n");
  assert.equal(await fs.readFile(file, "utf8"), "{\"a\":1}\n");
});

test("目录外、非 jsonl、链接、缺失路径一律拒绝，不写入废纸篓", async () => {
  const { root, home, trash } = await fixture();
  const outside = path.join(root, "other.jsonl"); await fs.writeFile(outside, "x");
  const wrongExt = path.join(home, "archived_sessions", "a.txt"); await fs.writeFile(wrongExt, "x");
  const real = path.join(home, "archived_sessions", "r.jsonl"); await fs.writeFile(real, "x");
  const link = path.join(home, "archived_sessions", "l.jsonl"); await fs.symlink(outside, link);
  for (const threadPath of [outside, wrongExt, link, undefined, "relative.jsonl", path.join(home, "archived_sessions", "..", "r.jsonl")]) {
    await assert.rejects(backupThreadFileToTrash({ home, threadId: "t", threadPath, trashDir: trash }));
  }
  await assert.rejects(fs.readdir(trash));
  assert.ok(await backupThreadFileToTrash({ home, threadId: "t", threadPath: real, trashDir: trash }));
});
