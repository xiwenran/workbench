import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { listPackage, extractFile, getRawHeader } from "@electron/asar";
import { getCurrentFuseWire, FuseState } from "@electron/fuses";
import { protectedFuses, ownBundles, externalRuntimeRoots, allowedVendorEntry, verifyRongjingWorker, workerFramework } from "./protection-config.mjs";
import { verifyCodexResources, manifest } from "./prepare-codex-runtime.mjs";
import { verifyComputerUseRuntime } from './prepare-computer-use-runtime.mjs';
import { verifyBrowserAutomationRuntime } from './prepare-browser-automation-runtime.mjs';
import { tsImport } from 'tsx/esm/api';
import {validateVideoSourceEntries} from './prepare-video-runtime.mjs';
import {validateMaterialVideoEntries} from './prepare-material-video.mjs';
const { resolveEchoRuntimeBundle } = await tsImport('../packages/core/src/echo-runtime-bundle.ts', import.meta.url);
const {verifyVideoRuntime}=await tsImport('../packages/core/src/video-runtime.ts',import.meta.url);
const { resolveResearchRuntimeBundle } = await tsImport('../packages/core/src/social-research/runtime-bundle.ts', import.meta.url);

export async function verifyVideoSigning(directory,preSignPath){
  const original=await fs.readFile(preSignPath),before=JSON.parse(original),after=JSON.parse(await fs.readFile(path.join(directory,'video/runtime-manifest.json'),'utf8'));
  if(!after.signing||after.signing.preSignManifestSha256!==createHash('sha256').update(original).digest('hex'))throw new Error('视频签名前清单无法匹配');
  for(const key of ['version','target','available','python','lockSha256'])if(before[key]!==after[key])throw new Error('视频签名改变了资源身份');
  if(JSON.stringify(Object.keys(before.files).sort())!==JSON.stringify(Object.keys(after.files).sort()))throw new Error('视频签名改变了文件范围');
  const native=after.signing.machoFiles,changed=after.signing.changedFiles;
  if(!Array.isArray(native)||!Array.isArray(changed)||new Set(native).size!==native.length||native.some(file=>!Object.hasOwn(before.files,file)))throw new Error('视频原生文件登记无效');
  const differences=Object.keys(before.files).filter(file=>before.files[file]!==after.files[file]).sort();
  if(JSON.stringify(differences)!==JSON.stringify([...changed].sort())||differences.some(file=>!native.includes(file)))throw new Error('视频签名改动超出原生文件');
  await verifyVideoRuntime(directory);
  for(const file of native)execFileSync('/usr/bin/codesign',['--verify','--strict',path.join(directory,file)],{stdio:'pipe'});
  return after;
}

export function validateVideoEntries(entries,manifest){
  const sourcePrefixes=['scripts/video/','vendor/video/','tools/handdraw-production/assets/','skills/ip-handdraw-video/'];
  validateVideoSourceEntries(Object.keys(manifest.files).filter(file=>sourcePrefixes.some(prefix=>file.startsWith(prefix))));
  const prefixes=[...sourcePrefixes,'video/','bin/','node_modules/','tools/','skills/'];
  const actual=entries.filter(file=>prefixes.some(prefix=>file.startsWith(prefix))).sort();
  const expected=[...Object.keys(manifest.files),'video/runtime-manifest.json'].sort();
  if(JSON.stringify(actual)!==JSON.stringify(expected))throw new Error('视频运行资源含缺项或清单外文件');
}

export const mobileDouyinResourceFiles = [
  "SKILL.md",
  "scripts/android/DraftUiReader.jar",
  "scripts/android/DraftUiReader.java",
  "scripts/android/DraftUiReader.json",
  "scripts/douyin_draft_ocr.swift",
  "scripts/douyin_draft_xiaomi.py",
  "scripts/douyin_native_control.py",
  "scripts/douyin_ui_reader.py",
  "scripts/test_worker.py",
  "scripts/worker.py",
];
export function validateMobileDouyinEntries(entries) {
  if (JSON.stringify([...entries].sort()) !== JSON.stringify(mobileDouyinResourceFiles)) throw new Error("手机抖音资源清单不符");
}

