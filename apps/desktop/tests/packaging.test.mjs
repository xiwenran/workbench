import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import path from "node:path";
import JSZip from "jszip";
import { archiveDirectory } from "../../../scripts/package-desktop.mjs";

test("跨平台 ZIP 保留中文、UTF8 标记、CRC、可执行权限和 Mac 符号链接", async () => {
  const runRoot = await fs.mkdtemp(path.resolve(".tmp/electron-phase1/archive-check-"));
  const source = path.join(runRoot, "工作台");
  await fs.mkdir(source);
  await fs.writeFile(path.join(source, "中文稿件.txt"), "原文内容\n", { mode: 0o640 });
  await fs.writeFile(path.join(source, "Tuyan"), "executable", { mode: 0o755 });
  // 流按当前文件打开，完整 Electron 包不会一次占用上千个文件描述符。
  for (let i = 0; i < 160; i++) await fs.writeFile(path.join(source, `resource-${i}.txt`), String(i));
  if (process.platform !== "win32") await fs.symlink("中文稿件.txt", path.join(source, "链接"));
  const archive = path.join(runRoot, "工作台.zip");
  await archiveDirectory(source, archive);
  const bytes = await fs.readFile(archive);
  assert.equal(bytes.readUInt16LE(6) & 0x800, 0x800);
  const zip = await JSZip.loadAsync(bytes, { checkCRC32: true });
  assert.equal(await zip.file("工作台/中文稿件.txt").async("string"), "原文内容\n");
  assert.equal(zip.file("工作台/Tuyan").unixPermissions & 0o777, 0o755);
  if (process.platform !== "win32") {
    assert.equal(zip.file("工作台/链接").unixPermissions & 0o170000, 0o120000);
    assert.equal(await zip.file("工作台/链接").async("string"), "中文稿件.txt");
  }
  assert.equal(zip.file("工作台/Tuyan").unixPermissions & 0o170000, 0o100000);
  assert.equal(await zip.file("工作台/resource-159.txt").async("string"), "159");
});
