import { packager } from "@electron/packager";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { wechatSharePath, wechatShareEntitlements, verifyWechatChatShare } from './prepare-wechat-chat-share.mjs';
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import JSZip from "jszip";
import { sign } from "@electron/osx-sign";
import { flipFuses } from "@electron/fuses";
import { verifyWindowsRongjingWorker } from './windows-rongjing-runtime.mjs';
import { verifyComputerUseRuntime } from './prepare-computer-use-runtime.mjs';
import { copyRuntimeDirectory, desktopBuildMode, protectedFuses, verifyFrozenSource, verifyRongjingWorker, workerInventory, workerManifestName, workerFramework, workerFrameworkPython, workerCodeResources, verifyWorkerSigningBase } from "./protection-config.mjs";
import { inspectProtectedPackage, readDesignatedRequirement,verifyVideoSigning } from "./check-protected.mjs";
import { manifest as repositoryCodexManifest, verifyCodexResources, desktopRuntimeDirectory } from "./prepare-codex-runtime.mjs";
import {tsImport} from 'tsx/esm/api';
import { verifyLightResources } from './package-runtime-components.mjs';
const {verifyVideoRuntime}=await tsImport('../packages/core/src/video-runtime.ts',import.meta.url);
const {resolveEchoRuntimeBundle}=await tsImport('../packages/core/src/echo-runtime-bundle.ts',import.meta.url);
const { desktopBuildChannel, desktopIdentity } = await tsImport('../apps/desktop/src/desktop-profile.ts', import.meta.url);

export function packageChannelOptions(argv, buildInfo) {
  const options = desktopBuildChannel(argv);
  if (buildInfo.channel !== options.channel) throw new Error('构建与打包通道不一致，请以相同 --channel 重新构建');
  return { ...options, ...desktopIdentity(options.channel) };
}

export function signingIdentityForChannel(channel, value) {
  if (!['candidate', 'production'].includes(channel)) throw new Error('未知打包通道');
  // Personal sharing may use complete ad-hoc signing; an explicitly supplied identity must still validate.
  return value ? requiredMacSigningIdentity(value) : '';
}