export const productResourceFiles = [
  "skills/baidu-netdisk/SKILL.md",
  "skills/baidu-netdisk/agents/openai.yaml",
  "skills/baidu-netdisk/config.example.json",
  "skills/baidu-netdisk/references/connection.md",
  "skills/baidu-netdisk/requirements.txt",
  "skills/baidu-netdisk/scripts/batch.py",
  "skills/baidu-netdisk/scripts/mcp_server.py",
  "skills/baidu-netdisk/scripts/netdisk.py",
  "skills/baidu-netdisk/scripts/registry_batch.py",
  "skills/baidu-netdisk/scripts/share_flow.py",
  "skills/xiaohongshu-product-upload/SKILL.md",
  "skills/xiaohongshu-product-upload/SOURCE.json",
  "skills/xiaohongshu-product-upload/VERSION",
  "skills/xiaohongshu-product-upload/assets/product-marketing/blue-orange.png",
  "skills/xiaohongshu-product-upload/assets/product-marketing/college-note.png",
  "skills/xiaohongshu-product-upload/assets/product-marketing/college-panel.png",
  "skills/xiaohongshu-product-upload/assets/product-marketing/college.png",
  "skills/xiaohongshu-product-upload/assets/product-marketing/editorial.png",
  "skills/xiaohongshu-product-upload/assets/product-marketing/purple-yellow.png",
  "skills/xiaohongshu-product-upload/assets/product-marketing/teal-coral.png",
  "skills/xiaohongshu-product-upload/config.example.json",
  "skills/xiaohongshu-product-upload/promotion-input.example.json",
  "skills/xiaohongshu-product-upload/references/product-images.md",
  "skills/xiaohongshu-product-upload/references/usage.md",
  "skills/xiaohongshu-product-upload/requirements.txt",
  "skills/xiaohongshu-product-upload/runtime/audit_log.py",
  "skills/xiaohongshu-product-upload/runtime/batch_upload.py",
  "skills/xiaohongshu-product-upload/runtime/browser_pages.py",
  "skills/xiaohongshu-product-upload/runtime/delivery_shares.py",
  "skills/xiaohongshu-product-upload/runtime/local_assets.py",
  "skills/xiaohongshu-product-upload/runtime/main_assets.py",
  "skills/xiaohongshu-product-upload/runtime/operation_control.py",
  "skills/xiaohongshu-product-upload/runtime/optimized_uploader.py",
  "skills/xiaohongshu-product-upload/runtime/product_state.py",
  "skills/xiaohongshu-product-upload/runtime/product_updates.py",
  "skills/xiaohongshu-product-upload/runtime/promotion_browser.py",
  "skills/xiaohongshu-product-upload/runtime/promotion_results.py",
  "skills/xiaohongshu-product-upload/runtime/promotion_rules.py",
  "skills/xiaohongshu-product-upload/runtime/promotions.py",
  "skills/xiaohongshu-product-upload/runtime/sku_order.py",
  "skills/xiaohongshu-product-upload/runtime/sku_updates.py",
  "skills/xiaohongshu-product-upload/runtime/uploader.py",
  "skills/xiaohongshu-product-upload/scripts/render_product_specs.py",
  "skills/xiaohongshu-product-upload/scripts/upload.py",
  "skills/xiaohongshu-shop-ops/SKILL.md",
  "skills/xiaohongshu-shop-ops/config.example.json",
  "skills/xiaohongshu-shop-ops/references/usage.md",
  "skills/xiaohongshu-shop-ops/requirements.txt",
  "skills/xiaohongshu-shop-ops/runtime/bit_session.py",
  "skills/xiaohongshu-shop-ops/runtime/category_decorate.py",
  "skills/xiaohongshu-shop-ops/runtime/category_plan.py",
  "skills/xiaohongshu-shop-ops/runtime/datacenter_export.py",
  "skills/xiaohongshu-shop-ops/runtime/ops_control.py",
  "skills/xiaohongshu-shop-ops/runtime/orders_export.py",
  "skills/xiaohongshu-shop-ops/scripts/shop_ops.py"
];
export function validateProductWorkspaceEntries(entries) {
  if (JSON.stringify([...entries].sort()) !== JSON.stringify(productResourceFiles)) throw new Error("商品模板与技能资源清单不符");
}

