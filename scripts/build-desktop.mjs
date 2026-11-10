import { build } from "esbuild";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { prepareWechatChatShare } from './prepare-wechat-chat-share.mjs';
import { copyCatalogBase } from './package-runtime-components.mjs';
import { prepareBrowserAutomationRuntime } from './prepare-browser-automation-runtime.mjs';
import {verifySocialResearchSource,copySocialResearchRuntime} from './prepare-social-research-runtime.mjs';
import { prepareCodexRuntime, manifest as repositoryCodexManifest, verifyCodexResources, desktopRuntimeDirectory } from "./prepare-codex-runtime.mjs";
import { prepareEchoPipelineResources } from "./prepare-echo-pipeline-resources.mjs";
import { prepareComputerUseRuntime } from './prepare-computer-use-runtime.mjs';
import { prepareWindowsGitRuntime } from './prepare-windows-git-runtime.mjs';
import { prepareEchoRuntime } from './prepare-echo-runtime.mjs';
import {prepareVideoRuntime} from './prepare-video-runtime.mjs';
import {prepareMaterialVideo} from './prepare-material-video.mjs';
import { verifyWindowsRongjingWorker } from './windows-rongjing-runtime.mjs';
import { tsImport } from 'tsx/esm/api';
const { resolveEchoRuntimeBundle } = await tsImport('../packages/core/src/echo-runtime-bundle.ts', import.meta.url);
const { desktopBuildChannel, desktopIdentity } = await tsImport('../apps/desktop/src/desktop-profile.ts', import.meta.url);

