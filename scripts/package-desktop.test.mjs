import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { macSigningOptions } from "./package-desktop.mjs";
import { desktopRuntimeDirectory } from "./prepare-codex-runtime.mjs";

test("签名忽略官方引擎完整目录，仍签Electron宿主与Framework helpers", () => {
  const app = path.resolve(".tmp/图言.app");
  const options = macSigningOptions(app);
  const ignore = options.ignore[0];
  for (const relative of ["bin/codex", "bin/codex-code-mode-host", "codex-resources/voice/lib/libffi.8.dylib", "codex-path/rg"]) {
    assert.equal(ignore(path.join(app, "Contents/Resources/app/resources/vendor/codex/darwin-arm64", relative)), true);
  }
  for (const relative of ["", "Contents/MacOS/Tuyan", "Contents/Frameworks/Electron Framework.framework", "Contents/Frameworks/图言 Helper.app"]) {
    assert.equal(ignore(path.join(app, relative)), false);
  }
  assert.equal(options.identity, "-");
  assert.equal(options.identityValidation, false);
  assert.equal(options.strictVerify, true);
  assert.equal(options.preEmbedProvisioningProfile, false);
  assert.equal(options.optionsForFile().hardenedRuntime, false);
});

test("本机候选保持默认入口，另一平台使用独立候选目录", () => {
  const root = path.resolve(".");
  assert.equal(desktopRuntimeDirectory(root, process.platform, process.arch), path.join(root, "apps/desktop/dist/package"));
  const otherPlatform = process.platform === "win32" ? "darwin" : "win32";
  assert.equal(desktopRuntimeDirectory(root, otherPlatform, "x64"), path.join(root, `apps/desktop/dist/package-${otherPlatform}-x64`));
  assert.notEqual(desktopRuntimeDirectory(root, "darwin", "arm64"), desktopRuntimeDirectory(root, "win32", "x64"));
});
