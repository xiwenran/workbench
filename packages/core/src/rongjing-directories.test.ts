import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { RongjingDirectories, rongjingDirectorySlot } from "./rongjing-directories.js";

test("融景目录在重新打开后的独立实例中按用途回读", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "rongjing-directories-"));
  try {
    const memory = new RongjingDirectories(root);
    const incoming = path.join(root, "课件");
    const output = path.join(root, "导出");
    await Promise.all([memory.remember("office-input", incoming), memory.remember("office-output", output)]);
    const reopened = new RongjingDirectories(root);
    assert.equal(await reopened.get("office-input"), incoming);
    assert.equal(await reopened.get("office-output"), output);
    assert.equal(await reopened.get("batch-output"), undefined);
    assert.throws(() => rongjingDirectorySlot("unexpected"), /路径类型无效/);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});
