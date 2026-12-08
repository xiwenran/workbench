import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { isBuiltin } from "node:module";
import { tsImport } from 'tsx/esm/api';

test('保护构建从仓库读取原生引擎，保持冻结源码目录封闭', async () => {
  const source = await fs.readFile(new URL('./build-desktop.mjs', import.meta.url), 'utf8');
  const line = source.split('\n').find(line => line.startsWith('const codexSource ='));
  const resolve = new (Object.getPrototypeOf(async function () {}).constructor)(
    'mode', 'path', 'repositoryRoot', 'root', 'codexManifest', 'codexPlatform', 'codexArch', 'prepareCodexRuntime',
    `${line}\nreturn codexSource;`);
  const args = [path, '/repository', '/frozen/source', { version: '0.163.0' }, 'darwin', 'arm64', async () => '/prepared'];
  assert.equal(await resolve({ protectedMode: true }, ...args), '/repository/vendor/codex/0.163.0/darwin-arm64');
  assert.equal(await resolve({ lightMode: true }, ...args), null);
  assert.equal(await resolve({}, ...args), '/prepared');
});

test('桌面 ESM 主进程实际支持组件 ZIP 的 Node 流式解包', async () => {
  const { nodeEsmBanner } = await import('./protection-config.mjs');
  const source = await fs.readFile(new URL('./build-desktop.mjs', import.meta.url), 'utf8');
  assert.match(source.split('\n').find(line => line.includes('outfile: path.join(runtime, "dist/main.mjs")')), /banner: \{ js: nodeEsmBanner \}/);
  const directory = await fs.mkdtemp(path.resolve('.tmp/zip-esm-regression-'));
  const file = path.join(directory, 'main.mjs');
  await build({ stdin: { contents: `import JSZip from 'jszip'; import { Readable } from 'node:stream';
    const zip = new JSZip(); zip.file('check.txt', 'component payload');
    const archive = await zip.generateAsync({type:'nodebuffer'});
    const loaded = await JSZip.loadAsync(archive); const chunks = [];
    for await (const chunk of new Readable().wrap(loaded.file('check.txt').nodeStream())) chunks.push(chunk);
    export const payload = Buffer.concat(chunks).toString();`, resolveDir: process.cwd() },
    bundle: true, platform: 'node', format: 'esm', outfile: file, banner: { js: nodeEsmBanner } });
  assert.equal((await import(pathToFileURL(file).href)).payload, 'component payload');
});

test('构建实际写入固定通道与候选名称，并保持原保护参数可解析', async () => {
  const { desktopBuildChannel, desktopIdentity } = await tsImport('../apps/desktop/src/desktop-profile.ts', import.meta.url);
  const source = await fs.readFile(new URL('./build-desktop.mjs', import.meta.url), 'utf8');
  const start = source.indexOf('const pkg = JSON.parse(');
  const end = source.indexOf('if (mode.protectedMode) {', start);
  assert.ok(start >= 0 && end > start);
  const parent = path.resolve('.tmp/daily-isolation-20261025/isolation');
  await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'build-info-'));
  await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ version: '1.0.0', description: 'fixture', author: 'fixture' }));
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const writeMetadata = new AsyncFunction('fs', 'path', 'root', 'runtime', 'mode', 'execFileSync', 'channel', 'identity', 'codexPlatform', 'codexArch', 'codexManifest', 'zhifaIntegration', 'runtimeComponents', 'frozenSource', source.slice(start, end));
  for (const channel of ['candidate', 'production']) {
    const runtime = path.join(root, channel);
    await fs.mkdir(runtime);
    await writeMetadata(fs, path, root, runtime, { protectedMode: false }, () => '1234567', channel, desktopIdentity(channel), 'darwin', 'arm64', { version: 'fixture' }, {});
    assert.equal(JSON.parse(await fs.readFile(path.join(runtime, 'build-info.json'), 'utf8')).channel, channel);
    assert.equal(JSON.parse(await fs.readFile(path.join(runtime, 'package.json'), 'utf8')).productName, desktopIdentity(channel).name);
  }
  const light = path.join(root, 'light'); await fs.mkdir(light);
  const runtimeComponents = { schemaVersion: 1, catalogPath: 'runtime-components/catalog.json', catalogSha256: 'b'.repeat(64), target: 'win32-x64', channel: 'candidate' };
  const frozenSource = { commit: 'a'.repeat(40), trackedFiles: 123 };
  await writeMetadata(fs, path, root, light, { isolatedMode: true, lightMode: true, runId: 'fixture', sourceCommit: frozenSource.commit }, () => { throw new Error('不可读取当前HEAD'); }, 'candidate', desktopIdentity('candidate'), 'win32', 'x64', { version: 'fixture' }, {}, runtimeComponents, frozenSource);
  const lightInfo = JSON.parse(await fs.readFile(path.join(light, 'build-info.json'), 'utf8'));
  assert.deepEqual(lightInfo.runtimeComponents, runtimeComponents);
  assert.equal(lightInfo.sourceCommit, frozenSource.commit);
  assert.equal(lightInfo.distributionMode, 'light');
  const options = desktopBuildChannel(['--protected', '--run-id=fixture', '--channel=candidate']);
  assert.equal(desktopBuildMode(root, options.argv).runId, 'fixture');
});