export function validateArchiveEntries(entries) {
  const names = entries.map((name) => name.replace(/^\//, ""));
  const required = ["package.json", "build-info.json", ...ownBundles, "resources/web/dist/index.html"];
  for (const file of required) if (!names.includes(file)) throw new Error(`ASAR 缺少入口：${file}`);
  for (const file of names) {
    if (file === "resources/web/dist/previews" || file.startsWith("resources/web/dist/previews/")) throw new Error("ASAR 含已退出的旧预览目录");
    if (!required.includes(file) && file !== "dist" && file !== "resources" && file !== "resources/web" && file !== "resources/web/dist" && !file.startsWith("resources/web/dist/")) throw new Error(`ASAR 含未允许资源：${file}`);
    if (file.endsWith(".map") || /\.(?:ts|tsx|bak|orig)$/.test(file) || file.split("/").some((name) => !allowedVendorEntry(name))) throw new Error(`ASAR 含开发资源：${file}`);
  }
  return names;
}

export function parseDesignatedRequirement(output) {
  const requirement = output.match(/^(?:# )?designated => (.+)$/m)?.[1];
  if (!requirement) throw new Error("无法读取应用签名身份");
  return requirement;
}

export function readDesignatedRequirement(appPath) {
  const result = spawnSync("/usr/bin/codesign", ["-dr", "-", appPath], { encoding: "utf8" });
  if (result.status !== 0) throw new Error("无法读取应用签名身份");
  return parseDesignatedRequirement(result.stdout);
}
export function validatePlistIntegrity(headerString, plist) {
  const integrity = plist?.ElectronAsarIntegrity;
  const entry = integrity?.["Resources/app.asar"];
  const expectedHash = createHash("sha256").update(headerString).digest("hex");
  if (!integrity || typeof integrity !== "object" || Object.keys(integrity).length !== 1 ||
      entry?.algorithm !== "SHA256" || entry?.hash !== expectedHash) throw new Error("macOS ASAR 完整性条目缺失或 header 摘要不符");
  return { algorithm: entry.algorithm, hash: expectedHash, archive: "Resources/app.asar" };
}
export function validateExternalResourceRoots(entries){
  const roots=["wechat", "echo", "vendor", "rongjing", "animation-effects", "social-research", "product-workspace", "mobile-douyin", "scripts", "video", "bin", "node_modules", "browser-automation", "computer-use", "tools", "skills", "material-video"];
  if(JSON.stringify([...entries].sort())!==JSON.stringify(roots.sort()))throw new Error('外置资源根不符合允许清单');
}
export async function verifyResearchSkill(root, expected) {
  const files = ["SKILL.md", "references/capabilities.md"];
  if (JSON.stringify(Object.keys(expected).sort()) !== JSON.stringify(files) ||
      JSON.stringify((await fs.readdir(root)).sort()) !== JSON.stringify(["SKILL.md", "references"]) ||
      JSON.stringify(await fs.readdir(path.join(root, "references"))) !== JSON.stringify(["capabilities.md"])) {
    throw new Error("采集说明目录或文件不符合允许清单");
  }
  for (const relative of files) {
    const file = path.join(root, relative);
    if (await fs.realpath(file) !== file || !(await fs.lstat(file)).isFile() ||
        createHash("sha256").update(await fs.readFile(file)).digest("hex") !== expected[relative]) {
      throw new Error("采集说明文件身份或摘要不符：" + relative);
    }
  }
}

export async function inspectProtectedPackage(appPath, preSignPath = path.resolve(appPath, "../../../work/rongjing-pre-sign-manifest.json"),videoPreSignPath=path.resolve(appPath,'../../../work/video-pre-sign-manifest.json')) {
  if (!appPath.endsWith(".app")) throw new Error("首阶段检查仅支持 macOS .app");
  const resources = path.join(appPath, "Contents/Resources");
  const archive = path.join(resources, "app.asar");
  const entries = validateArchiveEntries(listPackage(archive));
  const plist = JSON.parse(execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", path.join(appPath, "Contents/Info.plist")], { encoding: "utf8" }));
  const plistIntegrity = validatePlistIntegrity(getRawHeader(archive).headerString, plist);
  for (const forbidden of ["app", "app.asar.unpacked"]) {
    try { await fs.access(path.join(resources, forbidden)); }
    catch (error) { if (error.code === "ENOENT") continue; throw error; }
    throw new Error(`保护包含多余应用目录：${forbidden}`);
  }
  const info = JSON.parse(extractFile(archive, "build-info.json").toString());
  if (info.protection !== "phase1" || !info.runId) throw new Error("ASAR 未包含保护构建身份");
  const external = path.join(resources, "runtime-resources");
  let externalEntries = [];
  if (info.distributionMode === 'light') {
    const { verifyLightResources } = await import('./package-runtime-components.mjs');
    await verifyLightResources(external, info);
    const catalog = JSON.parse(await fs.readFile(path.join(external, info.runtimeComponents.catalogPath), 'utf8'));
    externalEntries = [...Object.keys(catalog.baseFiles), info.runtimeComponents.catalogPath];
    validateProductWorkspaceEntries(externalEntries.filter(file => file.startsWith('product-workspace/')).map(file => file.slice('product-workspace/'.length)));
    validateMobileDouyinEntries(externalEntries.filter(file => file.startsWith('mobile-douyin/')).map(file => file.slice('mobile-douyin/'.length)));
  } else {
  validateExternalResourceRoots(await fs.readdir(external));
  const browserFiles = await verifyBrowserAutomationRuntime({
    sourceRoot: fileURLToPath(new URL("..", import.meta.url)), resourceRoot: external,
  });
  const [echoPlatform, echoArch] = info.codexTarget.split('-');
  const computerUseRoot = path.join(external, 'computer-use');
  if (JSON.stringify(await fs.readdir(computerUseRoot)) !== JSON.stringify([info.codexTarget])) throw new Error('电脑操作平台目录不符');
  const computerUseManifest = await verifyComputerUseRuntime(path.join(computerUseRoot, info.codexTarget), info.codexTarget);
  const echoResources = await resolveEchoRuntimeBundle(external, echoPlatform, echoArch);
  const echoManifestRoot = path.join(external, 'echo/runtime', info.codexTarget);
  const echoManifest = JSON.parse(await fs.readFile(path.join(echoManifestRoot, 'manifest.json'), 'utf8'));
  if (!echoResources.capabilities.includes('knowledge-current') || !echoResources.capabilities.includes('knowledge-lint')) throw new Error('Echo 随包能力缺项');
  const researchRoot = path.join(external, "social-research");
  const researchInfo = info.socialResearch;
  const researchDirectories = ["android", ...(researchInfo?.available ? ["runtime"] : []), ...(researchInfo?.skillFiles ? ["skill"] : [])];
  if (JSON.stringify((await fs.readdir(researchRoot)).sort()) !== JSON.stringify(researchDirectories)) throw new Error("内容雷达资源目录不符合允许清单");
  if (researchInfo?.skillFiles) await verifyResearchSkill(path.join(researchRoot, "skill"), researchInfo.skillFiles);
  let researchEntries = [];
  if (researchInfo?.available) {
    if (researchInfo.target !== info.codexTarget || !/^[a-f0-9]{64}$/.test(researchInfo.manifestSha256)) {
      throw new Error("内容雷达冻结组件身份不符");
    }
    const researchRuntime = await resolveResearchRuntimeBundle(external, echoPlatform, echoArch, researchInfo.manifestSha256);
    const runtimePath = path.join(researchRoot, "runtime");
    if (JSON.stringify(await fs.readdir(runtimePath)) !== JSON.stringify([info.codexTarget]) || researchRuntime.fileCount !== researchInfo.fileCount) {
      throw new Error("内容雷达冻结组件平台或文件数量不符");
    }
    const researchManifest = JSON.parse(await fs.readFile(path.join(researchRuntime.root, "manifest.json"), "utf8"));
    const expectedDirectories = new Set(Object.keys(researchManifest.files).flatMap(file => {
      const parts = file.split("/");
      return parts.slice(0, -1).map((_, index) => parts.slice(0, index + 1).join("/"));
    }));
    async function verifyResearchDirectories(directory, prefix = "") {
      for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const relative = path.posix.join(prefix, entry.name);
        if (!expectedDirectories.has(relative)) throw new Error("内容雷达含未登记目录：" + relative);
        await verifyResearchDirectories(path.join(directory, entry.name), relative);
      }
    }
    await verifyResearchDirectories(researchRuntime.root);
    const prefix = `social-research/runtime/${info.codexTarget}`;
    researchEntries = [...Object.keys(researchManifest.files).map(file => `${prefix}/${file}`), `${prefix}/manifest.json`];
  }
  const researchFiles = (await fs.readdir(path.join(researchRoot, "android"))).sort();
  if (JSON.stringify(researchFiles) !== JSON.stringify(["collect_profile.py", "comments.py", "open_note.py", "research_network.py", "research_setup.py", "runtime.py"])) throw new Error("内容雷达资源文件不符合允许清单");
  const vendorRoots = (await fs.readdir(path.join(external, "vendor"))).sort();
  if (JSON.stringify(vendorRoots) !== JSON.stringify(["codex","video"])) throw new Error("外置 vendor 不符合允许清单");
  const videoManifest=await verifyVideoSigning(external,videoPreSignPath);
  const videoFiles=new Set([...Object.keys(videoManifest.files),'video/runtime-manifest.json']);
  const videoDirectories=new Set([...videoFiles].flatMap(file=>{const parts=file.split('/');return parts.slice(0,-1).map((_,index)=>parts.slice(0,index+1).join('/'));}));
  const workerTargets = await fs.readdir(path.join(external, "rongjing"));
  if (JSON.stringify(workerTargets) !== JSON.stringify([info.codexTarget])) throw new Error("融景平台目录不符合允许清单");
  const workerRoot = path.join(external, "rongjing", info.codexTarget);
  const workerManifest = await verifyRongjingWorker(workerRoot, info.codexTarget, preSignPath);
  if (!workerManifest.signing?.pre_sign_manifest_sha256) throw new Error("融景冻结程序缺少受控签名登记");
  execFileSync("/usr/bin/codesign", ["--verify", "--strict", path.join(workerRoot, workerFramework)], { stdio: "pipe" });
  for (const relative of workerManifest.macho_files) execFileSync("/usr/bin/codesign", ["--verify", "--strict", path.join(workerRoot, relative)], { stdio: "pipe" });
  async function walk(directory, prefix = "") {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      const relative = path.posix.join(prefix, entry.name);
      if (relative === 'computer-use') {
        if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error('电脑操作目录不能重定向');
        externalEntries.push(...Object.keys(computerUseManifest.files).map(file => `computer-use/${info.codexTarget}/${file}`), `computer-use/${info.codexTarget}/runtime-manifest.json`);
        continue;
      }
      if (relative === "browser-automation") {
        externalEntries.push(...browserFiles);
        continue;
      }
      if(videoFiles.has(relative)){if(!entry.isFile())throw new Error('视频资源不是普通文件');externalEntries.push(relative);continue;}
      if(videoDirectories.has(relative)){if(!entry.isDirectory()||entry.isSymbolicLink())throw new Error('视频资源目录不安全');await walk(path.join(directory,entry.name),relative);continue;}
      if (relative === 'echo/runtime') {
        if (JSON.stringify(await fs.readdir(path.join(directory, entry.name))) !== JSON.stringify([info.codexTarget])) throw new Error('Echo 随包平台目录不符');
        externalEntries.push(...Object.keys(echoManifest.files).map(file => `echo/runtime/${info.codexTarget}/${file}`), `echo/runtime/${info.codexTarget}/manifest.json`);
        continue;
      }
      if (relative === "social-research/runtime" && researchEntries.length) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error("内容雷达冻结组件目录不能重定向");
        externalEntries.push(...researchEntries);
        continue;
      }
      if (relative === "rongjing") {
        externalEntries.push(...Object.keys(workerManifest.bundle_files).map((file) => `rongjing/${info.codexTarget}/${file}`), `rongjing/${info.codexTarget}/worker-manifest.json`);
        continue;
      }
      if (!allowedVendorEntry(entry.name) || /\.(?:ts|tsx)$/.test(entry.name)) throw new Error(`外置资源含开发文件：${relative}`);
      if (entry.isSymbolicLink()) throw new Error(`外置资源含未允许符号链接：${relative}`);
      if (entry.isDirectory()) await walk(path.join(directory, entry.name), relative);
      else externalEntries.push(relative);
    }
  }
  await walk(external);
  validateVideoEntries(externalEntries,videoManifest);
  const materialRoot=path.join(external,'material-video'),materialBundle=JSON.parse(await fs.readFile(path.join(materialRoot,'bundle.json'),'utf8'));
  validateMaterialVideoEntries(externalEntries.filter(f=>f.startsWith('material-video/')).map(f=>f.slice('material-video/'.length)),materialBundle);
  for(const [relative,entry]of Object.entries(materialBundle.files)){
    const bytes=await fs.readFile(path.join(materialRoot,relative));
    if(bytes.length!==entry.bytes||createHash('sha256').update(bytes).digest('hex')!==entry.sha256)throw new Error('素材视频包内摘要不符：'+relative);
  }
  validateProductWorkspaceEntries(externalEntries.filter(file => file.startsWith("product-workspace/")).map(file => file.slice("product-workspace/".length)));
  validateMobileDouyinEntries(externalEntries.filter(file => file.startsWith("mobile-douyin/")).map(file => file.slice("mobile-douyin/".length)));
  for (const prefix of externalRuntimeRoots) if (!externalEntries.some((file) => file.startsWith(prefix + "/"))) throw new Error(`外置资源缺项：${prefix}`);
  const animationRoot = path.join(external, "animation-effects");
  const animationSkill = await fs.readFile(path.join(animationRoot, "SKILL.md"), "utf8");
  const animationCatalog = JSON.parse(await fs.readFile(path.join(animationRoot, "api/v1/catalog.json"), "utf8"));
  if (!animationSkill.startsWith("---\nname: animation-effects\n") || animationCatalog.count !== 144 || animationCatalog.elements?.length !== 144) throw new Error("动画效果 Skill 或中文词库不完整");
  await verifyCodexResources(path.join(external, "vendor/codex", info.codexTarget), manifest.targets[info.codexTarget]);
  }
  const fuseWire = await getCurrentFuseWire(appPath);
  for (const [key, expected] of Object.entries(protectedFuses)) {
    if (key === "version") continue;
    if (fuseWire[key] !== (expected ? FuseState.ENABLE : FuseState.DISABLE)) throw new Error(`Electron fuse 不符：${key}`);
  }
  // 语法检查只解析入口，不运行服务、不访问用户数据或模型。
  for (const file of ownBundles) execFileSync(process.execPath, ["--check", `--input-type=${file.endsWith(".cjs") ? "commonjs" : "module"}`], { input: extractFile(archive, file) });
  execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", appPath], { stdio: "pipe" });
  const requirement = readDesignatedRequirement(appPath);
  const signature = requirement.startsWith("cdhash ") ? "adhoc-verified" : "identity-verified";
  return { status: "ok", appPath, buildInfo: info, asarSha256: createHash("sha256").update(await fs.readFile(archive)).digest("hex"), plistIntegrity, archiveEntryCount: entries.length, externalEntryCount: externalEntries.length, fuses: fuseWire, signature, runtimeValidation: "not-run", tamperRejection: "not-run", notarized: false, windowsValidated: false };
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!process.argv[2]) throw new Error("用法：node scripts/check-protected.mjs <隔离候选.app>");
  console.log(JSON.stringify(await inspectProtectedPackage(path.resolve(process.argv[2])), null, 2));
}
