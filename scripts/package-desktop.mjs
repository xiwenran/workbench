import { packager } from "@electron/packager";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import JSZip from "jszip";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export async function archiveDirectory(directory, archive) {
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
  // JSZip 默认 UTF-8 编码与语言标记；UNIX 元数据保留 Mach-O 权限及框架符号链接。
  await pipeline(zip.generateNodeStream({ streamFiles: true, platform: "UNIX", compression: "DEFLATE", compressionOptions: { level: 6 } }), createWriteStream(archive, { flags: "wx" }));
}

export function finalizeMacBundle(appPath) {
  if (process.platform !== "darwin") throw new Error("macOS 个人构建须在 Mac 上进行临时签名");
  execFileSync("/usr/libexec/PlistBuddy", ["-c", "Set :CFBundleDisplayName 图言", path.join(appPath, "Contents/Info.plist")]);
  // 只使用 ad-hoc 身份，不查找证书或访问签名凭据；资源固定后重封完整应用。
  execFileSync("/usr/bin/codesign", ["--force", "--deep", "--sign", "-", "--timestamp=none", "--preserve-metadata=entitlements", appPath], { stdio: "inherit" });
  execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", "--verbose=2", appPath], { stdio: "inherit" });
}

async function main() {
  const platform = process.argv[2] ?? process.platform;
  const arch = process.argv[3] ?? (platform === "win32" ? "x64" : process.arch);
  if (!["darwin", "win32"].includes(platform)) throw new Error("桌面包仅支持 macOS 和 Windows");
  if (platform === "darwin" && process.platform !== "darwin") throw new Error("macOS 打包及临时签名须在 Mac 上执行");
  const electronVersion = JSON.parse(await fs.readFile(path.join(root, "node_modules/electron/package.json"), "utf8")).version;
  const buildInfo = JSON.parse(await fs.readFile(path.join(root, "apps/desktop/dist/package/build-info.json"), "utf8"));
  const runId = `${buildInfo.version}-${buildInfo.commit}-${Date.now()}`;
  const packagePaths = await packager({
    dir: path.join(root, "apps/desktop/dist/package"), out: path.join(root, "dist/electron", runId),
    name: "图言", appBundleId: "com.xili.contentworkbench", executableName: "Tuyan",
    platform, arch, electronVersion, overwrite: false, asar: false, prune: false,
    icon: path.join(root, "web/public/branding", platform === "darwin" ? "tuyan-icon.icns" : "tuyan-icon.ico"),
    download: { cacheRoot: path.join(root, ".tmp/electron-phase1/electron-cache") },
    tmpdir: path.join(root, ".tmp/electron-phase1/packager", `${platform}-${arch}-${runId}`),
    darwinDarkModeSupport: true,
    win32metadata: { CompanyName: "Xili", ProductName: "图言", FileDescription: "图言内容工作台" },
  });
  const archives = [];
  for (const packagePath of packagePaths) {
    const archive = `${packagePath}.zip`;
    if (platform === "darwin") finalizeMacBundle(path.join(packagePath, "图言.app"));
    await archiveDirectory(packagePath, archive);
    archives.push(archive);
  }
  console.log(JSON.stringify({ platform, arch, packagePaths, archives, signing: platform === "darwin" ? "adhoc-verified" : "unsigned", notarized: false, installer: false }));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
