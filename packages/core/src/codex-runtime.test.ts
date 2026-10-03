import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import manifest from "../../../vendor/codex/manifest.json" with { type: "json" };
import { codexAppServerArgs, codexChildEnv, CodexRuntimeUnavailableError, resolveBundledCodexRuntime } from "./codex-runtime.js";

const runtime = { source: "bundled" as const, platform: "darwin", arch: "arm64", executablePath: "/fixed/bin/codex",
  codexHome: "/app-data/codex", version: "0.160.0" };

test("子进程仅继承系统环境，清除旧身份、路由和服务 token", () => {
  const parent = { PATH: "/usr/bin", HOME: "/home/user", HTTPS_PROXY: "http://proxy:1234", SYSTEMROOT: "C:\\Windows",
    OPENAI_API_KEY: "old", OPENAI_BASE_URL: "http://third-party", OPENAI_MODEL: "old", CODEX_HOME: "/old",
    CODEX_MANAGED_PACKAGE_ROOT: "/old-package", CODEX_API_KEY: "old", CHATGPT_ACCESS_TOKEN: "old",
    TUYAN_SESSION_TOKEN: "old", CONTENT_WORKBENCH_SESSION_TOKEN: "old", ELECTRON_RUN_AS_NODE: "1", NODE_OPTIONS: "--import custom-loader" };
  assert.deepEqual(codexChildEnv(runtime, parent), { PATH: "/fixed/codex-path:/usr/bin", HOME: "/home/user", HTTPS_PROXY: "http://proxy:1234",
    SYSTEMROOT: "C:\\Windows", CODEX_HOME: "/app-data/codex" });
  assert.equal(parent.CODEX_HOME, "/old");
  assert.ok(codexAppServerArgs.includes('forced_login_method="chatgpt"'));
  assert.ok(codexAppServerArgs.includes('model_provider="openai"'));
  assert.deepEqual(codexAppServerArgs.slice(-3), ["app-server", "--listen", "stdio://"]);
});

test("固定发布清单含两平台官方完整资源与所有Windows辅助程序", () => {
  assert.equal(manifest.version, "0.160.0");
  assert.deepEqual(Object.keys(manifest.targets).sort(), ["darwin-arm64", "win32-x64"]);
  const windows = manifest.targets["win32-x64"];
  for (const file of ["bin/codex.exe", "bin/codex-code-mode-host.exe", "codex-resources/codex-command-runner.exe",
    "codex-resources/codex-windows-sandbox-setup.exe", "codex-path/rg.exe", "codex-resources/voice/NOTICE.md"]) {
    assert.match(windows.files[file as keyof typeof windows.files], /^[a-f0-9]{64}$/);
  }
});

test("不支持的平台和缺资源返回Unavailable，已有系统CLI也不回退", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-runtime-test-"));
  await assert.rejects(resolveBundledCodexRuntime({ resourceRoot: directory, codexHome: path.join(directory, "home"), platform: "linux", arch: "x64" }), CodexRuntimeUnavailableError);
  await assert.rejects(resolveBundledCodexRuntime({ resourceRoot: directory, codexHome: path.join(directory, "home"), platform: "darwin", arch: "arm64" }), (error: unknown) =>
    error instanceof CodexRuntimeUnavailableError && error.code === "CODEX_RUNTIME_UNAVAILABLE");
  await assert.rejects(fs.access(path.join(directory, "home")));
});

test("损坏的固定入口拒绝执行，不读取home中的身份文件", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-runtime-corrupt-"));
  await fs.mkdir(path.join(directory, "vendor/codex/darwin-arm64/bin"), { recursive: true });
  await fs.writeFile(path.join(directory, "vendor/codex/darwin-arm64/bin/codex"), "invalid");
  await assert.rejects(resolveBundledCodexRuntime({ resourceRoot: directory, codexHome: path.join(directory, "home"), platform: "darwin", arch: "arm64" }), CodexRuntimeUnavailableError);
});
