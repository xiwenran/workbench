import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

test("桌面正式资源只复制静态Echo适配器，与源码字节一致", async () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const source = await fs.readFile(new URL("./build-desktop.mjs", import.meta.url), "utf8");
  const start = source.indexOf('const resourceRoot = path.join(runtime, "resources");');
  const end = source.indexOf('await fs.cp(path.join(root, "web/dist")', start);
  assert.ok(start >= 0 && end > start);
  // 执行实际构建脚本的纯资源步骤，避免启动引擎准备、打包或下载。
  const runtime = await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-echo-build-"));
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  await new AsyncFunction("fs", "path", "runtime", "root", source.slice(start, end))(fs, path, runtime, root);
  const destination = path.join(runtime, "resources/echo");
  assert.deepEqual(await fs.readdir(destination), ["echo-hook-runner.py"]);
  assert.deepEqual(await fs.readFile(path.join(destination, "echo-hook-runner.py")), await fs.readFile(path.join(root, "packages/core/src/echo-hook-runner.py")));
});
