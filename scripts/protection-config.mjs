import path from "node:path";
import fs from "node:fs/promises";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { isBuiltin } from "node:module";
import { FuseVersion, FuseV1Options } from "@electron/fuses";

export const notesRendererBundle = "dist/notes-renderer.js";
export const ownBundles = ["dist/main.mjs", "dist/preload.cjs", "dist/server.mjs", notesRendererBundle];
export const nodeEsmBanner = "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);";
export const externalRuntimeRoots = ["wechat", "echo", "vendor/codex", "rongjing", "animation-effects", "social-research/android", "scripts/video", "vendor/video", "tools/handdraw-production/assets", "skills/ip-handdraw-video", "video", "bin", "node_modules/@napi-rs", "computer-use", "material-video"];
export const obfuscationOptions = Object.freeze({
  compact: true, target: "node", seed: 20261014,
  renameGlobals: false, renameProperties: false, identifierNamesGenerator: "hexadecimal",
  controlFlowFlattening: false, deadCodeInjection: false, debugProtection: false,
  selfDefending: false, stringArray: false, unicodeEscapeSequence: false,
  simplify: false, splitStrings: false, transformObjectKeys: false,
});
export const protectedFuses = Object.freeze({
  version: FuseVersion.V1,
  // 微信 worker、环境探测和 Skill CLI 仍依赖 ELECTRON_RUN_AS_NODE。
  [FuseV1Options.RunAsNode]: true,
  [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
  [FuseV1Options.EnableNodeCliInspectArguments]: false,
  [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
  [FuseV1Options.OnlyLoadAppFromAsar]: true,
  // Cookie 加密、V8 snapshot、file protocol 和 Wasm 保持上游默认。
});
export function desktopBuildMode(root, argv = process.argv.slice(2)) {
  const protectedMode = argv.includes("--protected");
  const lightMode = argv.includes("--light");
  const isolatedMode = protectedMode || lightMode;
  const componentCatalog = argv.find(value => value.startsWith('--component-catalog='))?.slice(20);
  const positionals = argv.filter((value) => !value.startsWith("--"));
  const platform = positionals[0] ?? process.platform;
  const arch = positionals[1] ?? (platform === "win32" ? "x64" : process.arch);
  if (lightMode && platform === 'darwin' && !protectedMode) throw new Error('macOS 轻量构建必须同时启用 --protected，以签名 ASAR 固定组件摘要');
  const sourceRoot = argv.find((value) => value.startsWith("--source-root="))?.slice(14);
  const sourceCommit = argv.find((value) => value.startsWith("--source-commit="))?.slice(16);
  const runId = argv.find((value) => value.startsWith("--run-id="))?.slice(9);
  const rongjingWorkerRoot = argv.find((value) => value.startsWith("--rongjing-worker-root="))?.slice(23);
  const rongjingPreSignManifest = argv.find((value) => value.startsWith("--rongjing-pre-sign-manifest="))?.slice("--rongjing-pre-sign-manifest=".length);
  const echoRuntimeRoot = argv.find((value) => value.startsWith("--echo-runtime-root="))?.slice(20);
  const researchRuntimeRoot = argv.find(value => value.startsWith('--research-runtime-root='))?.slice('--research-runtime-root='.length);
  if (argv.some((value) => value.startsWith("--") && !['--protected', '--light'].includes(value) && !["--run-id=", "--source-root=", "--source-commit=", "--rongjing-worker-root=", "--rongjing-pre-sign-manifest=", "--echo-runtime-root=", '--component-catalog=', '--research-runtime-root='].some((prefix) => value.startsWith(prefix)))) throw new Error("未知桌面构建参数");
  if (!isolatedMode && (runId || sourceRoot || sourceCommit)) throw new Error("--run-id 仅用于隔离保护构建或轻量构建");
  if (isolatedMode && (!runId || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/.test(runId))) throw new Error("隔离构建须提供唯一 --run-id=<字母数字或连字符>");
  if (lightMode && (!componentCatalog || !path.isAbsolute(componentCatalog) || path.resolve(componentCatalog) !== componentCatalog)) throw new Error('轻量构建须提供 --component-catalog 规范绝对路径');
  if (!lightMode && componentCatalog) throw new Error('组件目录仅用于轻量构建');
  if (rongjingWorkerRoot && (!path.isAbsolute(rongjingWorkerRoot) || path.resolve(rongjingWorkerRoot) !== rongjingWorkerRoot)) throw new Error("融景冻结资源须提供规范绝对路径");
  if (rongjingPreSignManifest && (!path.isAbsolute(rongjingPreSignManifest) || path.resolve(rongjingPreSignManifest) !== rongjingPreSignManifest)) throw new Error("融景签前清单须提供规范绝对路径");
  if (echoRuntimeRoot && (!path.isAbsolute(echoRuntimeRoot) || path.resolve(echoRuntimeRoot) !== echoRuntimeRoot)) throw new Error('Echo 冻结资源须提供规范绝对路径');
  if(researchRuntimeRoot&&(!path.isAbsolute(researchRuntimeRoot)||path.resolve(researchRuntimeRoot)!==researchRuntimeRoot))throw new Error('采集冻结资源须提供规范绝对路径');
  if(researchRuntimeRoot&&(lightMode||platform!=='darwin'||arch!=='arm64'))throw new Error('采集冻结资源当前仅用于 macOS arm64 完整构建');
  const directory = isolatedMode ? path.join(root, ".tmp/protection", runId) : null;
  if (sourceRoot && (!path.isAbsolute(sourceRoot) || sourceRoot !== path.join(directory, "work/source"))) throw new Error("冻结源码入口必须位于本 run 的 work/source");
  if (sourceCommit && !/^[a-f0-9]{40}$/.test(sourceCommit)) throw new Error("冻结源码须提供完整 commit");
  return { protectedMode, lightMode, isolatedMode, componentCatalog, platform, arch, runId, directory, sourceRoot, sourceCommit, rongjingWorkerRoot, rongjingPreSignManifest, echoRuntimeRoot, researchRuntimeRoot,
    stage: directory && path.join(directory, "stage"),
    work: directory && path.join(directory, "work"),
    output: directory && path.join(directory, "dist"),
    external: directory && path.join(directory, "runtime-resources"),
  };
}
export async function requireFreshStage(mode) {
  try { await fs.access(mode.stage); }
  catch (error) { if (error.code === "ENOENT") return; throw error; }
  throw new Error(`保护 stage 已存在，请使用新 run-id：${mode.stage}`);
}
// 构建产物只携带运行文件；第三方知识、许可证与资源保持原文。
export function allowedVendorEntry(name) {
  return !["node_modules", ".git", ".DS_Store", "package-lock.json", "bun.lock", "docs", "tests", "test", "__tests__"].includes(name)
    && !/\.(?:map|bak|orig|tmp)$/.test(name) && !/\.test\.[cm]?tsx?$/.test(name)
    && !name.endsWith(".d.ts") && !/^\.(?:env|echo|codex|agents)/.test(name);
}

/** Copy only the exact source identities already pinned by the core contract. */
export async function copyEchoHookSources(sourceRoot, destination, expectedSources) {
  if (!sourceRoot || !path.isAbsolute(sourceRoot) || path.resolve(sourceRoot) !== sourceRoot || await fs.realpath(sourceRoot) !== sourceRoot) throw new Error('Echo Hook 来源目录无效或含链接');
  const expected = Object.keys(expectedSources).sort();
  if (expected.length !== 22 || expected.some(name => path.posix.isAbsolute(name) || name.includes('\\') || name.includes('\0') || name.split('/').some(part => !part || part === '.' || part === '..') || !/^[a-f0-9]{64}$/.test(expectedSources[name]))) throw new Error('Echo Hook 固定来源清单无效');
  const actual = [];
  async function walk(directory, prefix = '') {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      const relative = path.posix.join(prefix, entry.name), file = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) throw new Error('Echo Hook 来源拒绝符号链接');
      if (entry.isDirectory()) await walk(file, relative);
      else if (entry.isFile()) actual.push(relative);
      else throw new Error('Echo Hook 来源须为普通文件');
    }
  }
  await walk(sourceRoot);
  if (JSON.stringify(actual.sort()) !== JSON.stringify(expected)) throw new Error('Echo Hook 来源必须为固定22文件，存在缺项或额外文件');
  const bytes = new Map();
  for (const relative of expected) {
    const handle = await fs.open(path.join(sourceRoot, relative), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      if (!(await handle.stat()).isFile()) throw new Error('Echo Hook 来源须为普通文件');
      const content = await handle.readFile();
      if (createHash('sha256').update(content).digest('hex') !== expectedSources[relative]) throw new Error(`Echo Hook 固定来源摘要不匹配：${relative}`);
      bytes.set(relative, content);
    } finally { await handle.close(); }
  }
  if (!path.isAbsolute(destination) || path.resolve(destination) !== destination || await fs.realpath(path.dirname(destination)) !== path.dirname(destination)) throw new Error('Echo Hook 输出目录无效或含链接');
  await fs.mkdir(destination, { mode: 0o700 });
  for (const [relative, content] of bytes) {
    const target = path.join(destination, relative);
    await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await fs.writeFile(target, content, { flag: 'wx', mode: 0o400 });
    if (createHash('sha256').update(await fs.readFile(target)).digest('hex') !== expectedSources[relative]) throw new Error('Echo Hook 来源复制后核对失败');
  }
}

