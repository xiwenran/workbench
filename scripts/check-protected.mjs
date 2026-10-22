import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { listPackage, extractFile, getRawHeader } from "@electron/asar";
import { getCurrentFuseWire, FuseState } from "@electron/fuses";
import { protectedFuses, ownBundles, externalRuntimeRoots, allowedVendorEntry, verifyRongjingWorker, workerFramework } from "./protection-config.mjs";
import { verifyCodexResources, manifest } from "./prepare-codex-runtime.mjs";
import { tsImport } from 'tsx/esm/api';
const { resolveEchoRuntimeBundle } = await tsImport('../packages/core/src/echo-runtime-bundle.ts', import.meta.url);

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
  "skills/xiaohongshu-product-upload/runtime/browser_pages.py",
  "skills/xiaohongshu-product-upload/runtime/delivery_shares.py",
  "skills/xiaohongshu-product-upload/runtime/local_assets.py",
  "skills/xiaohongshu-product-upload/runtime/main_assets.py",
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
  "skills/xiaohongshu-product-upload/scripts/upload.py"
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
export async function inspectProtectedPackage(appPath, preSignPath = path.resolve(appPath, "../../../work/rongjing-pre-sign-manifest.json")) {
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
  const roots = ["wechat", "echo", "vendor", "rongjing", "animation-effects", "social-research", "product-workspace", "mobile-douyin"];
  const actualRoots = (await fs.readdir(external)).sort();
  if (JSON.stringify(actualRoots) !== JSON.stringify(roots.sort())) throw new Error("外置资源根不符合允许清单");
  const [echoPlatform, echoArch] = info.codexTarget.split('-');
  const echoResources = await resolveEchoRuntimeBundle(external, echoPlatform, echoArch);
  const echoManifestRoot = path.join(external, 'echo/runtime', info.codexTarget);
  const echoManifest = JSON.parse(await fs.readFile(path.join(echoManifestRoot, 'manifest.json'), 'utf8'));
  if (!echoResources.capabilities.includes('knowledge-current') || !echoResources.capabilities.includes('knowledge-lint')) throw new Error('Echo 随包能力缺项');
  const researchRoot = path.join(external, "social-research");
  if (JSON.stringify(await fs.readdir(researchRoot)) !== JSON.stringify(["android"])) throw new Error("内容雷达资源目录不符合允许清单");
  const researchFiles = (await fs.readdir(path.join(researchRoot, "android"))).sort();
  if (JSON.stringify(researchFiles) !== JSON.stringify(["collect_profile.py", "comments.py", "runtime.py"])) throw new Error("内容雷达资源文件不符合允许清单");
  const vendorRoots = (await fs.readdir(path.join(external, "vendor"))).sort();
  if (JSON.stringify(vendorRoots) !== JSON.stringify(["codex"])) throw new Error("外置 vendor 不符合允许清单");
  const workerTargets = await fs.readdir(path.join(external, "rongjing"));
  if (JSON.stringify(workerTargets) !== JSON.stringify([info.codexTarget])) throw new Error("融景平台目录不符合允许清单");
  const workerRoot = path.join(external, "rongjing", info.codexTarget);
  const workerManifest = await verifyRongjingWorker(workerRoot, info.codexTarget, preSignPath);
  if (!workerManifest.signing?.pre_sign_manifest_sha256) throw new Error("融景冻结程序缺少受控签名登记");
  execFileSync("/usr/bin/codesign", ["--verify", "--strict", path.join(workerRoot, workerFramework)], { stdio: "pipe" });
  for (const relative of workerManifest.macho_files) execFileSync("/usr/bin/codesign", ["--verify", "--strict", path.join(workerRoot, relative)], { stdio: "pipe" });
  const externalEntries = [];
  async function walk(directory, prefix = "") {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      const relative = path.posix.join(prefix, entry.name);
      if (relative === 'echo/runtime') {
        if (JSON.stringify(await fs.readdir(path.join(directory, entry.name))) !== JSON.stringify([info.codexTarget])) throw new Error('Echo 随包平台目录不符');
        externalEntries.push(...Object.keys(echoManifest.files).map(file => `echo/runtime/${info.codexTarget}/${file}`), `echo/runtime/${info.codexTarget}/manifest.json`);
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
  validateProductWorkspaceEntries(externalEntries.filter(file => file.startsWith("product-workspace/")).map(file => file.slice("product-workspace/".length)));
  validateMobileDouyinEntries(externalEntries.filter(file => file.startsWith("mobile-douyin/")).map(file => file.slice("mobile-douyin/".length)));
  for (const prefix of externalRuntimeRoots) if (!externalEntries.some((file) => file.startsWith(prefix + "/"))) throw new Error(`外置资源缺项：${prefix}`);
  const animationRoot = path.join(external, "animation-effects");
  const animationSkill = await fs.readFile(path.join(animationRoot, "SKILL.md"), "utf8");
  const animationCatalog = JSON.parse(await fs.readFile(path.join(animationRoot, "api/v1/catalog.json"), "utf8"));
  if (!animationSkill.startsWith("---\nname: animation-effects\n") || animationCatalog.count !== 144 || animationCatalog.elements?.length !== 144) throw new Error("动画效果 Skill 或中文词库不完整");
  await verifyCodexResources(path.join(external, "vendor/codex", info.codexTarget), manifest.targets[info.codexTarget]);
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
