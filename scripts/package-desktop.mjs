import { packager } from "@electron/packager";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const platform = process.argv[2] ?? process.platform;
const arch = process.argv[3] ?? (platform === "win32" ? "x64" : process.arch);
if (!["darwin", "win32"].includes(platform)) throw new Error("桌面包仅支持 macOS 和 Windows");
const electronVersion = JSON.parse(await fs.readFile(path.join(root, "node_modules/electron/package.json"), "utf8")).version;
const buildInfo = JSON.parse(await fs.readFile(path.join(root, "apps/desktop/dist/package/build-info.json"), "utf8"));
const runId = `${buildInfo.version}-${buildInfo.commit}-${Date.now()}`;
const packagePaths = await packager({
  dir: path.join(root, "apps/desktop/dist/package"), out: path.join(root, "dist/electron", runId),
  name: "图言", appBundleId: "com.xili.contentworkbench", executableName: "Tuyan",
  platform, arch, electronVersion, overwrite: false, asar: false, prune: false,
  icon: platform === "darwin" ? path.join(root, "web/public/branding/tuyan-icon.icns") : undefined,
  download: { cacheRoot: path.join(root, ".tmp/electron-phase1/electron-cache") },
  tmpdir: path.join(root, ".tmp/electron-phase1/packager", `${platform}-${arch}-${runId}`),
  darwinDarkModeSupport: true,
  win32metadata: { CompanyName: "Xili", ProductName: "图言", FileDescription: "图言内容工作台" },
});
const archives = [];
for (const packagePath of packagePaths) {
  const archive = `${packagePath}.zip`;
  if (process.platform === "darwin") {
    execFileSync("/usr/bin/ditto", ["-c", "-k", "--norsrc", "--keepParent", packagePath, archive]);
  } else if (process.platform === "win32") {
    execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "Compress-Archive -LiteralPath $env:TUYAN_PACKAGE_INPUT -DestinationPath $env:TUYAN_PACKAGE_ZIP"], { env: { ...process.env, TUYAN_PACKAGE_INPUT: packagePath, TUYAN_PACKAGE_ZIP: archive } });
  } else {
    throw new Error("归档仅支持 macOS 或 Windows 构建主机");
  }
  archives.push(archive);
}
console.log(JSON.stringify({ platform, arch, packagePaths, archives, signed: false, installer: false }));