test("知发冻结工厂实际内嵌server，无原仓读取或第三方external", async () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const integration = await verifyZhifaIntegration(root);
  const result = await build({ stdin: { contents: 'export {createZhifaRuntime} from "tuyan:zhifa-integration";', resolveDir: root }, plugins: [zhifaIntegrationPlugin(integration)], bundle: true, platform: "node", format: "esm", target: "node24", write: false, metafile: true, logLevel: "silent" });
  assert.equal(result.outputFiles.length, 1);
  assert.ok(Object.keys(result.metafile.inputs).some((name) => name.endsWith("vendor/zhifa/integration-runtime.mjs")));
  assert.ok(Object.values(result.metafile.outputs).flatMap((item) => item.imports).every((item) => !item.external || isBuiltin(item.path)));
  assert.equal(result.outputFiles[0].text.includes('from "tuyan:zhifa-integration"'), false);
  assert.deepEqual(await verifyZhifaIntegration(root), integration);
});

test("知发冻结校验拒绝改写bundle、第三方external、失配适配源与链接", async () => {
  const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-zhifa-build-")));
  const vendor = path.join(root, "vendor/zhifa");
  await fs.mkdir(vendor, { recursive: true });
  await fs.mkdir(path.join(root, "scripts"));
  const original = await fs.readFile(path.join(repository, "vendor/zhifa/integration-manifest.json"));
  const manifest = JSON.parse(original.toString());
  const runtimePath = path.join(vendor, "integration-runtime.mjs");
  const manifestPath = path.join(vendor, "integration-manifest.json");
  const runtimeBytes = await fs.readFile(path.join(repository, "vendor/zhifa/integration-runtime.mjs"));
  for (const name of Object.keys(manifest.adapterSources)) await fs.copyFile(path.join(repository, "scripts", name), path.join(root, "scripts", name));
  await fs.writeFile(runtimePath, runtimeBytes);
  await fs.writeFile(manifestPath, original);
  await verifyZhifaIntegration(root);
  await fs.appendFile(runtimePath, "/* altered */");
  await assert.rejects(verifyZhifaIntegration(root), /业务资源摘要/);
  await fs.writeFile(runtimePath, runtimeBytes);
  const external = { ...manifest, externalImports: [...manifest.externalImports, "axios"] };
  await fs.writeFile(manifestPath, JSON.stringify(external));
  await assert.rejects(verifyZhifaIntegration(root), /运行依赖/);
  const extraSource = { ...manifest, sources: { ...manifest.sources, "private-source.js": "0".repeat(64) } };
  await fs.writeFile(manifestPath, JSON.stringify(extraSource));
  await assert.rejects(verifyZhifaIntegration(root), /原模块来源清单/);
  const fewerSources = { ...manifest, sources: { ...manifest.sources } };
  delete fewerSources.sources[Object.keys(fewerSources.sources)[0]];
  await fs.writeFile(manifestPath, JSON.stringify(fewerSources));
  await assert.rejects(verifyZhifaIntegration(root), /原模块来源清单/);
  const fewerExclusions = { ...manifest, exclusions: manifest.exclusions.filter((name) => name !== "private-settings") };
  await fs.writeFile(manifestPath, JSON.stringify(fewerExclusions));
  await assert.rejects(verifyZhifaIntegration(root), /排除范围/);
  for (const exclusions of [[...manifest.exclusions, "another-exclusion"], [...manifest.exclusions, manifest.exclusions[0]]]) {
    await fs.writeFile(manifestPath, JSON.stringify({ ...manifest, exclusions }));
    await assert.rejects(verifyZhifaIntegration(root), /排除范围/);
  }
  for (const externalImports of [[...manifest.externalImports, "node:fs/promises"], [...manifest.externalImports, manifest.externalImports[0]]]) {
    await fs.writeFile(manifestPath, JSON.stringify({ ...manifest, externalImports }));
    await assert.rejects(verifyZhifaIntegration(root), /运行依赖集合/);
  }
  await fs.writeFile(manifestPath, JSON.stringify({ ...manifest, dependencyVersions: { ...manifest.dependencyVersions, axios: "0.0.0" } }));
  await assert.rejects(verifyZhifaIntegration(root), /清单摘要/);
  const adapters = { ...manifest, adapterSources: { ...manifest.adapterSources, "../../.env": "0".repeat(64) } };
  await fs.writeFile(manifestPath, JSON.stringify(adapters));
  await assert.rejects(verifyZhifaIntegration(root), /允许范围/);
  await fs.writeFile(manifestPath, original);
  await fs.appendFile(path.join(root, "scripts/zhifa-integration-entry.cjs"), "/* altered */");
  await assert.rejects(verifyZhifaIntegration(root), /适配来源摘要/);
  await fs.rename(runtimePath, root + "-runtime.mjs");
  await fs.symlink(root + "-runtime.mjs", runtimePath);
  await assert.rejects(verifyZhifaIntegration(root), /普通文件/);
});