// 校验 Git 冻结输入，编译不读取当前工作树的业务源码。
export async function verifyFrozenSource(repositoryRoot, mode) {
  if (!mode.sourceRoot || !mode.sourceCommit) throw new Error("保护构建须提供 --source-root 与 --source-commit 的 Git 冻结输入");
  if (await fs.realpath(mode.sourceRoot) !== mode.sourceRoot) throw new Error("冻结源码根不能通过链接指向其他目录");
  const tree = execFileSync("git", ["ls-tree", "-rz", mode.sourceCommit], { cwd: repositoryRoot, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  const expected = new Set();
  let count = 0;
  for (const item of tree.split("\0").filter(Boolean)) {
    const [metadata, relative] = item.split("\t");
    const [fileMode, type, objectHash] = metadata.split(" ");
    if (type !== "blob") throw new Error(`冻结输入不支持子模块：${relative}`);
    const file = path.join(mode.sourceRoot, relative);
    expected.add(relative);
    const stat = await fs.lstat(file);
    if (fileMode === '120000') throw new Error(`冻结源码拒绝可读外部链接：${relative}`);
    if (!stat.isFile() || await fs.realpath(file) !== file || Boolean(stat.mode & 0o111) !== (fileMode === '100755')) throw new Error(`冻结源码类型或执行权限不一致：${relative}`);
    const bytes = fileMode === "120000" ? Buffer.from(await fs.readlink(file)) : await fs.readFile(file);
    const hash = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
    if (hash !== objectHash) throw new Error(`冻结源码与 commit 不一致：${relative}`);
    count++;
  }
  async function checkClosed(directory, prefix = '') {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await checkClosed(path.join(directory, entry.name), relative);
      else if (!expected.has(relative)) throw new Error(`冻结源码含额外可读输入：${relative}`);
    }
  }
  await checkClosed(mode.sourceRoot);
  return { commit: mode.sourceCommit, trackedFiles: count };
}

// 冻结输入可只读链接到固定 native 资源；候选包必须包含真实目录。
export async function copyRuntimeDirectory(source, destination, options = {}) {
  const resolved = await fs.realpath(source);
  if (process.platform === "darwin") {
    try { await fs.lstat(destination); }
    catch (error) {
      if (error.code !== "ENOENT") throw error;
      await fs.mkdir(path.dirname(destination), { recursive: true });
      execFileSync("/bin/cp", ["-cR", "-P", resolved, destination], { stdio: "pipe" });
      return;
    }
    throw new Error(`保护资源复制目标已存在：${destination}`);
  }
  await fs.cp(resolved, destination, { recursive: true, ...options });
}

export async function verifyZhifaIntegration(root) {
  const directory = path.join(root, "vendor/zhifa");
  const runtimePath = path.join(directory, "integration-runtime.mjs");
  const manifestPath = path.join(directory, "integration-manifest.json");
  for (const file of [runtimePath, manifestPath]) if (!(await fs.lstat(file)).isFile() || await fs.realpath(file) !== file) throw new Error("知发冻结资源必须为本仓普通文件");
  const manifestBytes = await fs.readFile(manifestPath);
  const manifest = JSON.parse(manifestBytes.toString("utf8"));
  const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
  const hashes = (items) => items && Object.keys(items).length > 0 && Object.values(items).every((value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value));
  if (manifest.schemaVersion !== 1 || !/^[a-f0-9]{40}$/.test(manifest.sourceCommit) || !hashes(manifest.sources) || !hashes(manifest.dependencies) || !hashes(manifest.adapterSources) || !Array.isArray(manifest.externalImports) || manifest.externalImports.some((name) => typeof name !== "string" || !isBuiltin(name))) throw new Error("知发冻结清单身份或运行依赖不符");
  const sources = ["feishu.js", "publisher.js", "scheduler.js", "import-preparation.js", "scheduler-allocator.js", "schedule-constraints.json", "publish-attempts.js", "publish-guard.js", "async-utils.js", "account-mapping.js", "platform-reservations.js", "copywriting-validation.js"];
  const exclusions = ["server", "config-store", "bitbrowser", "playwright", "private-settings", "account-data"];
  const externals = ["assert", "crypto", "events", "fs", "http", "http2", "https", "node:crypto", "node:fs", "node:path", "os", "path", "stream", "tty", "url", "util", "zlib"];
  if (JSON.stringify(Object.keys(manifest.sources).sort()) !== JSON.stringify(sources.sort())) throw new Error("知发原模块来源清单不完整或超出允许范围");
  if (!Array.isArray(manifest.exclusions) || JSON.stringify([...manifest.exclusions].sort()) !== JSON.stringify(exclusions.sort())) throw new Error("知发冻结排除范围不符");
  if (JSON.stringify([...manifest.externalImports].sort()) !== JSON.stringify(externals.sort())) throw new Error("知发冻结运行依赖集合不符");
  const adapters = ["prepare-zhifa-integration.mjs", "zhifa-integration-entry.cjs", "zhifa-integration-config.cjs", "zhifa-integration-writing.cjs", "zhifa-publish-recovery.cjs"];
  if (JSON.stringify(Object.keys(manifest.adapterSources).sort()) !== JSON.stringify(adapters.sort())) throw new Error("知发适配来源清单不完整或超出允许范围");
  for (const [name, expected] of Object.entries(manifest.adapterSources)) {
    const file = path.join(root, "scripts", name);
    if (!(await fs.lstat(file)).isFile() || await fs.realpath(file) !== file || sha256(await fs.readFile(file)) !== expected) throw new Error(`知发适配来源摘要不符：${name}`);
  }
  const manifestSha256 = sha256(manifestBytes);
  if (manifest.policySourceSha256 !== sha256(await fs.readFile(path.join(root, 'packages/core/src/publishing-attempt-policy.ts')))) throw new Error('两渠道防重规则源码与冻结资源不一致');
  if (manifestSha256 !== "abf1123e9cfdcc399227ecc93bd6942f21a1ac42fd27764ea48f7b906156c9c7") throw new Error("知发冻结清单摘要不符");
  const bundleSha256 = sha256(await fs.readFile(runtimePath));
  if (bundleSha256 !== manifest.bundleSha256) throw new Error("知发冻结业务资源摘要不符");
  return { runtimePath, sourceCommit: manifest.sourceCommit, bundleSha256, manifestSha256 };
}
export function zhifaIntegrationPlugin(integration) {
  return { name: "tuyan-zhifa-integration", setup(builder) {
    builder.onResolve({ filter: /^tuyan:zhifa-integration$/ }, () => ({ path: integration.runtimePath }));
    builder.onResolve({ filter: /^tuyan:zhifa-(?:preparation|planning)$/ }, (args) => ({ path: args.path, namespace: "tuyan-zhifa-pure" }));
    builder.onLoad({ filter: /.*/, namespace: "tuyan-zhifa-pure" }, (args) => ({ contents: args.path.endsWith("preparation")
      ? 'export { orderAttachmentsForDownload } from "tuyan:zhifa-integration";'
      : 'export { validateImportSchedule, constraints } from "tuyan:zhifa-integration";', loader: "js" }));
  } };
}

export const workerManifestName = "worker-manifest.json";
export const workerCv2PythonSources = Object.freeze({
  "_internal/cv2/__init__.py": "936bd94c5a5debf0212fc751af79d3a163652f3e850259df2159db6aa3ed8ad8",
  "_internal/cv2/version.py": "570ca4d4488ec286db11264bf4634ec4b2c0afca115b23d807c092d91ef0ad8b",
  "_internal/cv2/utils/__init__.py": "7eec381871ce5ecc7129cf8069d00438a42afc8d46af81b7c8c951bc06d33f7d",
  "_internal/cv2/typing/__init__.py": "0d8c61830429da4011364db47094de29eb9db2fd4705c013f563e3e6fa59f419",
  "_internal/cv2/misc/version.py": "893131ab58f01a002fde3b58407448f294a999fccfb23906f5baec1f46dd6219",
  "_internal/cv2/misc/__init__.py": "cabf4f9312ac97145cf3b861b482519f94689a63fd8daaa4b18afe643ba3edc5",
  "_internal/cv2/mat_wrapper/__init__.py": "8b627063a9260cbfeced85f3225f8966e582315624462e05ea3eb45b78f83fd0",
  "_internal/cv2/gapi/__init__.py": "e960408dfab51428910038185c600a2131dd041eadd3f8d9f2191353c062cfe3",
  "_internal/cv2/data/__init__.py": "d76e4f72d7bf3ad079e59c635a0e64a3cba0a67a20675b113323f8f1db4108cc",
  "_internal/cv2/config-3.py": "9a7aadf724b822001f5e963b01fd4e375d45e2cbbe328d2ca7b42a440c083a1c",
  "_internal/cv2/config.py": "1db3463a96f58a82123a847d1507228d9e8a80006de67401ae835917658ebe87",
  "_internal/cv2/load_config_py3.py": "9c22766454a9ac2f6869d37830b2efc699e7b8c3125484e9976c6e677c066029",
});
function verifyCv2PythonDataSources(manifest) {
  const distribution = manifest.toolchain?.distributions?.["opencv-python-headless"];
  if (distribution?.version !== "4.13.0.92" || distribution.record_sha256 !== "19e4ff5bb2c1adc6b4e87efcec842e9e8cc27edc2c0d2488c1f21f4036931804" || !Array.isArray(manifest.analysis_provenance)) throw new Error("OpenCV 数据来源发行版不符");
  for (const [relative, expected] of Object.entries(workerCv2PythonSources)) {
    const source = relative.slice("_internal/".length);
    const plan = manifest.expected_bundle?.[relative];
    const provenance = manifest.analysis_provenance.filter((item) => item.name === source && item.kind === "DATA");
    if (plan?.kind !== "data" || plan.source_sha256 !== expected || provenance.length !== 1 || provenance[0].owner !== "distribution:opencv-python-headless" || provenance[0].relative !== source || provenance[0].sha256 !== expected) throw new Error(`OpenCV 数据来源计划不符：${relative}`);
  }
}
export const workerFramework = "_internal/Python.framework";
export const workerFrameworkPython = `${workerFramework}/Versions/3.13/Python`;
export const workerCodeResources = `${workerFramework}/Versions/3.13/_CodeSignature/CodeResources`;
export function verifyWorkerSigningBase(base) {
  const info = `${workerFramework}/Versions/3.13/Resources/Info.plist`;
  if (!base.bundle_files?.[workerFrameworkPython]?.sha256 || !base.bundle_files?.[info]?.sha256 || !base.macho_files?.includes(workerFrameworkPython) || base.bundle_files?.[workerCodeResources]) throw new Error("融景签前 framework 身份不符");
  const frameworks = new Set(Object.keys(base.bundle_files).flatMap((name) => { const found = name.match(/^(.+?\.framework)\//); return found ? [found[1]] : []; }));
  if (frameworks.size !== 1 || !frameworks.has(workerFramework)) throw new Error("融景签前 framework 允许清单不符");
}
const machoMagic = new Set(["feedface", "cefaedfe", "feedfacf", "cffaedfe", "cafebabe", "bebafeca", "cafebabf", "bfbafeca"]);
export async function isMachO(file) {
  const handle = await fs.open(file, "r");
  try { const bytes = Buffer.alloc(4); await handle.read(bytes, 0, 4, 0); return machoMagic.has(bytes.toString("hex")); }
  finally { await handle.close(); }
}
export async function workerInventory(directory) {
  const root = await fs.realpath(directory);
  if (root !== path.resolve(directory)) throw new Error("融景冻结目录不能通过链接定位");
  const files = {};
  let cv2SourcesVerified = false;
  async function walk(current, prefix = "") {
    for (const entry of await fs.readdir(current, { withFileTypes: true })) {
      const relative = path.posix.join(prefix, entry.name), file = path.join(current, entry.name);
      if (relative === workerManifestName) continue;
      const pythonSource = /\.(?:py|pyc|pyo)$/.test(entry.name);
      if (/^(?:SKILL|AGENTS|CLAUDE)\.md$/i.test(entry.name) || /\.(?:pyx|c|bak|map)$/.test(entry.name) || pythonSource && !Object.hasOwn(workerCv2PythonSources, relative) || ["templates", "backgrounds", "skills", "tests", ".git", ".echo"].includes(entry.name) || entry.name.startsWith(".env")) throw new Error(`融景冻结资源含未允许文件：${relative}`);
      if (pythonSource && !entry.isFile()) throw new Error(`OpenCV 数据必须为普通文件：${relative}`);
      if (entry.isSymbolicLink()) {
        const target = await fs.readlink(file), real = await fs.realpath(file), rel = path.relative(root, real);
        if (path.isAbsolute(target) || !rel || rel.startsWith("..") || path.isAbsolute(rel)) throw new Error(`融景运行库链接越界：${relative}`);
        const stat = await fs.stat(file);
        const directoryLinks = { "_internal/Python.framework/Resources": "Versions/Current/Resources", "_internal/Python.framework/Versions/Current": "3.13" };
        if (!stat.isFile() && !(stat.isDirectory() && directoryLinks[relative] === target)) throw new Error(`融景运行库链接目标不符：${relative}`);
        files[relative] = { symlink: target };
      } else if (entry.isDirectory()) await walk(file, relative);
      else if (entry.isFile()) {
        const bytes = await fs.readFile(file);
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        if (pythonSource) {
          if (!cv2SourcesVerified) {
            const manifestPath = path.join(root, workerManifestName);
            if (!(await fs.lstat(manifestPath)).isFile()) throw new Error("融景构建清单必须为普通文件，不能使用链接");
            verifyCv2PythonDataSources(JSON.parse(await fs.readFile(manifestPath, "utf8")));
            cv2SourcesVerified = true;
          }
          if (sha256 !== workerCv2PythonSources[relative]) throw new Error(`OpenCV 数据文件摘要不符：${relative}`);
        }
        files[relative] = { sha256, size: bytes.length };
      }
      else throw new Error(`融景冻结资源类型不符：${relative}`);
    }
  }
  await walk(root);
  return files;
}
function sameObject(a, b) {
  const keys = Object.keys(a).sort();
  return JSON.stringify(keys) === JSON.stringify(Object.keys(b).sort()) && keys.every((key) => JSON.stringify(a[key]) === JSON.stringify(b[key]));
}
export async function verifyRongjingWorker(directory, target, preSignPath) {
  const manifestPath = path.join(directory, workerManifestName);
  if (!(await fs.lstat(manifestPath)).isFile()) throw new Error("融景构建清单必须为普通文件，不能使用链接");
  const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
  if (manifest.schema !== 1 || manifest.protocol !== "tuyan-rongjing/1" || manifest.entrypoint !== "tuyan-rongjing-worker" || `${manifest.platform?.system}-${manifest.platform?.machine}` !== target) throw new Error("融景冻结身份或平台不符");
  const files = await workerInventory(directory);
  if (!manifest.bundle_files || !sameObject(files, manifest.bundle_files) || !files[manifest.entrypoint]?.sha256) throw new Error("融景冻结文件清单或摘要不符");
  const actualMachO = [];
  for (const [relative, item] of Object.entries(files)) if (item.sha256 && await isMachO(path.join(directory, relative))) actualMachO.push(relative);
  if (JSON.stringify(actualMachO.sort()) !== JSON.stringify([...(manifest.macho_files ?? [])].sort())) throw new Error("融景 Mach-O 允许清单不符");
  const modules = ["core.image_processor", "core.realism_filter", "models.template_model"];
  if (JSON.stringify(Object.keys(manifest.frozen_extensions ?? {}).sort()) !== JSON.stringify(modules.sort())) throw new Error("融景受保护扩展不完整");
  for (const item of Object.values(manifest.frozen_extensions)) if (!files[item.path]?.sha256 || files[item.path].sha256 !== item.sha256) throw new Error("融景扩展身份不符");
  if (manifest.signing) {
    if (!preSignPath) throw new Error("签名后融景清单必须绑定外部签前清单");
    if (!(await fs.lstat(preSignPath)).isFile()) throw new Error("融景签前清单必须为普通文件，不能使用链接");
    const original = await fs.readFile(preSignPath), base = JSON.parse(original.toString("utf8"));
    if (base.signing || createHash("sha256").update(original).digest("hex") !== manifest.signing.pre_sign_manifest_sha256) throw new Error("融景签前清单摘要不符");
    verifyWorkerSigningBase(base);
    const identity = (item) => Object.fromEntries(Object.entries(item).filter(([key]) => !["bundle_files", "frozen_extensions", "signing"].includes(key)));
    if (!sameObject(identity(base), identity(manifest))) throw new Error("融景签名改变了构建身份");
    const added = Object.keys(files).filter((name) => !(name in base.bundle_files)).sort();
    if (Object.keys(base.bundle_files).some((name) => !(name in files)) || JSON.stringify(added) !== JSON.stringify([workerCodeResources]) || JSON.stringify(manifest.signing.code_resources_files) !== JSON.stringify(added) || !files[workerCodeResources]?.sha256) throw new Error("融景签名改变了未授权文件集合");
    const changed = Object.keys(base.bundle_files).filter((name) => JSON.stringify(files[name]) !== JSON.stringify(base.bundle_files[name])).sort();
    if (JSON.stringify(changed) !== JSON.stringify(manifest.signing.changed_macho_files) || changed.some((name) => !base.macho_files.includes(name) || !files[name].sha256 || !base.bundle_files[name].sha256)) throw new Error("融景签名改变了未授权字节或链接");
    if (JSON.stringify(Object.keys(base.frozen_extensions).sort()) !== JSON.stringify(Object.keys(manifest.frozen_extensions).sort())) throw new Error("融景签名改变了扩展集合");
    for (const [module, item] of Object.entries(manifest.frozen_extensions)) if (item.path !== base.frozen_extensions[module].path) throw new Error("融景签名改变了扩展路径");
  } else if (preSignPath) throw new Error("融景清单未登记签名转换");
  return manifest;
}