export function validateLightPackageProtection(mode) {
  if (mode.lightMode && mode.platform === 'darwin' && !mode.protectedMode) throw new Error('macOS 轻量打包必须启用 --protected，以签名 ASAR 固定组件摘要');
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export async function archiveDirectory(directory, archive, extraFiles = {}) {
  const zip = new JSZip();
  async function add(entryPath, archivePath) {
    const stat = await fs.lstat(entryPath);
    const options = { date: stat.mtime, unixPermissions: stat.mode, createFolders: false };
    if (stat.isSymbolicLink()) {
      zip.file(archivePath, await fs.readlink(entryPath), options);
    } else if (stat.isDirectory()) {
      zip.file(`${archivePath}/`, null, { ...options, dir: true });
      for (const entry of (await fs.readdir(entryPath)).sort()) await add(path.join(entryPath, entry), `${archivePath}/${entry}`);
    } else if (stat.isFile()) {
      const input = Readable.from((async function* () { yield* createReadStream(entryPath); })(), { objectMode: false });
      zip.file(archivePath, input, options);
    } else throw new Error(`不支持归档的文件类型：${entryPath}`);
  }
  await add(directory, path.basename(directory));
  for (const [name, contents] of Object.entries(extraFiles)) zip.file(name, contents);
  // JSZip 默认 UTF-8 编码与语言标记；UNIX 元数据保留 Mach-O 权限及框架符号链接。
  await pipeline(zip.generateNodeStream({ streamFiles: true, platform: "UNIX", compression: "DEFLATE", compressionOptions: { level: 6 } }), createWriteStream(archive, { flags: "wx" }));
}

export function protectedRuntimeCopyHook(external) {
  return async ({ buildPath }) => {
    // afterCopy 的 buildPath 是 Resources/app；冻结程序保留清单登记的相对链接。
    const destination = path.join(path.dirname(buildPath), "runtime-resources");
    if (process.platform === "darwin") {
      try { await fs.lstat(destination); }
      catch (error) {
        if (error.code !== "ENOENT") throw error;
        execFileSync("/bin/cp", ["-cR", "-P", external, destination], { stdio: "pipe" });
        return;
      }
      throw new Error(`保护资源复制目标已存在：${destination}`);
    }
    await fs.cp(external, destination, { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false });
  };
}

export function bundledEchoRuntimeCopyHook(resourceRoot, platform, arch) {
  const mount = path.join('echo', 'runtime', `${platform}-${arch}`);
  return async ({ buildPath }) => {
    // Packager 忽略 .o 文件。按清单完整复制 Python 的固定运行资源。
    await resolveEchoRuntimeBundle(resourceRoot, platform, arch);
    await copyRuntimeDirectory(path.join(resourceRoot, mount), path.join(buildPath, 'resources', mount), {
      verbatimSymlinks: true, errorOnExist: true, force: false
    });
  };
}

export function requiredMacSigningIdentity(value) {
  const identity = value?.trim();
  if (!identity || !/^[a-f0-9]{40}$/i.test(identity)) {
    throw new Error("macOS 打包需要固定代码签名身份：请设置 WORKBENCH_MAC_SIGNING_IDENTITY 为钥匙串中代码签名证书的 40 位指纹。");
  }
  return identity;
}

export function assertMacSigningIdentityAvailable(identity, listing) {
  const found = listing.split("\n").some((line) => /^\s*\d+\)\s+([a-f0-9]{40})\s+"/i.exec(line)?.[1]?.toLowerCase() === identity.toLowerCase());
  if (!found) throw new Error("钥匙串中没有可用的固定代码签名身份，请先创建或导入证书，再重新打包。");
}

export function macSigningOptions(appPath, identity, shareEntitlements) {
  const signingIdentity = identity ? requiredMacSigningIdentity(identity) : "-";
  const nativeResources = ["app/resources/vendor/codex", "runtime-resources/vendor/codex", "runtime-resources/rongjing", "app/resources/rongjing", "app/resources/echo/runtime", "runtime-resources/echo/runtime",...['app/resources','runtime-resources'].flatMap(root=>['video','node_modules','bin','computer-use'].map(name=>`${root}/${name}`))].map((relative) => path.join(appPath, "Contents/Resources", relative));
  return {
    app: appPath, platform: "darwin", identity: signingIdentity, identityValidation: Boolean(identity),
    preAutoEntitlements: false, preEmbedProvisioningProfile: false, strictVerify: true,
    // 官方引擎及其动态库保留原签名；Electron 内层先签，最后封外层应用。
    ignore: [(filePath) => nativeResources.some((directory) => filePath === directory || filePath.startsWith(directory + path.sep))],
    optionsForFile: (file = '') => ({ timestamp: "none", hardenedRuntime: false,
      ...(file.includes(`${path.sep}ShareWorkbench.appex${path.sep}`) || file.endsWith(`${path.sep}ShareWorkbench.appex`)
        ? { entitlements: shareEntitlements ?? (() => { throw new Error('分享扩展缺少已冻结权限文件'); })() } : {}) }),
  };
}

export async function signVideoRuntime(directory,preSignPath){
  if(process.platform!=='darwin')throw new Error('视频原生库签名须在 Mac 上执行');
  await verifyVideoRuntime(directory);
  const marker=path.join(directory,'video/runtime-manifest.json'),original=await fs.readFile(marker),manifest=JSON.parse(original);
  if(manifest.signing)throw new Error('视频资源已经签名，请使用未签候选');
  await fs.writeFile(preSignPath,original,{flag:'wx'});
  const machoFiles=[],changedFiles=[];
  for(const relative of Object.keys(manifest.files)){
    const file=path.join(directory,relative),handle=await fs.open(file,'r'),magic=Buffer.alloc(4);
    try{await handle.read(magic,0,4,0);}finally{await handle.close();}
    if(!['cffaedfe','cefaedfe','cafebabe','bebafeca','cafebabf','bfbafeca'].includes(magic.toString('hex')))continue;
    machoFiles.push(relative);
    try{execFileSync('/usr/bin/codesign',['--verify','--strict',file],{stdio:'pipe'});}
    catch{execFileSync('/usr/bin/codesign',['--force','--sign','-','--timestamp=none',file],{stdio:'pipe'});}
    const sha=createHash('sha256').update(await fs.readFile(file)).digest('hex');
    if(sha!==manifest.files[relative]){changedFiles.push(relative);manifest.files[relative]=sha;}
  }
  manifest.signing={preSignManifestSha256:createHash('sha256').update(original).digest('hex'),machoFiles,changedFiles};
  await fs.writeFile(marker,JSON.stringify(manifest,null,2)+'\n');
  await verifyVideoSigning(directory,preSignPath);return manifest;
}

export async function finalizeMacBundle(appPath, identity, channel = 'candidate', shareEntitlements) {
  signingIdentityForChannel(channel, identity);
  if (process.platform !== "darwin") throw new Error("macOS 个人构建须在 Mac 上签名");
  execFileSync("/usr/libexec/PlistBuddy", ["-c", `Set :CFBundleDisplayName ${desktopIdentity(channel).name}`, path.join(appPath, "Contents/Info.plist")]);
  // 证书和私钥留在系统钥匙串；这里只使用公开的签名身份指纹。
  await sign(macSigningOptions(appPath, identity, shareEntitlements));
  execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", "--verbose=2", appPath], { stdio: "inherit" });
  const requirement = readDesignatedRequirement(appPath);
  if (identity && requirement.startsWith("cdhash ")) {
    throw new Error("应用签名身份未固定，不能作为工作台更新包安装。");
  }
}

export async function signRongjingWorker(directory, target, preSignPath) {
  const base = await verifyRongjingWorker(directory, target);
  if (base.signing) throw new Error("融景候选已经登记签名，请使用未签冻结产物");
  verifyWorkerSigningBase(base);
  const original = await fs.readFile(path.join(directory, workerManifestName));
  await fs.writeFile(preSignPath, original, { flag: "wx" });
  for (const relative of base.macho_files) {
    if (relative === workerFrameworkPython) continue;
    const file = path.join(directory, relative);
    execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", "--timestamp=none", file], { stdio: "pipe" });
    execFileSync("/usr/bin/codesign", ["--verify", "--strict", file], { stdio: "pipe" });
  }
  const framework = path.join(directory, workerFramework);
  execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", "--timestamp=none", framework], { stdio: "pipe" });
  execFileSync("/usr/bin/codesign", ["--verify", "--strict", framework], { stdio: "pipe" });
  for (const relative of base.macho_files) execFileSync("/usr/bin/codesign", ["--verify", "--strict", path.join(directory, relative)], { stdio: "pipe" });
  const files = await workerInventory(directory);
  const added = Object.keys(files).filter((name) => !(name in base.bundle_files)).sort();
  if (Object.keys(base.bundle_files).some((name) => !(name in files)) || JSON.stringify(added) !== JSON.stringify([workerCodeResources]) || !files[workerCodeResources]?.sha256) throw new Error("签名改变了融景未授权文件集合");
  const changed = Object.keys(base.bundle_files).filter((name) => JSON.stringify(files[name]) !== JSON.stringify(base.bundle_files[name])).sort();
  if (changed.some((name) => !base.macho_files.includes(name) || !files[name].sha256 || !base.bundle_files[name].sha256)) throw new Error("签名改变了融景非 Mach-O 字节或链接");
  const frozen_extensions = Object.fromEntries(Object.entries(base.frozen_extensions).map(([module, item]) => [module, { ...item, sha256: files[item.path].sha256 }]));
  const signed = { ...base, bundle_files: files, frozen_extensions, signing: { pre_sign_manifest_sha256: createHash("sha256").update(original).digest("hex"), changed_macho_files: changed, code_resources_files: added } };
  await fs.writeFile(path.join(directory, workerManifestName), JSON.stringify(signed, null, 2) + "\n");
  await verifyRongjingWorker(directory, target, preSignPath);
  return signed.signing;
}

async function main() {
  const channelOptions = desktopBuildChannel(process.argv.slice(2));
  const skipArchive = channelOptions.argv.includes('--no-archive');
  const mode = desktopBuildMode(root, channelOptions.argv.filter(value => value !== '--no-archive'));
  validateLightPackageProtection(mode);
  const { platform, arch } = mode;
  const macSigningIdentity = platform === 'darwin' ? signingIdentityForChannel(channelOptions.channel, process.env.WORKBENCH_MAC_SIGNING_IDENTITY) : '';
  if (macSigningIdentity) assertMacSigningIdentityAvailable(macSigningIdentity, execFileSync("/usr/bin/security", ["find-identity", "-v", "-p", "codesigning"], { encoding: "utf8" }));
  if (mode.isolatedMode) await verifyFrozenSource(root, mode);
  if (!["darwin", "win32"].includes(platform)) throw new Error("桌面包仅支持 macOS 和 Windows");
  if (platform === "darwin" && process.platform !== "darwin") throw new Error("macOS 打包及临时签名须在 Mac 上执行");
  const codexManifest = mode.isolatedMode ? JSON.parse(await fs.readFile(path.join(mode.sourceRoot, "vendor/codex/manifest.json"), "utf8")) : repositoryCodexManifest;
  const codexTarget = codexManifest.targets[`${platform}-${arch}`];
  if (!codexTarget) throw new Error(`未固定内置引擎平台：${platform}-${arch}`);
  const runtime = mode.isolatedMode ? mode.stage : desktopRuntimeDirectory(root, platform, arch);
  const runtimeResources = mode.protectedMode ? mode.external : path.join(runtime, "resources");
  const buildInfo = JSON.parse(await fs.readFile(path.join(runtime, "build-info.json"), "utf8"));
  if (mode.lightMode !== (buildInfo.distributionMode === 'light')) throw new Error('构建与打包轻量模式不一致');
  if (mode.lightMode) await verifyLightResources(runtimeResources, buildInfo);
  else {
  await verifyComputerUseRuntime(path.join(runtimeResources, 'computer-use', `${platform}-${arch}`), `${platform}-${arch}`);
  if (platform === 'win32') await verifyWindowsRongjingWorker(path.join(runtimeResources, 'rongjing', `${platform}-${arch}`), `${platform}-${arch}`);
  await verifyCodexResources(path.join(runtimeResources, "vendor/codex", `${platform}-${arch}`), codexTarget);
  }
  const electronVersion = JSON.parse(await fs.readFile(path.join(root, "node_modules/electron/package.json"), "utf8")).version;
  const identity = packageChannelOptions(process.argv.slice(2), buildInfo);
  if (buildInfo.codexTarget !== `${platform}-${arch}`) throw new Error("桌面候选与打包目标平台不一致，请重新构建该平台候选。");
  if (mode.protectedMode && (buildInfo.protection !== "phase1" || buildInfo.runId !== mode.runId || buildInfo.sourceCommit !== mode.sourceCommit)) throw new Error("保护候选归属不一致，请核对 run-id。");
  if (mode.lightMode && (buildInfo.runId !== mode.runId || buildInfo.sourceCommit !== mode.sourceCommit)) throw new Error('轻量候选不属于当前冻结构建');
  if (mode.protectedMode && platform !== "darwin") throw new Error("首阶段保护包仅验证 macOS，Windows 保护打包尚未验收。");
  const runId = `${buildInfo.version}-${buildInfo.commit}-${Date.now()}`;
  const vendorIgnore = new RegExp(`[/\\\\]resources[/\\\\]vendor[/\\\\]codex[/\\\\](?!${platform}-${arch}(?:[/\\\\]|$))(?:darwin-arm64|win32-x64)(?:[/\\\\]|$)`);
  const echoIgnore = /[/\\]resources[/\\]echo[/\\]runtime(?:[/\\]|$)/;
  const packagePaths = await packager({
    dir: runtime, out: mode.isolatedMode ? mode.output : path.join(root, "dist/electron", runId),
    name: identity.name, appBundleId: identity.appId, executableName: "Tuyan",
    platform, arch, electronVersion, overwrite: false, asar: mode.protectedMode, asarIntegrityDigest: true, prune: false,
    afterCopy: mode.protectedMode ? [protectedRuntimeCopyHook(mode.external)] : [bundledEchoRuntimeCopyHook(runtimeResources, platform, arch)],
    ignore: mode.protectedMode ? vendorIgnore : [vendorIgnore, echoIgnore],
    icon: path.join(mode.isolatedMode ? mode.sourceRoot : root, "web/public/branding", platform === "darwin" ? "app-icon.icns" : "app-icon.ico"),
    download: { cacheRoot: mode.isolatedMode ? path.join(mode.work, "electron-cache") : path.join(root, ".tmp/electron-phase1/electron-cache") },
    tmpdir: mode.isolatedMode ? path.join(mode.work, "packager") : path.join(root, ".tmp/electron-phase1/packager", `${platform}-${arch}-${runId}`),
    darwinDarkModeSupport: true,
    win32metadata: { CompanyName: "Xili", ProductName: identity.name, FileDescription: "个人内容工作台" },
  });
  const archives = [];
  for (const packagePath of packagePaths) {
    const archive = `${packagePath}.zip`;
    const appPath = path.join(packagePath, `${identity.name}.app`);
    if (platform === 'darwin') {
      const share = wechatSharePath(mode.work ?? path.dirname(runtime));
      if (buildInfo.wechatChatImport?.bundleId !== identity.appId) throw new Error('微信分享组件与应用通道不一致');
      await verifyWechatChatShare(share, buildInfo.wechatChatImport, wechatShareEntitlements(mode.work ?? path.dirname(runtime)));
      await fs.mkdir(path.join(appPath, 'Contents/PlugIns'), { recursive: true });
      await fs.cp(share, path.join(appPath, 'Contents/PlugIns/ShareWorkbench.appex'), { recursive: true });
    }
    if (mode.protectedMode) await flipFuses(appPath, protectedFuses);
    if (mode.protectedMode && !mode.lightMode) await signRongjingWorker(path.join(appPath, "Contents/Resources/runtime-resources/rongjing", `${platform}-${arch}`), `${platform}-${arch}`, path.join(mode.work, "rongjing-pre-sign-manifest.json"));
    const videoPreSignPath=path.join(mode.protectedMode?mode.work:runtime,`video-pre-sign-${mode.protectedMode?'manifest':runId}.json`);
    if(platform==='darwin' && !mode.lightMode)await signVideoRuntime(path.join(appPath,'Contents/Resources',mode.protectedMode?'runtime-resources':'app/resources'),videoPreSignPath);
    if (platform === "darwin") await finalizeMacBundle(appPath, macSigningIdentity, identity.channel, wechatShareEntitlements(mode.work ?? path.dirname(runtime)));
    if (mode.protectedMode) await inspectProtectedPackage(appPath, path.join(mode.work, "rongjing-pre-sign-manifest.json"),videoPreSignPath);
    // 签名完成后再次核对固定资源，防止重签修改官方引擎文件。
    const packagedResources = platform === "darwin" ? path.join(appPath, "Contents/Resources") : path.join(packagePath, "resources");
    if (mode.lightMode) await verifyLightResources(path.join(packagedResources, mode.protectedMode ? 'runtime-resources' : 'app/resources'), buildInfo);
    else {
    await resolveEchoRuntimeBundle(path.join(packagedResources, mode.protectedMode ? 'runtime-resources' : 'app/resources'), platform, arch);
    if (platform === 'win32') await verifyWindowsRongjingWorker(path.join(packagedResources, 'app/resources/rongjing', `${platform}-${arch}`), `${platform}-${arch}`);
    await verifyCodexResources(path.join(packagedResources, mode.protectedMode ? "runtime-resources/vendor/codex" : "app/resources/vendor/codex", `${platform}-${arch}`), codexTarget);
    await verifyComputerUseRuntime(path.join(packagedResources, mode.protectedMode ? 'runtime-resources' : 'app/resources', 'computer-use', `${platform}-${arch}`), `${platform}-${arch}`);
    if(platform==='darwin')await verifyVideoRuntime(path.join(packagedResources,mode.protectedMode?'runtime-resources':'app/resources'));
    }
    if (!skipArchive) {
      await archiveDirectory(packagePath, archive);
      archives.push(archive);
    }
  }
  console.log(JSON.stringify({ platform, arch, channel: identity.channel, packagePaths, archives, signing: platform === "darwin" ? macSigningIdentity ? "identity-verified" : "adhoc-verified" : "unsigned", upgradeAuthorizationValidation: 'not-run', notarized: false, installer: false, protection: mode.protectedMode ? "phase1" : "none", runtimeValidation: "not-run" }));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