test("知发冻结旧纯模块无需环境注入，编译与保护后排序及计划仍可调用", async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-zhifa-pure-")));
  await fs.mkdir(path.join(root, "dist"));
  const integration = await verifyZhifaIntegration(path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."));
  const contents = 'export async function verify() { const m = await import("tuyan:zhifa-preparation"); return { names: m.orderAttachmentsForDownload([{name:"2.png"},{name:"1.png"}]).map(x=>x.name), devPath: process.env.TUYAN_ZHIFA_PREPARATION_MODULE }; } export async function verifyPlanning() { const m = await import("tuyan:zhifa-planning"); const result = m.validateImportSchedule({schedule:[{platform:"xiaohongshu",account:"local",noteKey:"topic/draft",publishTime:"2026-11-01T10:00:00+08:00"}], accountGroups:{local:"store"}, currentItems:[{noteKey:"topic/draft",topicKey:"topic"}]},m.constraints); return {ok:result.ok, minuteUnique:result.constraints.uniqueMinuteAcrossBatch}; }';
  const result = await build({ stdin: { contents }, plugins: [zhifaIntegrationPlugin(integration)], define: { "process.env.TUYAN_ZHIFA_PREPARATION_MODULE": "undefined" }, bundle: true, platform: "node", target: "node24", format: "esm", write: false, logLevel: "silent" });
  await fs.writeFile(path.join(root, "dist/server.mjs"), result.outputFiles[0].text);
  const bundle = await import(path.join(root, "dist/server.mjs"));
  assert.deepEqual(await bundle.verify(), { names: ["1.png", "2.png"], devPath: undefined });
  assert.deepEqual(await bundle.verifyPlanning(), { ok: true, minuteUnique: true });
  const js = await fs.readFile(path.join(root, "dist/server.mjs"), "utf8");
  assert.doesNotMatch(js, /(?:from\s+|import\s*\(\s*)["']tuyan:zhifa-(?:preparation|planning)["']/);
  const protectedJs = JavaScriptObfuscator.obfuscate(js, obfuscationOptions).getObfuscatedCode();
  await fs.writeFile(path.join(root, "dist/protected.mjs"), protectedJs);
  const protectedBundle = await import(path.join(root, "dist/protected.mjs"));
  assert.deepEqual(await protectedBundle.verify(), { names: ["1.png", "2.png"], devPath: undefined });
  assert.deepEqual(await protectedBundle.verifyPlanning(), { ok: true, minuteUnique: true });
  await fs.writeFile(path.join(root, "receipt.json"), JSON.stringify({ integration, bundle: "dist/server.mjs", protectedBundle: "dist/protected.mjs", assertions: "生产vendor旧named exports编译及保护后调用、开发路径擦除", boundaries: "仅纯排序与排期校验，不创建业务runtime或新桌面候选" }, null, 2));
  console.log(`本地计划 bundle 证据：${root}`);
});

test("桌面静态Echo Hook runner仍与源码字节一致，平台运行包由独立步骤验证", async () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const source = await fs.readFile(new URL("./build-desktop.mjs", import.meta.url), "utf8");
  const copy = source.split('\n').find(line => line.startsWith('await fs.copyFile(path.join(root, "packages/core/src/echo-hook-runner.py")'));
  assert.ok(copy);
  const runtime = await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-echo-build-"));
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const destination = path.join(runtime, "resources/echo");
  await fs.mkdir(destination, { recursive: true });
  await new AsyncFunction('fs', 'path', 'root', 'echoResourceRoot', copy)(fs, path, root, destination);
  assert.deepEqual(await fs.readdir(destination), ["echo-hook-runner.py"]);
  assert.deepEqual(await fs.readFile(path.join(destination, "echo-hook-runner.py")), await fs.readFile(path.join(root, "packages/core/src/echo-hook-runner.py")));
});


import { desktopBuildMode, requireFreshStage, ownBundles, externalRuntimeRoots, allowedVendorEntry, obfuscationOptions, verifyFrozenSource, copyRuntimeDirectory, verifyRongjingWorker, workerInventory, workerCv2PythonSources, workerFrameworkPython, workerCodeResources, verifyZhifaIntegration, zhifaIntegrationPlugin, copyEchoHookSources } from "./protection-config.mjs";
import JavaScriptObfuscator from "javascript-obfuscator";

test("保护构建只能使用有效且未使用的隔离 run-id", async () => {
  assert.throws(() => desktopBuildMode("/repo", ["--protected"]), /run-id/);
  assert.throws(() => desktopBuildMode("/repo", ["--protected", "--run-id=../outside"]), /run-id/);
  assert.throws(() => desktopBuildMode("/repo", ["--run-id=sample"]), /仅用于/);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-protection-"));
  const mode = desktopBuildMode(root, ["darwin", "arm64", "--protected", "--run-id=sample"]);
  assert.equal(mode.stage, path.join(root, ".tmp/protection/sample/stage"));
  await requireFreshStage(mode);
  await fs.mkdir(mode.stage, { recursive: true });
  await assert.rejects(requireFreshStage(mode), /已存在/);
  assert.equal(desktopBuildMode(root, []).protectedMode, false);
});

test("保护对象只含应用 bundles，第三方脚本与知识说明保持外置", () => {
  assert.deepEqual(ownBundles, ["dist/main.mjs", "dist/preload.cjs", "dist/server.mjs", "dist/notes-renderer.js"]);
  assert.deepEqual(externalRuntimeRoots, ["wechat", "echo", "vendor/codex", "rongjing", "animation-effects", "social-research/android", "scripts/video", "vendor/video", "tools/handdraw-production/assets", "skills/ip-handdraw-video", "video", "bin", "node_modules/@napi-rs", "computer-use", "material-video"]);
  for (const file of ["scripts", "main.ts", "SKILL.md", "LICENSE", "assets"]) assert.equal(allowedVendorEntry(file), true);
  for (const file of ["node_modules", "tests", "docs", "index.js.map", "old.js.bak", "index.test.ts", ".env"]) assert.equal(allowedVendorEntry(file), false);
});

test("保守混淆保持公开导出、属性和动态环境变量名称", async () => {
  const code = 'export function describe(input) { return {title: input.title, state: input["state"], root: process.env.PROTECTION_SAMPLE}; }';
  const transformed = JavaScriptObfuscator.obfuscate(code, obfuscationOptions).getObfuscatedCode();
  const module = await import(`data:text/javascript;base64,${Buffer.from(transformed).toString("base64")}`);
  assert.deepEqual(module.describe({ title: "示例", state: "ready" }), { title: "示例", state: "ready", root: process.env.PROTECTION_SAMPLE });
});


import { transform } from "esbuild";
async function isolationFunction() {
  const source = await fs.readFile(new URL("../apps/desktop/src/main.ts", import.meta.url), "utf8");
  const start = source.indexOf("async function prepareProtectionCheck(");
  const end = source.indexOf("const protectedPackage =", start);
  assert.ok(start >= 0 && end > start);
  const { code } = await transform(source.slice(start, end), { loader: "ts", target: "node24" });
  return new Function("fs", "path", `${code}; return prepareProtectionCheck;`)(fs, path);
}
async function isolationFixture() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-isolation-")));
  const candidate = path.join(root, ".tmp/protection/current-run");
  const resources = path.join(candidate, "dist/工作台-darwin-arm64/工作台.app/Contents/Resources");
  const appPath = path.join(resources, "app.asar");
  await fs.mkdir(appPath, { recursive: true });
  await fs.writeFile(path.join(appPath, "build-info.json"), JSON.stringify({ protection: "phase1", runId: "current-run" }));
  const checkRoot = path.join(candidate, "work/runtime-check");
  return { root, candidate, resources, appPath, checkRoot, argument: `--protection-check-root=${checkRoot}` };
}

test("隔离入口执行真实逻辑：当前 run 路径、目录缺失与普通模式", async () => {
  const prepare = await isolationFunction();
  assert.equal(await prepare("/not-read", "/not-read", undefined, false), undefined);
  const fixture = await isolationFixture();
  assert.equal(await prepare(fixture.appPath, fixture.resources, fixture.argument, true), fixture.checkRoot);
  for (const relative of ["userData", "appData", "appData/codex", "projects"]) assert.equal((await fs.stat(path.join(fixture.checkRoot, relative))).isDirectory(), true);
  await assert.rejects(prepare(fixture.appPath, fixture.resources, fixture.argument, false), /仅适用于/);
  await assert.rejects(prepare(fixture.appPath, fixture.resources, "--protection-check-root=", true), /run-id/);
  await assert.rejects(prepare(fixture.appPath, fixture.resources, "--protection-check-root=relative", true), /run-id/);
  await assert.rejects(prepare(fixture.appPath, fixture.resources, `--protection-check-root=${path.join(fixture.candidate, "other")}`, true), /run-id/);
  await fs.writeFile(path.join(fixture.appPath, "build-info.json"), JSON.stringify({ protection: "phase1", runId: "other-run" }));
  await assert.rejects(prepare(fixture.appPath, fixture.resources, fixture.argument, true), /run-id/);
  await assert.rejects(prepare(path.join(fixture.root, "missing"), fixture.resources, fixture.argument, true), { code: "ENOENT" });
});

test("隔离入口拒绝 root 与用户数据子目录符号链接", async () => {
  const prepare = await isolationFunction();
  for (const relative of ["", "userData", "appData", "appData/codex", "projects"]) {
    const fixture = await isolationFixture();
    const target = path.join(fixture.checkRoot, relative);
    const outside = path.join(fixture.root, "outside");
    await fs.mkdir(outside);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.symlink(outside, target);
    await assert.rejects(prepare(fixture.appPath, fixture.resources, fixture.argument, true), /链接/);
    assert.deepEqual(await fs.readdir(outside), []);
  }
});


import { execFileSync } from "node:child_process";
test("冻结输入逐文件匹配 commit，当前工作树 dirty 不进入构建", async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-frozen-")));
  const git = (args) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  git(["init", "--quiet"]);
  await fs.writeFile(path.join(root, "input.js"), "export const value = 'frozen';");
  git(["add", "input.js"]);
  git(["-c", "user.name=Protection fixture", "-c", "user.email=fixture@example.invalid", "-c", "core.hooksPath=/dev/null", "commit", "--quiet", "-m", "fixture"]);
  const commit = git(["rev-parse", "HEAD"]).trim();
  const source = path.join(root, ".tmp/protection/frozen/work/source");
  await fs.mkdir(source, { recursive: true });
  await fs.copyFile(path.join(root, "input.js"), path.join(source, "input.js"));
  await fs.writeFile(path.join(root, "input.js"), "export const value = 'dirty';");
  const mode = desktopBuildMode(root, ["--protected", "--run-id=frozen", `--source-root=${source}`, `--source-commit=${commit}`]);
  assert.deepEqual(await verifyFrozenSource(root, mode), { commit, trackedFiles: 1 });
  await fs.writeFile(path.join(source, "input.js"), "export const value = 'tampered';");
  await assert.rejects(verifyFrozenSource(root, mode), /不一致/);
  await assert.rejects(verifyFrozenSource(root, { ...mode, sourceRoot: undefined }), /Git 冻结输入/);
  assert.throws(() => desktopBuildMode(root, ["--protected", "--run-id=frozen", "--source-root=/outside"]), /work\/source/);
});