import { desktopBuildMode, requireFreshStage, ownBundles, notesRendererBundle, nodeEsmBanner, obfuscationOptions, verifyFrozenSource, copyRuntimeDirectory, verifyRongjingWorker, verifyZhifaIntegration, zhifaIntegrationPlugin, allowedVendorEntry, copyEchoHookSources } from "./protection-config.mjs";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const channelOptions = desktopBuildChannel(process.argv.slice(2));
const channel = channelOptions.channel;
const identity = desktopIdentity(channel);
const mode = desktopBuildMode(repositoryRoot, channelOptions.argv);
const frozenSource = mode.isolatedMode ? await verifyFrozenSource(repositoryRoot, mode) : null;
const root = mode.isolatedMode ? mode.sourceRoot : repositoryRoot;
const { ECHO_WORKFLOW_HOOK_SOURCES } = await tsImport(pathToFileURL(path.join(root, 'packages/core/src/echo-hook-package.ts')).href, import.meta.url);
const zhifaIntegration = await verifyZhifaIntegration(root);
const codexManifest = mode.isolatedMode ? JSON.parse(await fs.readFile(path.join(root, "vendor/codex/manifest.json"), "utf8")) : repositoryCodexManifest;
const codexPlatform = mode.platform;
const codexArch = mode.arch;
const buildOutput = process.env.CONTENT_WORKBENCH_BUILD_OUTPUT;
if (buildOutput && (!path.isAbsolute(buildOutput) || path.resolve(buildOutput) !== buildOutput || buildOutput === path.parse(buildOutput).root)) throw new Error('隔离构建输出须为具体的绝对目录');
const runtime = mode.isolatedMode ? mode.stage : buildOutput ?? desktopRuntimeDirectory(root, codexPlatform, codexArch);
if (mode.isolatedMode) await requireFreshStage(mode);
const resourceRoot = mode.protectedMode ? mode.external : path.join(runtime, 'resources');
const runtimeComponents = mode.lightMode ? { ...await copyCatalogBase({ catalogFile: mode.componentCatalog, destination: resourceRoot, target: `${codexPlatform}-${codexArch}`, verifyOnly: true }), channel } : undefined;
if(mode.researchRuntimeRoot)await verifySocialResearchSource({sourceResourceRoot:mode.researchRuntimeRoot,sourceRoot:root,platform:codexPlatform,arch:codexArch});
const researchSkillFiles = {};
let researchRuntime={available:false,target:`${codexPlatform}-${codexArch}`,reason:mode.lightMode?'component-catalog':'not-provided'};
if(!mode.lightMode&&!mode.researchRuntimeRoot&&codexPlatform==='darwin'&&codexArch==='arm64'){
  let existing=false;
  try{await fs.lstat(path.join(resourceRoot,'social-research/runtime/darwin-arm64'));existing=true}catch(error){if(error.code!=='ENOENT')throw error}
  if(existing){const bundle=await verifySocialResearchSource({sourceResourceRoot:resourceRoot,sourceRoot:root,platform:codexPlatform,arch:codexArch});researchRuntime={available:true,target:'darwin-arm64',manifestSha256:bundle.manifestSha256,fileCount:bundle.fileCount,reused:true}}
}
for (const key of Object.keys(codexManifest.targets)) {
  if (key === `${codexPlatform}-${codexArch}`) continue;
  let existing = false;
  try { await fs.access(path.join(runtime, "resources/vendor/codex", key)); existing = true; }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  if (existing) throw new Error(`候选目录含其他平台引擎 ${key}，请先移走该旧候选目录。`);
  let foreignResearch=false;
  try{await fs.lstat(path.join(resourceRoot,'social-research/runtime',key));foreignResearch=true}catch(error){if(error.code!=='ENOENT')throw error}
  if(foreignResearch)throw new Error(`候选目录含其他平台采集组件 ${key}，请使用独立候选目录。`);
}
// 原生依赖不进入 Git 源码快照；下面仍按冻结清单逐文件验证身份。
const codexSource = mode.lightMode ? null : mode.protectedMode ? path.join(repositoryRoot, "vendor/codex", codexManifest.version, `${codexPlatform}-${codexArch}`) : await prepareCodexRuntime(codexPlatform, codexArch);
if (mode.isolatedMode) {
  const target = codexManifest.targets[`${codexPlatform}-${codexArch}`];
  if (!target) throw new Error(`未固定内置引擎平台：${codexPlatform}-${codexArch}`);
  if (!mode.lightMode) await verifyCodexResources(codexSource, target);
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
await build({ ...options, entryPoints: [path.join(root, "apps/desktop/src/main.ts")], outfile: path.join(runtime, "dist/main.mjs"), format: "esm", external: ["electron"], banner: { js: nodeEsmBanner } });
await build({ ...options, entryPoints: [path.join(root, "apps/desktop/src/preload.ts")], outfile: path.join(runtime, "dist/preload.cjs"), format: "cjs", external: ["electron"] });
await build({ bundle: true, platform: 'browser', format: 'iife', target: 'chrome140',
  stdin: { contents: 'import {renderCollage} from "./web/src/components/rongjing/CollagePreview.tsx"; import {installNotesRenderer} from "./apps/desktop/src/notes-renderer.ts"; installNotesRenderer(renderCollage);', resolveDir: root },
  alias: { '@core': path.join(root, 'packages/core/src') }, outfile: path.join(runtime, notesRendererBundle) });
const wechatRules = await fs.readFile(path.join(root, 'skills/wechat-chat-analysis/SKILL.md'), 'utf8') + '\n' + await fs.readFile(path.join(root, 'skills/wechat-chat-analysis/references/workflow.md'), 'utf8');
await build({ ...options, plugins: [zhifaIntegrationPlugin(zhifaIntegration)], define: { "process.env.TUYAN_ZHIFA_PREPARATION_MODULE": "undefined", 'process.env.WORKBENCH_WECHAT_RULES': JSON.stringify(wechatRules) }, entryPoints: [path.join(root, "server/src/desktop-entry.ts")], outfile: path.join(runtime, "dist/server.mjs"), format: "esm", banner: { js: nodeEsmBanner } });
const integrationAfter = await verifyZhifaIntegration(root);
if (integrationAfter.manifestSha256 !== zhifaIntegration.manifestSha256 || integrationAfter.bundleSha256 !== zhifaIntegration.bundleSha256) throw new Error("知发冻结资源在构建期间发生变化");
if (mode.lightMode) {
  await copyCatalogBase({ catalogFile: mode.componentCatalog, destination: resourceRoot, target: `${codexPlatform}-${codexArch}` });
  await fs.access(path.join(resourceRoot,'material-video/bundle.json'));
} else {
await prepareBrowserAutomationRuntime({ sourceRoot: repositoryRoot, resourceRoot });
if(mode.researchRuntimeRoot)researchRuntime=await copySocialResearchRuntime({sourceResourceRoot:mode.researchRuntimeRoot,resourceRoot,sourceRoot:root,platform:codexPlatform,arch:codexArch});
await prepareWindowsGitRuntime({ sourceRoot: root, resourceRoot, platform: codexPlatform });
await prepareComputerUseRuntime({ sourceRoot: root, resourceRoot, platform: codexPlatform, arch: codexArch });
await fs.cp(path.join(root, "resources/product-workspace"), path.join(resourceRoot, "product-workspace"), {
  recursive: true,
  filter: source => allowedVendorEntry(path.basename(source)) && path.basename(source) !== "__pycache__" && !source.endsWith(".pyc")
});
for (const skill of ["xiaohongshu-product-upload", "baidu-netdisk"])
  await fs.access(path.join(resourceRoot, "product-workspace/skills", skill, "SKILL.md"));
const researchAdapters = path.join(resourceRoot, "social-research/android");
await fs.mkdir(path.join(resourceRoot, 'social-research/skill/references'), { recursive: true });
for (const file of ['SKILL.md', 'references/capabilities.md']) {
  const bytes = await fs.readFile(path.join(root, 'skills/social-research', file));
  await fs.writeFile(path.join(resourceRoot, 'social-research/skill', file), bytes);
  researchSkillFiles[file] = createHash('sha256').update(bytes).digest('hex');
}
await fs.cp(path.join(root,'resources/mobile-douyin'),path.join(resourceRoot,'mobile-douyin'),{
  recursive:true,filter:source=>allowedVendorEntry(path.basename(source))&&path.basename(source)!=='__pycache__'&&!source.endsWith('.pyc')
});
for(const file of ['SKILL.md','scripts/worker.py','scripts/android/DraftUiReader.jar'])
  await fs.access(path.join(resourceRoot,'mobile-douyin',file));
await fs.mkdir(researchAdapters, { recursive: true });
for (const file of ["runtime.py", "collect_profile.py", "comments.py", "open_note.py", "research_network.py", "research_setup.py"])
  await fs.copyFile(path.join(root, "tools/social-research-android", file), path.join(researchAdapters, file));
if (mode.protectedMode) await copyRuntimeDirectory(path.join(root, "vendor/animation-effects"), path.join(resourceRoot, "animation-effects"));
else await fs.cp(path.join(root, "vendor/animation-effects"), path.join(resourceRoot, "animation-effects"), { recursive: true, force: true });
if (mode.protectedMode && !mode.rongjingWorkerRoot) throw new Error("保护构建须提供 --rongjing-worker-root 冻结融景程序");
if (codexPlatform === 'win32' && !mode.rongjingWorkerRoot) throw new Error('Windows 构建须提供 --rongjing-worker-root 完整兼容组件目录');
if (channel === 'production' && codexPlatform === 'darwin' && !mode.lightMode && !mode.rongjingWorkerRoot) throw new Error('macOS 正式包须提供 --rongjing-worker-root 冻结融景程序');
if (mode.rongjingWorkerRoot) {
  const target = `${codexPlatform}-${codexArch}`;
  const verifyWorker = codexPlatform === 'win32' ? verifyWindowsRongjingWorker : verifyRongjingWorker;
  const manifest = JSON.parse(await fs.readFile(path.join(mode.rongjingWorkerRoot, "worker-manifest.json"), "utf8"));
  if (manifest.signing && !mode.rongjingPreSignManifest) throw new Error("已签名融景程序须提供 --rongjing-pre-sign-manifest");
  await verifyWorker(mode.rongjingWorkerRoot, target, mode.rongjingPreSignManifest);
  const destination = path.join(resourceRoot, "rongjing", target);
  await copyRuntimeDirectory(mode.rongjingWorkerRoot, destination, { verbatimSymlinks: true, errorOnExist: true, force: false });
  await verifyWorker(destination, target, mode.rongjingPreSignManifest);
}
await fs.mkdir(path.join(resourceRoot, "wechat"), { recursive: true });
await build({ ...options, entryPoints: [path.join(root, "server/src/wechat-worker.ts")], outfile: path.join(resourceRoot, "wechat/worker.mjs"), format: "esm" });
await fs.copyFile(path.join(root, "packages/core/src/vendor/wechat/LICENSE.txt"), path.join(resourceRoot, "wechat/LICENSE.txt"));
await fs.copyFile(path.join(root, "packages/core/src/vendor/wechat/qr/LICENSE.txt"), path.join(resourceRoot, "wechat/QR-LICENSE.txt"));
await fs.copyFile(path.join(root, "packages/core/src/vendor/wechat/source.json"), path.join(resourceRoot, "wechat/source.json"));
// 仅随应用发布静态适配器；本机 Echo 私有来源由用户在设置中显式导入。
const echoResourceRoot = path.join(resourceRoot, "echo");
await fs.mkdir(echoResourceRoot, { recursive: true });
// 固定发行镜像与真实 SHA 清单；构建不读取维护者家目录。
const { EchoWorkflowResources } = await tsImport(pathToFileURL(path.join(root, "packages/core/src/echo-workflow-resources.ts")).href, import.meta.url);
const workflowSource = path.join(root, "resources/echo-workflow-sources");
await new EchoWorkflowResources(workflowSource).verify();
const workflowDestination = path.join(echoResourceRoot, "workflow-sources");
await copyRuntimeDirectory(workflowSource, workflowDestination);
await new EchoWorkflowResources(workflowDestination).verify();
await prepareEchoPipelineResources({ source: path.join(root, "resources/echo-pipeline-sources"), destination: path.join(echoResourceRoot, "pipeline-sources"), modulePath: path.join(root, "packages/core/src/echo-content-pipeline.ts") });
await fs.copyFile(path.join(root, "packages/core/src/echo-hook-runner.py"), path.join(echoResourceRoot, "echo-hook-runner.py"));
if (codexPlatform === 'darwin' || codexPlatform === 'win32') {
  await copyEchoHookSources(path.join(root, 'resources/echo-hook-sources'), path.join(echoResourceRoot, 'hook-sources'), ECHO_WORKFLOW_HOOK_SOURCES);
  if (mode.protectedMode && !mode.echoRuntimeRoot) throw new Error('保护构建须提供 --echo-runtime-root 冻结 Echo 运行资源');
  const target = `${codexPlatform}-${codexArch}`;
  const source = mode.echoRuntimeRoot ?? path.join(repositoryRoot, '.tmp/echo-runtime-build/echo/runtime', target);
  if (!mode.echoRuntimeRoot) await prepareEchoRuntime({ destination: source, platform: codexPlatform, arch: codexArch });
  if (path.basename(source) !== target || path.basename(path.dirname(source)) !== 'runtime' || path.basename(path.dirname(path.dirname(source))) !== 'echo') throw new Error('Echo 冻结资源目录结构无效');
  await resolveEchoRuntimeBundle(path.dirname(path.dirname(path.dirname(source))), codexPlatform, codexArch);
  const destination = path.join(echoResourceRoot, 'runtime', target);
  await copyRuntimeDirectory(source, destination, { verbatimSymlinks: true, errorOnExist: true, force: false });
  await resolveEchoRuntimeBundle(resourceRoot, codexPlatform, codexArch);
}
await prepareVideoRuntime({sourceRoot:root,resourceRoot,platform:codexPlatform,arch:codexArch});
await prepareMaterialVideo({sourceRoot:root,mediaRoot:repositoryRoot,resourceRoot});
}
await copyRuntimeDirectory(mode.isolatedMode ? path.join(mode.work, "web-dist") : path.join(root, "web/dist"), path.join(runtime, "resources/web/dist"));
const workbuddyNotices=path.join(runtime,"resources/web/dist/licenses/workbuddy2api");
await fs.mkdir(workbuddyNotices,{recursive:true});
for(const name of ["LICENSE","source.json"])await fs.copyFile(path.join(root,"tools/workbuddy2api",name),path.join(workbuddyNotices,name));
const codexDestination = path.join(resourceRoot, "vendor/codex", `${codexPlatform}-${codexArch}`);
if (!mode.lightMode) {
await copyRuntimeDirectory(codexSource, codexDestination);
await verifyCodexResources(codexDestination, codexManifest.targets[`${codexPlatform}-${codexArch}`]);
for (const file of ["manifest.json", "LICENSE", "NOTICE"]) {
  await fs.copyFile(path.join(root, "vendor/codex", file), path.join(resourceRoot, "vendor/codex", file));
}
}

const pkg = JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8"));
const commit = mode.isolatedMode ? mode.sourceCommit.slice(0, 7) : execFileSync("git", ["rev-parse", "--short=7", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
if (codexPlatform === 'darwin' && codexArch !== 'arm64') throw new Error('微信聊天分享组件当前只支持 Apple Silicon 构建');
const wechatChatImport = await prepareWechatChatShare({ sourceRoot: root, work: mode.work ?? path.dirname(runtime), bundleId: identity.appId, revision: commit, platform: codexPlatform });
await fs.writeFile(path.join(runtime, "package.json"), JSON.stringify({ name: channel === 'production' ? 'tuyan' : 'tuyan-candidate', productName: identity.name, version: pkg.version, description: pkg.description, author: pkg.author, type: "module", main: "dist/main.mjs" }, null, 2));
const linkedZhifaHelpers = { status: "available", sourceSha256: zhifaIntegration.bundleSha256, manifestSha256: zhifaIntegration.manifestSha256 };
await fs.writeFile(path.join(runtime, "build-info.json"), JSON.stringify({ version: pkg.version, commit, channel, ...(mode.isolatedMode ? { runId: mode.runId, sourceCommit: frozenSource.commit, sourceTrackedFiles: frozenSource.trackedFiles } : {}), ...(runtimeComponents ? { runtimeComponents, distributionMode: 'light' } : {}), codexTarget: `${codexPlatform}-${codexArch}`, codexVersion: codexManifest.version, zhifaIntegration: { status: "bundled", sourceCommit: zhifaIntegration.sourceCommit, bundleSha256: zhifaIntegration.bundleSha256, manifestSha256: zhifaIntegration.manifestSha256 }, zhifaPreparation: linkedZhifaHelpers, zhifaPlanning: linkedZhifaHelpers }, null, 2));
const infoFile = path.join(runtime, 'build-info.json');
const info = JSON.parse(await fs.readFile(infoFile, 'utf8')); info.wechatChatImport = wechatChatImport;
info.socialResearch = { ...researchRuntime, ...(!mode.lightMode ? { skillFiles: researchSkillFiles } : {}) };
await fs.writeFile(infoFile, JSON.stringify(info, null, 2));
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
    const browser = file === path.join(runtime, notesRendererBundle) || file.includes(`${path.sep}resources${path.sep}web${path.sep}`);
    const options = browser ? { ...obfuscationOptions, target: "browser-no-eval" } : obfuscationOptions;
    await fs.writeFile(file, JavaScriptObfuscator.obfuscate(source, options).getObfuscatedCode());
  }
  const infoPath = path.join(runtime, "build-info.json");
  const info = JSON.parse(await fs.readFile(infoPath, "utf8"));
  await fs.writeFile(infoPath, JSON.stringify({ ...info, protection: "phase1", runId: mode.runId, sourceCommit: frozenSource.commit, sourceTrackedFiles: frozenSource.trackedFiles }, null, 2));
}
console.log(`工作台桌面资源已构建：${runtime}`);
