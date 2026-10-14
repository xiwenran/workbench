import { build, transform } from "esbuild";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { prepareCodexRuntime, manifest as repositoryCodexManifest, verifyCodexResources, desktopRuntimeDirectory } from "./prepare-codex-runtime.mjs";

import { desktopBuildMode, requireFreshStage, ownBundles, obfuscationOptions, allowedVendorEntry, verifyFrozenSource, copyRuntimeDirectory } from "./protection-config.mjs";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const mode = desktopBuildMode(repositoryRoot);
const frozenSource = mode.protectedMode ? await verifyFrozenSource(repositoryRoot, mode) : null;
const root = mode.protectedMode ? mode.sourceRoot : repositoryRoot;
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
await build({ ...options, entryPoints: [path.join(root, "server/src/desktop-entry.ts")], outfile: path.join(runtime, "dist/server.mjs"), format: "esm", banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" } });
const resourceRoot = mode.protectedMode ? mode.external : path.join(runtime, "resources");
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

// Vendor 的知识文件和运行资源保留；脚本转为 JS，不复制开发依赖树。
async function copyVendor(source, destination) {
  await fs.mkdir(destination, { recursive: true });
  for (const entry of await fs.readdir(source, { withFileTypes: true })) {
    if (mode.protectedMode ? !allowedVendorEntry(entry.name) : ["node_modules", ".git", ".DS_Store", "package-lock.json", "bun.lock"].includes(entry.name) || /\.test\.[cm]?tsx?$/.test(entry.name)) continue;
    const from = path.join(source, entry.name);
    const to = path.join(destination, entry.name);
    if (entry.isDirectory()) await copyVendor(from, to);
    else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) {
      const sourceText = await fs.readFile(from, "utf8");
      const result = await transform(sourceText, { loader: "ts", target: "node24", format: "esm" });
      const js = result.code.replace(/(from\s+["']|import\(\s*["'])(\.[^"']+)(["'])/g, (match, prefix, relative, quote) => {
        if (relative.endsWith(".ts")) return `${prefix}${relative.slice(0, -3)}.js${quote}`;
        if (!path.extname(relative)) return `${prefix}${relative}.js${quote}`;
        return match;
      });
      await fs.writeFile(to.slice(0, -3) + ".js", js);
    } else if (entry.isFile() && !entry.name.endsWith(".d.ts")) await fs.copyFile(from, to);
  }
}
await copyVendor(path.join(root, "vendor/baoyu-skills"), path.join(resourceRoot, "vendor/baoyu-skills"));
// 翻译脚本使用项目已安装的 markdown-it，将其直接打入可执行 JS。
await build({ ...options, entryPoints: [path.join(root, "vendor/baoyu-skills/skills/baoyu-translate/scripts/main.ts")], outfile: path.join(resourceRoot, "vendor/baoyu-skills/skills/baoyu-translate/scripts/main.js"), format: "esm", banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" } });
const pkg = JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8"));
const commit = mode.protectedMode ? mode.sourceCommit.slice(0, 7) : execFileSync("git", ["rev-parse", "--short=7", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
await fs.writeFile(path.join(runtime, "package.json"), JSON.stringify({ name: "tuyan", productName: "图言", version: pkg.version, description: pkg.description, author: pkg.author, type: "module", main: "dist/main.mjs" }, null, 2));
await fs.writeFile(path.join(runtime, "build-info.json"), JSON.stringify({ version: pkg.version, commit, codexTarget: `${codexPlatform}-${codexArch}`, codexVersion: codexManifest.version }, null, 2));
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