test("官方 runtime 只读来源链接最终物化为真实候选目录", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-native-copy-"));
  const original = path.join(root, "original");
  await fs.mkdir(path.join(original, "bin"), { recursive: true });
  await fs.writeFile(path.join(original, "bin/codex"), "fixed native fixture");
  const linked = path.join(root, "source-link");
  await fs.symlink(original, linked);
  const destination = path.join(root, "runtime");
  await copyRuntimeDirectory(linked, destination);
  assert.equal((await fs.lstat(destination)).isDirectory(), true);
  assert.equal((await fs.lstat(destination)).isSymbolicLink(), false);
  assert.deepEqual(await fs.readFile(path.join(destination, "bin/codex")), await fs.readFile(path.join(original, "bin/codex")));
});

test("桌面克隆复制保留独立文件、原始链接与拒绝覆盖语义", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-cow-copy-"));
  const original = path.join(root, "original");
  await fs.mkdir(original);
  const sourceFile = path.join(original, "payload");
  await fs.writeFile(sourceFile, "immutable fixture");
  await fs.symlink("payload", path.join(original, "relative-link"));
  const sourceHash = createHash("sha256").update(await fs.readFile(sourceFile)).digest("hex");
  const script = await fs.readFile(new URL("./build-desktop.mjs", import.meta.url), "utf8");
  const workerCopy = script.split("\n").find((line) => line.includes("await copyRuntimeDirectory(mode.rongjingWorkerRoot,"));
  const webCopy = script.split("\n").find((line) => line.startsWith("await copyRuntimeDirectory(mode.isolatedMode"));
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  for (const kind of ["codex", "worker", "web"]) {
    const destination = path.join(root, kind);
    const copy = kind === "codex" ? () => copyRuntimeDirectory(original, destination)
      : kind === "worker" ? () => new AsyncFunction("copyRuntimeDirectory", "mode", "destination", workerCopy)(copyRuntimeDirectory, { rongjingWorkerRoot: original }, destination)
        : () => new AsyncFunction("copyRuntimeDirectory", "path", "mode", "root", "runtime", webCopy)(copyRuntimeDirectory, path, { protectedMode: true, isolatedMode: true, work: root }, root, destination);
    if (kind === "web") await fs.cp(original, path.join(root, "web-dist"), { recursive: true, verbatimSymlinks: true });
    await copy();
    const targetFile = path.join(destination, kind === "web" ? "resources/web/dist/payload" : "payload");
    assert.notEqual((await fs.stat(sourceFile)).ino, (await fs.stat(targetFile)).ino);
    await fs.writeFile(targetFile, "candidate mutation");
    assert.equal(createHash("sha256").update(await fs.readFile(sourceFile)).digest("hex"), sourceHash);
    if (kind === "worker") {
      assert.equal(await fs.readlink(path.join(destination, "relative-link")), "payload");
      await assert.rejects(copy(), process.platform === "darwin" ? /目标已存在/ : { code: "ERR_FS_CP_EEXIST" });
      assert.equal(await fs.readFile(targetFile, "utf8"), "candidate mutation");
    }
  }
  const brokenRoot = path.join(root, "broken-source");
  await fs.symlink("missing-source", brokenRoot);
  await assert.rejects(copyRuntimeDirectory(brokenRoot, path.join(root, "broken-destination")), { code: "ENOENT" });
  console.log(`克隆复制证据：${root}`);
});

