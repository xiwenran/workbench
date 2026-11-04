import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { macSigningOptions, protectedRuntimeCopyHook, requiredMacSigningIdentity, assertMacSigningIdentityAvailable, packageChannelOptions, signingIdentityForChannel } from "./package-desktop.mjs";
import { parseDesignatedRequirement } from "./check-protected.mjs";
import { desktopRuntimeDirectory } from "./prepare-codex-runtime.mjs";

test("签名忽略官方引擎完整目录，仍签Electron宿主与Framework helpers", () => {
  const app = path.resolve(".tmp/工作台.app");
  const identity = "a".repeat(40);
  const options = macSigningOptions(app, identity);
  const ignore = options.ignore[0];
  for (const relative of ["bin/codex", "bin/codex-code-mode-host", "codex-resources/voice/lib/libffi.8.dylib", "codex-path/rg"]) {
    assert.equal(ignore(path.join(app, "Contents/Resources/app/resources/vendor/codex/darwin-arm64", relative)), true);
  }
  for (const relative of ["", "Contents/MacOS/Tuyan", "Contents/Frameworks/Electron Framework.framework", "Contents/Frameworks/工作台 Helper.app"]) {
    assert.equal(ignore(path.join(app, relative)), false);
  }
  assert.equal(options.identity, identity);
  assert.equal(options.identityValidation, true);
  assert.equal(options.strictVerify, true);
  assert.equal(options.preEmbedProvisioningProfile, false);
  assert.equal(options.optionsForFile().hardenedRuntime, false);
});

test("macOS 无证书时允许个人临时签名，指定证书时仍校验身份", () => {
  assert.throws(() => requiredMacSigningIdentity(undefined), /固定代码签名身份/);
  assert.throws(() => requiredMacSigningIdentity("-"), /固定代码签名身份/);
  assert.equal(macSigningOptions(path.resolve(".tmp/工作台.app")).identity, "-");
  assert.equal(macSigningOptions(path.resolve(".tmp/工作台.app")).identityValidation, false);
  assert.equal(requiredMacSigningIdentity("B".repeat(40)), "B".repeat(40));
  assert.throws(() => assertMacSigningIdentityAvailable("B".repeat(40), "0 valid identities found"), /没有可用/);
  assert.doesNotThrow(() => assertMacSigningIdentityAvailable("B".repeat(40), `  1) ${"B".repeat(40)} "工作台本机签名"`));
  assert.equal(parseDesignatedRequirement(`# designated => cdhash H"${"a".repeat(40)}"\n`), `cdhash H"${"a".repeat(40)}"`);
  assert.equal(parseDesignatedRequirement('designated => identifier "com.example.app" and anchor apple\n'), 'identifier "com.example.app" and anchor apple');
});

test('候选包独立身份，正式包须显式通道；允许个人签名但不吞掉无效证书', () => {
  assert.equal(packageChannelOptions([], { channel: 'candidate' }).name, '工作台候选');
  assert.equal(packageChannelOptions([], { channel: 'candidate' }).appId, 'com.xili.contentworkbench.candidate');
  assert.equal(packageChannelOptions(['--channel=production'], { channel: 'production' }).appId, 'com.xili.contentworkbench');
  assert.throws(() => packageChannelOptions([], { channel: 'production' }), /通道不一致/);
  assert.throws(() => packageChannelOptions(['--channel=production'], { channel: 'candidate' }), /通道不一致/);
  assert.throws(() => packageChannelOptions([], {}), /通道不一致/);
  assert.equal(signingIdentityForChannel('candidate', undefined), '');
  for (const channel of ['candidate', 'production']) {
    for (const value of [undefined, '']) assert.equal(signingIdentityForChannel(channel, value), '');
    for (const value of ['-', ' ', 'invalid']) assert.throws(() => signingIdentityForChannel(channel, value), /固定代码签名身份/);
    assert.equal(macSigningOptions(path.resolve('.tmp/工作台.app'), signingIdentityForChannel(channel)).identity, '-');
    assert.equal(macSigningOptions(path.resolve('.tmp/工作台.app'), signingIdentityForChannel(channel)).strictVerify, true);
  }
  assert.throws(() => signingIdentityForChannel('unknown'), /未知打包通道/);
  assert.equal(signingIdentityForChannel('production', 'a'.repeat(40)), 'a'.repeat(40));
});

test("本机候选保持默认入口，另一平台使用独立候选目录", () => {
  const root = path.resolve(".");
  assert.equal(desktopRuntimeDirectory(root, process.platform, process.arch), path.join(root, "apps/desktop/dist/package"));
  const otherPlatform = process.platform === "win32" ? "darwin" : "win32";
  assert.equal(desktopRuntimeDirectory(root, otherPlatform, "x64"), path.join(root, `apps/desktop/dist/package-${otherPlatform}-x64`));
  assert.notEqual(desktopRuntimeDirectory(root, "darwin", "arm64"), desktopRuntimeDirectory(root, "win32", "x64"));
});


