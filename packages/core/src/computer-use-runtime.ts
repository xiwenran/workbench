import fs from "node:fs/promises";
import { createReadStream } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import fixedFiles from "../../../vendor/computer-use/files.json" with { type: "json" };

export async function resolveComputerUseRuntime(resourceRoot: string, platform: NodeJS.Platform = process.platform, arch: string = process.arch) {
  const target = `${platform}-${arch}`;
  if (!["darwin-arm64", "win32-x64"].includes(target)) throw new Error("此系统暂不支持电脑操作");
  const directory = path.join(resourceRoot, "computer-use", target);
  if (await fs.realpath(directory) !== directory) throw new Error("电脑操作资源不能重定向");
  const marker = path.join(directory, "runtime-manifest.json");
  if (!(await fs.lstat(marker)).isFile()) throw new Error("电脑操作资源清单无效");
  const manifest = JSON.parse(await fs.readFile(marker, "utf8"));
  if (manifest.schemaVersion !== 1 || manifest.version !== "0.37.0" || manifest.target !== target || !manifest.files || typeof manifest.files !== "object" || Array.isArray(manifest.files)) throw new Error("电脑操作资源版本不匹配");
  const expectedFiles = (fixedFiles as Readonly<Record<string, Readonly<Record<string, string>>>>)[target]!;
  if (JSON.stringify(Object.keys(manifest.files).sort()) !== JSON.stringify(Object.keys(expectedFiles).sort()) || Object.entries(expectedFiles).some(([name, value]) => manifest.files[name] !== value)) throw new Error("电脑操作资源清单偏离固定来源");
  const binary = `bin/cua-driver${platform === "win32" ? ".exe" : ""}`;
  const sdk = "node_modules/@trycua/cua-driver/dist/index.js";
  for (const required of [binary, sdk, "LICENSE", "NOTICE"]) if (!Object.hasOwn(manifest.files, required)) throw new Error("电脑操作资源缺少必要文件");
  const actual: string[] = [];
  async function inventory(folder: string, prefix = "") {
    for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
      const name = prefix + entry.name;
      if (entry.isSymbolicLink()) throw new Error("电脑操作资源不能包含链接");
      if (entry.isDirectory()) await inventory(path.join(folder, entry.name), name + "/");
      else if (!entry.isFile()) throw new Error("电脑操作资源不能包含特殊文件");
      else if (name !== "runtime-manifest.json") actual.push(name);
    }
  }
  await inventory(directory);
  if (JSON.stringify(actual.sort()) !== JSON.stringify(Object.keys(manifest.files).sort())) throw new Error("电脑操作资源存在缺失或额外文件");
  for (const [name, expected] of Object.entries(expectedFiles)) {
    if (!name || name.includes("\\") || path.posix.isAbsolute(name) || name.split("/").some(part => !part || part === "." || part === "..") || !/^[a-f0-9]{64}$/.test(String(expected))) throw new Error("电脑操作资源清单含非法路径或摘要");
    const file = path.join(directory, name);
    if (!(await fs.lstat(file)).isFile() || await fs.realpath(file) !== file) throw new Error("电脑操作资源不能包含链接");
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    if (hash.digest("hex") !== expected) throw new Error(`电脑操作资源校验失败：${name}`);
  }
  return { directory, binary: path.join(directory, binary), sdk: path.join(directory, sdk), version: manifest.version as string };
}