import { createHash } from "node:crypto";
async function cv2DataFixture(context) {
  const snapshot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../.tmp/tuyan-protected-worker-20261017/tuyan-integrated-20261017-final-worker/trusted-inputs.json");
  let trusted;
  try { trusted = JSON.parse(await fs.readFile(snapshot, "utf8")); }
  catch (error) { if (error.code === "ENOENT") { context.skip("需要本轮已冻结的 OpenCV 发行版来源记录"); return; } throw error; }
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-cv2-data-")));
  const manifest = { toolchain: { distributions: { "opencv-python-headless": trusted.distributions["opencv-python-headless"] } }, expected_bundle: {}, analysis_provenance: [] };
  assert.equal(Object.keys(workerCv2PythonSources).length, 12);
  for (const [relative, expected] of Object.entries(workerCv2PythonSources)) {
    const source = relative.slice("_internal/".length);
    const frozen = Object.entries(trusted.files).find(([, item]) => item.owner === "distribution:opencv-python-headless" && item.relative === source);
    assert.ok(frozen, `缺少冻结公共来源：${source}`);
    assert.equal(frozen[1].sha256, expected);
    await fs.mkdir(path.dirname(path.join(root, relative)), { recursive: true });
    await fs.copyFile(frozen[0], path.join(root, relative));
    manifest.expected_bundle[relative] = { kind: "data", source_sha256: frozen[1].sha256 };
    manifest.analysis_provenance.push({ name: source, kind: "DATA", owner: frozen[1].owner, relative: source, sha256: frozen[1].sha256 });
  }
  const manifestPath = path.join(root, "worker-manifest.json");
  await fs.writeFile(manifestPath, JSON.stringify(manifest));
  return { root, manifest, manifestPath };
}

test("OpenCV 固定数据允许实际冻结的12项公共源码", async (context) => {
  const fixture = await cv2DataFixture(context);
  if (!fixture) return;
  const files = await workerInventory(fixture.root);
  assert.deepEqual(Object.keys(files).sort(), Object.keys(workerCv2PythonSources).sort());
  for (const [relative, expected] of Object.entries(workerCv2PythonSources)) assert.equal(files[relative].sha256, expected);
});

test("OpenCV 固定数据拒绝额外业务源码、篡改及假发行版归属", async (context) => {
  const fixture = await cv2DataFixture(context);
  if (!fixture) return;
  const { root, manifest, manifestPath } = fixture;
  const privateFile = path.join(root, "_internal/core/image_processor.py");
  await fs.mkdir(path.dirname(privateFile), { recursive: true });
  await fs.writeFile(privateFile, "private source");
  await assert.rejects(workerInventory(root), /未允许文件/);
  await fs.rename(privateFile, root + "-private-source.py");
  const file = path.join(root, "_internal/cv2/config.py");
  const original = await fs.readFile(file);
  await fs.writeFile(file, "changed");
  await assert.rejects(workerInventory(root), /数据文件摘要/);
  await fs.writeFile(file, original);
  manifest.analysis_provenance[0].owner = "distribution:unapproved";
  await fs.writeFile(manifestPath, JSON.stringify(manifest));
  await assert.rejects(workerInventory(root), /来源计划/);
  manifest.analysis_provenance[0].owner = "distribution:opencv-python-headless";
  manifest.toolchain.distributions["opencv-python-headless"].version = "0.0.0";
  await fs.writeFile(manifestPath, JSON.stringify(manifest));
  await assert.rejects(workerInventory(root), /来源发行版/);
});