import fs from "node:fs/promises";
import { protectedFuses } from "./protection-config.mjs";
import { FuseV1Options } from "@electron/fuses";
import { validateArchiveEntries, validatePlistIntegrity, verifyResearchSkill } from "./check-protected.mjs";
import {validateVideoEntries} from './check-protected.mjs';
import {videoSourceFiles,verifyVideoSources,prepareVideoRuntime} from './prepare-video-runtime.mjs';

test("随包采集说明固定文件清单和内容摘要", async () => {
  const { tmpdir } = await import("node:os");
  const { createHash } = await import("node:crypto");
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), "research-skill-")));
  await fs.mkdir(path.join(root, "references"));
  const files = ["SKILL.md", "references/capabilities.md"];
  const expected = Object.fromEntries(files.map(file => [file, createHash("sha256").update(file).digest("hex")]));
  await Promise.all(files.map(file => fs.writeFile(path.join(root, file), file)));
  await verifyResearchSkill(root, expected);
  await fs.writeFile(path.join(root, "SKILL.md"), "changed");
  await assert.rejects(verifyResearchSkill(root, expected), /摘要不符/);
});

test("保护签名仍忽略外置官方引擎，宿主保持签名", () => {
  const app = path.resolve(".tmp/工作台.app");
  const ignore = macSigningOptions(app, "a".repeat(40)).ignore[0];
  assert.equal(ignore(path.join(app, "Contents/Resources/runtime-resources/vendor/codex/darwin-arm64/bin/codex")), true);
  assert.equal(ignore(path.join(app, "Contents/Resources/app.asar")), false);
  assert.equal(ignore(path.join(app, "Contents/Resources/runtime-resources/rongjing/darwin-arm64/tuyan-rongjing-worker")), true);
  assert.equal(ignore(path.join(app, "Contents/Frameworks/Electron Framework.framework")), false);
  assert.equal(ignore(path.join(app,'Contents/Resources/runtime-resources/video/python-packages/library.so')),true);
  assert.equal(ignore(path.join(app,'Contents/Resources/runtime-resources/node_modules/@napi-rs/canvas-darwin-arm64/skia.darwin-arm64.node')),true);
  assert.equal(ignore(path.join(app,'Contents/Resources/runtime-resources/bin/ffmpeg')),true);
  assert.equal(ignore(path.join(app,'Contents/Resources/runtime-resources/computer-use/darwin-arm64/bin/cua-driver')),true);
  assert.equal(ignore(path.join(app,'Contents/Resources/app/resources/computer-use/darwin-arm64/node_modules/native.node')),true);
  assert.equal(ignore(path.join(app,'Contents/Resources/app/dist/server.mjs')),false);
});

test('视频静态资源严格匹配固定清单，额外源码或缺项仍被拒绝',()=>{
  const manifest={files:{...Object.fromEntries(videoSourceFiles.map(file=>[file,'hash'])),'node_modules/@napi-rs/canvas/index.d.ts':'hash','video/ffmpeg-LICENSE.txt':'hash','bin/ffmpeg':'hash'}};
  const valid=[...Object.keys(manifest.files),'video/runtime-manifest.json','echo/manifest.json'];
  assert.doesNotThrow(()=>validateVideoEntries(valid,manifest));
  assert.throws(()=>validateVideoEntries([...valid,'node_modules/private/source.ts'],manifest),/清单外/);
  assert.throws(()=>validateVideoEntries(valid.filter(file=>file!=='bin/ffmpeg'),manifest),/缺项/);
  const forged={files:{...manifest.files,'scripts/video/extra.ts':'hash'}};
  assert.throws(()=>validateVideoEntries([...valid,'scripts/video/extra.ts'],forged),/清单外/);
  for(const file of ['tools/handdraw-production/assets/extra.py','skills/ip-handdraw-video/extra.sh'])assert.throws(()=>validateVideoEntries([...valid,file],{files:{...manifest.files,[file]:'hash'}}),/清单外/);
  for(const file of ['tools/other/private.txt','skills/other/SKILL.md'])assert.throws(()=>validateVideoEntries([...valid,file],manifest),/清单外/);
});

test('构建在复制和下载前拒绝额外视频源码与来源链接',async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'video-source-gate-'));
  for(const relative of videoSourceFiles){const file=path.join(root,relative);await fs.mkdir(path.dirname(file),{recursive:true});await fs.writeFile(file,'fixture');}
  await verifyVideoSources(root);
  await fs.writeFile(path.join(root,'scripts/video/extra.ts'),'extra source');
  const output=path.join(root,'output');
  await assert.rejects(prepareVideoRuntime({sourceRoot:root,resourceRoot:output}),/清单外/);
  await assert.rejects(fs.access(output),{code:'ENOENT'});
  const linked=path.join(root,'linked');await fs.mkdir(path.join(linked,'scripts'),{recursive:true});
  await fs.symlink(path.join(root,'scripts/video'),path.join(linked,'scripts/video'));
  await assert.rejects(verifyVideoSources(linked),/符号链接/);
});

