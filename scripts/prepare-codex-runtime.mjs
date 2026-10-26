import fs from "node:fs/promises";
import { createReadStream, createWriteStream } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const manifest = JSON.parse(await fs.readFile(path.join(root, "vendor/codex/manifest.json"), "utf8"));
export function desktopRuntimeDirectory(rootDirectory, platform, arch) {
  const name = platform === process.platform && arch === process.arch ? "package" : `package-${platform}-${arch}`;
  return path.join(rootDirectory, "apps/desktop/dist", name);
}
async function digest(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}
export function validateCodexArchiveListing(namesText, verboseText, files) {
  const names = namesText.trim().split(/\r?\n/);
  const verbose = verboseText.trim().split(/\r?\n/);
  if (verbose.some(line => !/^[d-]/.test(line))) throw new Error("Codex 归档含链接或特殊文件，停止解压。");
  for (const name of names) {
    if (name.includes("\\") || name.startsWith("/") || name.split("/").includes("..") ||
      (!name.endsWith("/") && !(name in files))) throw new Error(`Codex 归档成员未在清单内：${name}`);
  }
  return names;
}
export async function verifyCodexResources(directory, target) {
  const realDirectory = await fs.realpath(directory);
  for (const [relative, expected] of Object.entries(target.files)) {
    const file = path.join(directory, relative);
    if (!(await fs.lstat(file)).isFile() || !(await fs.realpath(file)).startsWith(realDirectory + path.sep) ||
      await digest(file) !== expected) throw new Error(`Codex 资源校验失败：${relative}`);
  }
}
export async function prepareCodexRuntime(platform = process.platform, arch = process.arch) {
  const key = `${platform}-${arch}`;
  const target = manifest.targets[key];
  if (!target) throw new Error(`未固定此平台的官方 Codex：${key}`);
  const cache = path.join(root, ".tmp/codex-phase2", manifest.version);
  const destination = path.join(root, "vendor/codex", manifest.version, key);
  const archive = path.join(cache, target.asset);
  await fs.mkdir(cache, { recursive: true });
  let exists = true;
  try { await fs.access(archive); } catch (error) { if (error.code === "ENOENT") exists = false; else throw error; }
  if (!exists) {
    const response = await fetch(target.url, { signal: AbortSignal.timeout(1800000) });
    if (!response.ok || !response.body) throw new Error(`官方 Codex 下载失败：HTTP ${response.status}`);
    const partial = `${archive}.${process.pid}.partial`;
    await pipeline(Readable.fromWeb(response.body), createWriteStream(partial, { flags: "wx" }));
    if (await digest(partial) !== target.archiveSha256) throw new Error(`官方 Codex 下载摘要不匹配：${target.asset}`);
    await fs.rename(partial, archive);
  }
  if (await digest(archive) !== target.archiveSha256) throw new Error(`Codex 缓存损坏：${target.asset}；请移走后重新准备。`);
  let prepared = true;
  try { await fs.access(destination); } catch (error) { if (error.code === "ENOENT") prepared = false; else throw error; }
  if (prepared) {
    await verifyCodexResources(destination, target);
    console.log(`官方 Codex ${manifest.version} 已校验并复用：${key}`);
    return destination;
  }
  validateCodexArchiveListing(execFileSync("tar", ["-tzf", archive], { encoding: "utf8" }),
    execFileSync("tar", ["-tvzf", archive], { encoding: "utf8" }), target.files);
  const staging = await fs.mkdtemp(path.join(cache, `${key}-`));
  execFileSync("tar", ["-xzf", archive, "-C", staging]);
  await verifyCodexResources(staging, target);
  // 覆盖同版本资源；完整目录保持官方布局及随包许可证，不删除旧文件。
  await fs.cp(staging, destination, { recursive: true });
  await verifyCodexResources(destination, target);
  console.log(`官方 Codex ${manifest.version} 资源已准备：${key}`);
  return destination;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await prepareCodexRuntime(process.argv[2] ?? process.platform, process.argv[3] ?? process.arch);
}