test("Echo Hook 固定22文件实际复制，拒绝摘要变化和符号链接", async context => {
  const source=process.env.ECHO_HOOK_TEST_SOURCE_ROOT;
  if(!source){context.skip('需要显式注入已审只读源快照');return;}
  const {tsImport}=await import('tsx/esm/api');
  const {ECHO_WORKFLOW_HOOK_SOURCES}=await tsImport('../packages/core/src/echo-hook-package.ts',import.meta.url);
  const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'echo-hook-copy-'))),destination=path.join(root,'hook-sources');
  const frozenRoot=path.join(root,'frozen-source');await fs.mkdir(path.join(frozenRoot,'resources'),{recursive:true});
  await fs.cp(source,path.join(frozenRoot,'resources/echo-hook-sources'),{recursive:true});
  const buildSource=await fs.readFile(new URL('./build-desktop.mjs',import.meta.url),'utf8');
  assert.doesNotMatch(buildSource,/--echo-hook-source-root/);
  const copyLine=buildSource.split('\n').find(line=>line.includes("await copyEchoHookSources(path.join(root, 'resources/echo-hook-sources')"));
  assert.ok(copyLine);
  const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor;
  await new AsyncFunction('copyEchoHookSources','path','root','echoResourceRoot','ECHO_WORKFLOW_HOOK_SOURCES',copyLine)(copyEchoHookSources,path,frozenRoot,root,ECHO_WORKFLOW_HOOK_SOURCES);
  for(const[relative,expected]of Object.entries(ECHO_WORKFLOW_HOOK_SOURCES))assert.equal(createHash('sha256').update(await fs.readFile(path.join(destination,relative))).digest('hex'),expected);
  const changed=path.join(root,'changed');await fs.cp(source,changed,{recursive:true});
  const changedFile=path.join(changed,'scripts/shared/pretool-cross-project-check.sh');
  await fs.chmod(changedFile,0o600);await fs.appendFile(changedFile,'\n# changed\n');
  await assert.rejects(copyEchoHookSources(changed,path.join(root,'bad-hash'),ECHO_WORKFLOW_HOOK_SOURCES),/摘要/);
  const linked=path.join(root,'linked');await fs.symlink(source,linked);
  await assert.rejects(copyEchoHookSources(linked,path.join(root,'bad-link'),ECHO_WORKFLOW_HOOK_SOURCES),/链接/);
  const fileLink=path.join(root,'file-link');await fs.cp(source,fileLink,{recursive:true});
  const relative='scripts/shared/pretool-cross-project-check.sh',saved=path.join(root,'saved.sh');
  await fs.rename(path.join(fileLink,relative),saved);await fs.symlink(saved,path.join(fileLink,relative));
  await assert.rejects(copyEchoHookSources(fileLink,path.join(root,'bad-file-link'),ECHO_WORKFLOW_HOOK_SOURCES),/链接/);
  const extra=path.join(root,'extra');await fs.cp(source,extra,{recursive:true});await fs.writeFile(path.join(extra,'extra.sh'),'unknown');
  await assert.rejects(copyEchoHookSources(extra,path.join(root,'bad-extra'),ECHO_WORKFLOW_HOOK_SOURCES),/22文件/);
});

test("保护融景构建保持唯一隔离根，拒绝相对冻结入口", () => {
  const root = path.resolve(".");
  const mode = desktopBuildMode(root, ["--protected", "--run-id=fixture", "--rongjing-worker-root=/tmp/frozen"]);
  assert.equal(mode.directory, path.join(root, ".tmp/protection/fixture"));
  assert.equal(mode.rongjingWorkerRoot, "/tmp/frozen");
  assert.throws(() => desktopBuildMode(root, ["--rongjing-worker-root=relative"]));
});

test("已签名融景程序在未提供签前清单时拒绝复制", async () => {
  const source = await fs.readFile(new URL("./build-desktop.mjs", import.meta.url), "utf8");
  const start = source.indexOf("if (mode.rongjingWorkerRoot) {");
  const end = source.indexOf("await fs.mkdir(path.join(resourceRoot, \"wechat\")", start);
  assert.ok(start >= 0 && end > start);
  assert.match(source.slice(start, end), /已签名融景程序须提供 --rongjing-pre-sign-manifest/);
  const root = path.resolve(".");
  const mode = desktopBuildMode(root, ["--rongjing-pre-sign-manifest=/tmp/pre-sign.json"]);
  assert.equal(mode.rongjingPreSignManifest, "/tmp/pre-sign.json");
  assert.throws(() => desktopBuildMode(root, ["--rongjing-pre-sign-manifest=relative"]));
});

test("macOS 正式包必须提供融景冻结程序，轻量包除外", async () => {
  const source = await fs.readFile(new URL("./build-desktop.mjs", import.meta.url), "utf8");
  const start = source.indexOf('if (mode.protectedMode && !mode.rongjingWorkerRoot)');
  const end = source.indexOf("if (mode.rongjingWorkerRoot) {", start);
  assert.ok(start >= 0 && end > start);
  const run = new Function("mode", "channel", "codexPlatform", `${source.slice(start, end)}`);
  assert.throws(() => run({ protectedMode: false, lightMode: false }, "production", "darwin"), /macOS 正式包须提供 --rongjing-worker-root/);
  assert.doesNotThrow(() => run({ protectedMode: false, lightMode: false, rongjingWorkerRoot: "/tmp/frozen" }, "production", "darwin"));
  assert.doesNotThrow(() => run({ protectedMode: false, lightMode: true }, "production", "darwin"));
  assert.doesNotThrow(() => run({ protectedMode: false, lightMode: false }, "candidate", "darwin"));
  assert.throws(() => run({ protectedMode: true, lightMode: false }, "candidate", "darwin"), /保护构建须提供 --rongjing-worker-root/);
  assert.throws(() => run({ protectedMode: false, lightMode: false }, "production", "win32"), /Windows 构建须提供 --rongjing-worker-root/);
});

