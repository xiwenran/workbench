import { build } from "esbuild";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { prepareCodexRuntime, manifest as repositoryCodexManifest, verifyCodexResources, desktopRuntimeDirectory } from "./prepare-codex-runtime.mjs";

import { desktopBuildMode, requireFreshStage, ownBundles, obfuscationOptions, verifyFrozenSource, copyRuntimeDirectory, verifyRongjingWorker, verifyZhifaIntegration, zhifaIntegrationPlugin } from "./protection-config.mjs";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const mode = desktopBuildMode(repositoryRoot);
const frozenSource = mode.protectedMode ? await verifyFrozenSource(repositoryRoot, mode) : null;
const root = mode.protectedMode ? mode.sourceRoot : repositoryRoot;
const zhifaIntegration = await verifyZhifaIntegration(root);
const codexManifest = mode.protectedMode ? JSON.parse(await fs.readFile(path.join(root, "vendor/codex/manifest.json"), "utf8")) : repositoryCodexManifest;
const codexPlatform = mode.platform;
const codexArch = mode.arch;
const runtime = mode.protectedMode ? mode.stage : desktopRuntimeDirectory(root, codexPlatform, codexArch);
if (mode.protectedMode) await requireFreshStage(mode);
for (const key of Object.keys(codexManifest.targets)) {
  if (key === `${codexPlatform}-${codexArch}`) continue;
  let existing = false;
  try { await fs.access(path.join(runtime, "resources/vendor/codex", key)); existing = true; }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  if (existing) throw new Error(`候选目录含其他平台引擎 ${key}，请先移走该旧候选目录。`);
}
const codexSource = mode.protectedMode ? path.join(root, "vendor/codex", `${codexPlatform}-${codexArch}`) : await prepareCodexRuntime(codexPlatform, codexArch);
if (mode.protectedMode) {
  const target = codexManifest.targets[`${codexPlatform}-${codexArch}`];
  if (!target) throw new Error(`未固定内置引擎平台：${codexPlatform}-${codexArch}`);
  await verifyCodexResources(codexSource, target);
  // Vite 也只写本 run 的隔离输出，不覆盖 web/dist。
  const { build: buildWeb } = await import("vite");
  const version = JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8")).version;
  await buildWeb({ root: path.join(root, "web"), configLoader: "runner", configFile: path.join(root, "web/vite.config.ts"),
    build: { outDir: path.join(mode.work, "web-dist"), emptyOutDir: false },
    define: { __APP_VERSION__: JSON.stringify(`${version} (${mode.sourceCommit.slice(0, 7)})`) },
  });
}
await fs.mkdir(path.join(runtime, "dist"), { recursive: true });
const options = { bundle: true, platform: "node", target: "node24", sourcemap: false, logLevel: "info" };
await build({ ...options, entryPoints: [path.join(root, "apps/desktop/src/main.ts")], outfile: path.join(runtime, "dist/main.mjs"), format: "esm", external: ["electron"] });
await build({ ...options, entryPoints: [path.join(root, "apps/desktop/src/preload.ts")], outfile: path.join(runtime, "dist/preload.cjs"), format: "cjs", external: ["electron"] });
const preparationSource = process.env.TUYAN_ZHIFA_PREPARATION_SOURCE;
const preparationSha256 = preparationSource ? createHash("sha256").update(await fs.readFile(preparationSource)).digest("hex") : null;
const planningSources = preparationSource ? Object.fromEntries(await Promise.all(["scheduler-allocator.js", "publish-guard.js", "schedule-constraints.json"].map(async (name) => {
  const file = path.join(path.dirname(path.resolve(preparationSource)), name);
  return [name, { file, sha256: createHash("sha256").update(await fs.readFile(file)).digest("hex") }];
}))) : null;
const preparationPlugin = {
  name: "tuyan-local-draft-preparation",
  setup(builder) {
    builder.onResolve({ filter: /^tuyan:zhifa-preparation$/ }, () => preparationSource ? { path: path.resolve(preparationSource) } : { path: "unavailable", namespace: "tuyan-local-draft" });
    builder.onResolve({ filter: /^tuyan:zhifa-planning$/ }, () => ({ path: "planning", namespace: "tuyan-local-plan" }));
    builder.onLoad({ filter: /.*/, namespace: "tuyan-local-plan" }, () => ({ contents: planningSources
      ? `import validator from ${JSON.stringify(planningSources["scheduler-allocator.js"].file)}; import constraints from ${JSON.stringify(planningSources["schedule-constraints.json"].file)}; export const validateImportSchedule = validator.validateImportSchedule; export { constraints };`
      : 'export const constraints = null; export function validateImportSchedule() { throw new Error("当前版本尚未准备本地排期校验资源"); }', loader: "js", resolveDir: preparationSource ? path.dirname(path.resolve(preparationSource)) : root }));
    builder.onLoad({ filter: /.*/, namespace: "tuyan-local-draft" }, () => ({ contents: 'export function orderAttachmentsForDownload() { throw new Error("当前版本尚未准备本地草稿整理资源"); }', loader: "js" }));
  },
};
await build({ ...options, plugins: [preparationPlugin, zhifaIntegrationPlugin(zhifaIntegration)], define: { "process.env.TUYAN_ZHIFA_PREPARATION_MODULE": "undefined" }, entryPoints: [path.join(root, "server/src/desktop-entry.ts")], outfile: path.join(runtime, "dist/server.mjs"), format: "esm", banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" } });
if (preparationSource && preparationSha256 !== createHash("sha256").update(await fs.readFile(preparationSource)).digest("hex")) throw new Error("本地草稿整理来源在构建期间发生变化");
if (planningSources) for (const { file, sha256 } of Object.values(planningSources)) if (sha256 !== createHash("sha256").update(await fs.readFile(file)).digest("hex")) throw new Error("本地排期校验来源在构建期间发生变化");
const integrationAfter = await verifyZhifaIntegration(root);
if (integrationAfter.manifestSha256 !== zhifaIntegration.manifestSha256 || integrationAfter.bundleSha256 !== zhifaIntegration.bundleSha256) throw new Error("知发冻结资源在构建期间发生变化");
const resourceRoot = mode.protectedMode ? mode.external : path.join(runtime, "resources");
if (mode.protectedMode && !mode.rongjingWorkerRoot) throw new Error("保护构建须提供 --rongjing-worker-root 冻结融景程序");
if (mode.rongjingWorkerRoot) {
  const target = `${codexPlatform}-${codexArch}`;
  await verifyRongjingWorker(mode.rongjingWorkerRoot, target);
  const destination = path.join(resourceRoot, "rongjing", target);
  await fs.cp(mode.rongjingWorkerRoot, destination, { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false });
  await verifyRongjingWorker(destination, target);
}
await fs.mkdir(path.join(resourceRoot, "wechat"), { recursive: true });
await build({ ...options, entryPoints: [path.join(root, "server/src/wechat-worker.ts")], outfile: path.join(resourceRoot, "wechat/worker.mjs"), format: "esm" });
await fs.copyFile(path.join(root, "packages/core/src/vendor/wechat/LICENSE.txt"), path.join(resourceRoot, "wechat/LICENSE.txt"));
await fs.copyFile(path.join(root, "packages/core/src/vendor/wechat/qr/LICENSE.txt"), path.join(resourceRoot, "wechat/QR-LICENSE.txt"));
await fs.copyFile(path.join(root, "packages/core/src/vendor/wechat/source.json"), path.join(resourceRoot, "wechat/source.json"));
// 仅随应用发布静态适配器；本机 Echo 私有来源由用户在设置中显式导入。
const echoResourceRoot = path.join(resourceRoot, "echo");
await fs.mkdir(echoResourceRoot, { recursive: true });
await fs.copyFile(path.join(root, "packages/core/src/echo-hook-runner.py"), path.join(echoResourceRoot, "echo-hook-runner.py"));
await fs.cp(mode.protectedMode ? path.join(mode.work, "web-dist") : path.join(root, "web/dist"), path.join(runtime, "resources/web/dist"), { recursive: true });
const codexDestination = path.join(resourceRoot, "vendor/codex", `${codexPlatform}-${codexArch}`);
await copyRuntimeDirectory(codexSource, codexDestination);
await verifyCodexResources(codexDestination, codexManifest.targets[`${codexPlatform}-${codexArch}`]);
for (const file of ["manifest.json", "LICENSE", "NOTICE"]) {
  await fs.copyFile(path.join(root, "vendor/codex", file), path.join(resourceRoot, "vendor/codex", file));
}

const pkg = JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8"));
const commit = mode.protectedMode ? mode.sourceCommit.slice(0, 7) : execFileSync("git", ["rev-parse", "--short=7", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
await fs.writeFile(path.join(runtime, "package.json"), JSON.stringify({ name: "tuyan", productName: "图言", version: pkg.version, description: pkg.description, author: pkg.author, type: "module", main: "dist/main.mjs" }, null, 2));
await fs.writeFile(path.join(runtime, "build-info.json"), JSON.stringify({ version: pkg.version, commit, codexTarget: `${codexPlatform}-${codexArch}`, codexVersion: codexManifest.version, zhifaIntegration: { status: "bundled", sourceCommit: zhifaIntegration.sourceCommit, bundleSha256: zhifaIntegration.bundleSha256, manifestSha256: zhifaIntegration.manifestSha256 }, zhifaPreparation: { status: preparationSha256 ? "bundled" : "unavailable", sourceSha256: preparationSha256 }, zhifaPlanning: { status: planningSources ? "bundled" : "unavailable", sources: planningSources ? Object.fromEntries(Object.entries(planningSources).map(([name, value]) => [name, value.sha256])) : {} } }, null, 2));
if (mode.protectedMode) {
  const { default: JavaScriptObfuscator } = await import("javascript-obfuscator");
  const files = ownBundles.map((file) => path.join(runtime, file));
  async function addWeb(directory) {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) await addWeb(file);
      else if (entry.name.endsWith(".js")) files.push(file);
      else if (entry.name.endsWith(".map")) throw new Error(`网页构建产生 source map：${file}`);
    }
  }
  await addWeb(path.join(runtime, "resources/web/dist"));
  for (const file of files) {
    const source = await fs.readFile(file, "utf8");
    const options = file.includes(`${path.sep}resources${path.sep}web${path.sep}`) ? { ...obfuscationOptions, target: "browser-no-eval" } : obfuscationOptions;
    await fs.writeFile(file, JavaScriptObfuscator.obfuscate(source, options).getObfuscatedCode());
  }
  const infoPath = path.join(runtime, "build-info.json");
  const info = JSON.parse(await fs.readFile(infoPath, "utf8"));
  await fs.writeFile(infoPath, JSON.stringify({ ...info, protection: "phase1", runId: mode.runId, sourceCommit: frozenSource.commit, sourceTrackedFiles: frozenSource.trackedFiles }, null, 2));
}
console.log(`图言桌面资源已构建：${runtime}`);