test("ASAR 允许清单拒绝源码、外置脚本和缺失入口", () => {
  const valid = ["/package.json", "/build-info.json", "/dist/main.mjs", "/dist/preload.cjs", "/dist/server.mjs", "/dist/notes-renderer.js", "/resources/web/dist/index.html"];
  assert.equal(validateArchiveEntries(valid).length, valid.length);
  for (const extra of ["/src/main.ts", "/resources/vendor/codex/bin/codex", "/resources/web/dist/index.js.map", "/resources/web/dist/tests/debug.js", "/resources/web/dist/previews/baoyu-cover-image/blueprint-tech.png", "/resources/web/dist/previews/preview-prompts-other.json"]) assert.throws(() => validateArchiveEntries([...valid, extra]));
  assert.equal(validateArchiveEntries([...valid,"/resources/web/dist/workflow-previews/cards-list.svg"]).length,valid.length+1);
  assert.throws(() => validateArchiveEntries(valid.slice(1)), /缺少入口/);
});

test("fuses 保留真实 Node 执行依赖，启用主壳完整性，签名发生在 fuse 改写后", async () => {
  assert.equal(protectedFuses[FuseV1Options.RunAsNode], true);
  assert.equal(protectedFuses[FuseV1Options.EnableNodeOptionsEnvironmentVariable], false);
  assert.equal(protectedFuses[FuseV1Options.EnableNodeCliInspectArguments], false);
  assert.equal(protectedFuses[FuseV1Options.EnableEmbeddedAsarIntegrityValidation], true);
  assert.equal(protectedFuses[FuseV1Options.OnlyLoadAppFromAsar], true);
  const source = await fs.readFile(new URL("./package-desktop.mjs", import.meta.url), "utf8");
  assert.ok(source.indexOf("await flipFuses(appPath") < source.indexOf("await finalizeMacBundle(appPath"));
  assert.ok(source.indexOf("await finalizeMacBundle(appPath") < source.indexOf("await inspectProtectedPackage(appPath"));
});


import os from "node:os";
import { createHash } from "node:crypto";
import { createPackage, getRawHeader } from "@electron/asar";
test("保护资源实际复制保留精确相对链接，目标属于新应用资源", async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-worker-copy-")));
  const external = path.join(root, "external");
  const relative = "Python.framework/Versions/3.13/Python";
  const internal = path.join(external, "rongjing/darwin-arm64/_internal");
  await fs.mkdir(path.dirname(path.join(internal, relative)), { recursive: true });
  await fs.writeFile(path.join(internal, relative), "fixed python fixture");
  await fs.symlink(relative, path.join(internal, "Python"));
  const buildPath = path.join(root, "Electron.app/Contents/Resources/app");
  await fs.mkdir(buildPath, { recursive: true });
  await protectedRuntimeCopyHook(external)({ buildPath });
  const copied = path.join(path.dirname(buildPath), "runtime-resources/rongjing/darwin-arm64/_internal");
  assert.equal(await fs.readlink(path.join(copied, "Python")), relative);
  assert.equal(await fs.realpath(path.join(copied, "Python")), path.join(copied, relative));
  assert.notEqual(await fs.realpath(path.join(copied, "Python")), await fs.realpath(path.join(internal, "Python")));
  assert.equal(createHash("sha256").update(await fs.readFile(path.join(copied, relative))).digest("hex"), createHash("sha256").update(await fs.readFile(path.join(internal, relative))).digest("hex"));
});
test("macOS 完整性核对真实 ASAR header，缺条目与错误摘要必须拒绝", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-integrity-"));
  const stage = path.join(root, "stage");
  await fs.mkdir(stage);
  await fs.writeFile(path.join(stage, "package.json"), JSON.stringify({ main: "main.js" }));
  await fs.writeFile(path.join(stage, "main.js"), "console.log('fixture');");
  const archive = path.join(root, "app.asar");
  await createPackage(stage, archive);
  const { headerString } = getRawHeader(archive);
  const hash = createHash("sha256").update(headerString).digest("hex");
  const valid = { ElectronAsarIntegrity: { "Resources/app.asar": { algorithm: "SHA256", hash } } };
  assert.equal(validatePlistIntegrity(headerString, valid).hash, hash);
  for (const plist of [{}, { ElectronAsarIntegrity: {} }, { ElectronAsarIntegrity: { "Resources/app.asar": { algorithm: "SHA256", hash: "0".repeat(64) } } }, { ElectronAsarIntegrity: { "Resources/app.asar": { algorithm: "SHA256", hash: createHash("sha256").update(await fs.readFile(archive)).digest("hex") } } }]) assert.throws(() => validatePlistIntegrity(headerString, plist), /完整性/);
});