test("真实文件清单拒绝增项、篡改、缺失、私有规则和越界链接", async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-worker-list-")));
  const bytes = Buffer.from("fixture");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const frozen_extensions = Object.fromEntries(["core.image_processor", "core.realism_filter", "models.template_model"].map((module) => [module, { path: module + ".so", sha256 }]));
  const bundle_files = Object.fromEntries(["tuyan-rongjing-worker", ...Object.values(frozen_extensions).map((item) => item.path)].map((file) => [file, { sha256, size: bytes.length }]));
  for (const file of Object.keys(bundle_files)) await fs.writeFile(path.join(root, file), bytes);
  for (const file of [workerFrameworkPython, "_internal/Python.framework/Versions/3.13/Resources/Info.plist"]) {
    const content = file === workerFrameworkPython ? Buffer.from("feedfacf00000000", "hex") : bytes;
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), content);
    bundle_files[file] = { sha256: createHash("sha256").update(content).digest("hex"), size: content.length };
  }
  const manifest = { schema: 1, protocol: "tuyan-rongjing/1", entrypoint: "tuyan-rongjing-worker", platform: { system: "darwin", machine: "arm64" }, bundle_files, frozen_extensions, macho_files: [workerFrameworkPython] };
  const write = () => fs.writeFile(path.join(root, "worker-manifest.json"), JSON.stringify(manifest));
  await write();
  await verifyRongjingWorker(root, "darwin-arm64");
  await fs.writeFile(path.join(root, "tuyan-rongjing-worker"), "tampered");
  await assert.rejects(verifyRongjingWorker(root, "darwin-arm64"), /清单/);
  await fs.writeFile(path.join(root, "tuyan-rongjing-worker"), bytes);
  manifest.bundle_files.missing = { sha256, size: bytes.length };
  await write();
  await assert.rejects(verifyRongjingWorker(root, "darwin-arm64"), /清单/);
  delete manifest.bundle_files.missing;
  await write();
  const preSignPath = root + "-before.json";
  const before = await fs.readFile(path.join(root, "worker-manifest.json"));
  await fs.writeFile(preSignPath, before);
  await fs.mkdir(path.dirname(path.join(root, workerCodeResources)), { recursive: true });
  await fs.writeFile(path.join(root, workerCodeResources), bytes);
  const signed = { ...manifest, bundle_files: { ...bundle_files, [workerCodeResources]: { sha256, size: bytes.length } }, signing: { pre_sign_manifest_sha256: createHash("sha256").update(before).digest("hex"), changed_macho_files: [], code_resources_files: [workerCodeResources] } };
  await fs.writeFile(path.join(root, "worker-manifest.json"), JSON.stringify(signed));
  await assert.rejects(verifyRongjingWorker(root, "darwin-arm64"), /外部签前/);
  await verifyRongjingWorker(root, "darwin-arm64", preSignPath);
  await fs.writeFile(path.join(root, workerCodeResources), "tampered metadata");
  await assert.rejects(verifyRongjingWorker(root, "darwin-arm64", preSignPath), /清单/);
  await fs.writeFile(path.join(root, workerCodeResources), bytes);
  const extraSeal = workerCodeResources + "-extra";
  await fs.writeFile(path.join(root, extraSeal), bytes);
  signed.bundle_files[extraSeal] = { sha256, size: bytes.length };
  signed.signing.code_resources_files.push(extraSeal);
  await fs.writeFile(path.join(root, "worker-manifest.json"), JSON.stringify(signed));
  await assert.rejects(verifyRongjingWorker(root, "darwin-arm64", preSignPath), /未授权文件集合/);
  await fs.rename(path.join(root, extraSeal), root + "-extra-seal");
  delete signed.bundle_files[extraSeal];
  signed.signing.code_resources_files = [workerCodeResources];
  signed.signing.changed_macho_files = ["tuyan-rongjing-worker"];
  await fs.writeFile(path.join(root, "worker-manifest.json"), JSON.stringify(signed));
  await assert.rejects(verifyRongjingWorker(root, "darwin-arm64", preSignPath), /未授权/);
  signed.signing.pre_sign_manifest_sha256 = "0".repeat(64);
  await fs.writeFile(path.join(root, "worker-manifest.json"), JSON.stringify(signed));
  await assert.rejects(verifyRongjingWorker(root, "darwin-arm64", preSignPath), /摘要/);
  signed.signing.pre_sign_manifest_sha256 = createHash("sha256").update(before).digest("hex");
  signed.signing.changed_macho_files = [];
  await fs.writeFile(path.join(root, "worker-manifest.json"), JSON.stringify(signed));
  const anchorLink = root + "-anchor-link.json";
  await fs.symlink(preSignPath, anchorLink);
  await assert.rejects(verifyRongjingWorker(root, "darwin-arm64", anchorLink), /普通文件/);
  await write();
  await fs.writeFile(path.join(root, "extra"), "unknown");
  await assert.rejects(verifyRongjingWorker(root, "darwin-arm64"), /清单/);
  await fs.rename(path.join(root, "extra"), path.join(root, "SKILL.md"));
  await assert.rejects(verifyRongjingWorker(root, "darwin-arm64"), /未允许/);
  await fs.rename(path.join(root, "SKILL.md"), path.join(root, "extra"));
  await fs.symlink("/usr/bin/true", path.join(root, "escape"));
  await assert.rejects(verifyRongjingWorker(root, "darwin-arm64"), /越界/);
  await fs.rename(path.join(root, "worker-manifest.json"), root + "-manifest.json");
  await fs.symlink(root + "-manifest.json", path.join(root, "worker-manifest.json"));
  await assert.rejects(verifyRongjingWorker(root, "darwin-arm64"), /普通文件/);
});


test("商品打包资源必须包含三份技能与七张参考，缺项或混入其他资源均拒绝", async () => {
  const { productResourceFiles, validateProductWorkspaceEntries } = await import("./check-protected.mjs");
  assert.doesNotThrow(() => validateProductWorkspaceEntries(productResourceFiles));
  assert.throws(() => validateProductWorkspaceEntries(productResourceFiles.slice(1)), /商品模板与技能/);
  assert.throws(() => validateProductWorkspaceEntries([...productResourceFiles, "skills/other/SKILL.md"]), /商品模板与技能/);
  assert.throws(() => validateProductWorkspaceEntries([...productResourceFiles, "skills/baidu-netdisk/tests/test_extra.py"]), /商品模板与技能/);
  assert.throws(() => validateProductWorkspaceEntries([...productResourceFiles, "skills/xiaohongshu-shop-ops/tests/test_shop_ops.py"]), /商品模板与技能/);
  for (const name of ['audit_log', 'batch_upload', 'operation_control']) {
    const file = `skills/xiaohongshu-product-upload/runtime/${name}.py`;
    assert.ok(productResourceFiles.includes(file));
    assert.throws(() => validateProductWorkspaceEntries(productResourceFiles.filter(item => item !== file)), /商品模板与技能/);
  }
  for (const file of [
    'skills/xiaohongshu-shop-ops/SKILL.md',
    'skills/xiaohongshu-shop-ops/scripts/shop_ops.py',
    'skills/xiaohongshu-shop-ops/runtime/orders_export.py',
    'skills/xiaohongshu-shop-ops/runtime/datacenter_export.py',
    'skills/xiaohongshu-shop-ops/runtime/category_decorate.py',
  ]) {
    assert.ok(productResourceFiles.includes(file));
    assert.throws(() => validateProductWorkspaceEntries(productResourceFiles.filter(item => item !== file)), /商品模板与技能/);
  }
  assert.equal(productResourceFiles.filter(file => file.endsWith(".png")).length, 7);
});

test("手机抖音打包仅接受完整的固定资源清单", async () => {
  const { mobileDouyinResourceFiles, validateMobileDouyinEntries } = await import("./check-protected.mjs");
  assert.doesNotThrow(() => validateMobileDouyinEntries(mobileDouyinResourceFiles));
  assert.throws(() => validateMobileDouyinEntries(mobileDouyinResourceFiles.slice(1)), /手机抖音资源/);
  assert.throws(() => validateMobileDouyinEntries([...mobileDouyinResourceFiles, "scripts/extra.py"]), /手机抖音资源/);
});


test("新知发bundle执行固定10080分钟模板窗口：双向边界、不同选题及旧历史", async () => {
  const { validateImportSchedule, constraints } = await import("../vendor/zhifa/integration-runtime.mjs");
  const current = { platform: "xiaohongshu", account: "账号1", noteKey: "主题A/1", publishTime: "2026-11-08T09:00:00+08:00" };
  const history = { platform: "xiaohongshu", account: "账号1", noteKey: "历史源/主题A/1", topicKey: "主题A", storeGroup: "店铺A", scope: "topic", publishTime: "2026-11-01T09:01:00+08:00" };
  const input = (reservation) => ({ schedule: [current], currentItems: [{ noteKey: current.noteKey, topicKey: "主题A" }], existingReservations: [reservation], accountGroups: { "账号1": "店铺A", "账号2": "店铺A" }, coverageStrategy: "minimum" });
  const rejectsRule = (reservation, rule = "duplicate_template", override = constraints) => assert.throws(() => validateImportSchedule(input(reservation), override), error => error.violations?.some(violation => violation.rule === rule));
  rejectsRule(history);
  rejectsRule({ ...history, publishTime: "2026-11-15T08:59:00+08:00" });
  for (const publishTime of ["2026-11-01T09:00:00+08:00", "2026-11-15T09:00:00+08:00"]) assert.equal(validateImportSchedule(input({ ...history, publishTime }), constraints).ok, true);
  for (const different of [{ topicKey: "主题B", noteKey: "历史源/主题B/1" }, { account: "账号2" }, { platform: "douyin" }]) assert.equal(validateImportSchedule(input({ ...history, ...different }), constraints).ok, true);
  rejectsRule({ ...history, noteKey: "" }, "legacy_template_unknown");
  assert.equal(validateImportSchedule(input({ ...history, noteKey: "", publishTime: "2026-11-01T09:00:00+08:00" }), constraints).ok, true);
  rejectsRule(history, "duplicate_template", { ...constraints, templateReuseIntervalMinutes: 1 });
  const differentTopics = { ...input(history), schedule: [current, { ...current, noteKey: "主题B/1", publishTime: "2026-11-09T09:00:00+08:00" }], currentItems: [{ noteKey: current.noteKey, topicKey: "主题A" }, { noteKey: "主题B/1", topicKey: "主题B" }], existingReservations: [] };
  assert.equal(validateImportSchedule(differentTopics, constraints).ok, true);
});
