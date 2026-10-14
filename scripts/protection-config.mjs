import path from "node:path";
import fs from "node:fs/promises";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { FuseVersion, FuseV1Options } from "@electron/fuses";

export const ownBundles = ["dist/main.mjs", "dist/preload.cjs", "dist/server.mjs"];
export const externalRuntimeRoots = ["wechat", "echo", "vendor/codex", "vendor/baoyu-skills"];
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
  const positionals = argv.filter((value) => !value.startsWith("--"));
  const platform = positionals[0] ?? process.platform;
  const arch = positionals[1] ?? (platform === "win32" ? "x64" : process.arch);
  const sourceRoot = argv.find((value) => value.startsWith("--source-root="))?.slice(14);
  const sourceCommit = argv.find((value) => value.startsWith("--source-commit="))?.slice(16);
  const runId = argv.find((value) => value.startsWith("--run-id="))?.slice(9);
  if (argv.some((value) => value.startsWith("--") && value !== "--protected" && !value.startsWith("--run-id=") && !value.startsWith("--source-root=") && !value.startsWith("--source-commit="))) throw new Error("未知桌面构建参数");
  if (!protectedMode && (runId || sourceRoot || sourceCommit)) throw new Error("--run-id 仅用于隔离保护构建");
  if (protectedMode && (!runId || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/.test(runId))) throw new Error("保护构建须提供唯一 --run-id=<字母数字或连字符>");
  const directory = protectedMode ? path.join(root, ".tmp/protection", runId) : null;
  if (sourceRoot && (!path.isAbsolute(sourceRoot) || sourceRoot !== path.join(directory, "work/source"))) throw new Error("冻结源码入口必须位于本 run 的 work/source");
  if (sourceCommit && !/^[a-f0-9]{40}$/.test(sourceCommit)) throw new Error("冻结源码须提供完整 commit");
  return { protectedMode, platform, arch, runId, directory, sourceRoot, sourceCommit,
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

// 校验 Git 冻结输入，编译不读取当前工作树的业务源码。
export async function verifyFrozenSource(repositoryRoot, mode) {
  if (!mode.sourceRoot || !mode.sourceCommit) throw new Error("保护构建须提供 --source-root 与 --source-commit 的 Git 冻结输入");
  if (await fs.realpath(mode.sourceRoot) !== mode.sourceRoot) throw new Error("冻结源码根不能通过链接指向其他目录");
  const tree = execFileSync("git", ["ls-tree", "-rz", mode.sourceCommit], { cwd: repositoryRoot, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  let count = 0;
  for (const item of tree.split("\0").filter(Boolean)) {
    const [metadata, relative] = item.split("\t");
    const [fileMode, type, objectHash] = metadata.split(" ");
    if (type !== "blob") throw new Error(`冻结输入不支持子模块：${relative}`);
    const file = path.join(mode.sourceRoot, relative);
    const bytes = fileMode === "120000" ? Buffer.from(await fs.readlink(file)) : await fs.readFile(file);
    const hash = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
    if (hash !== objectHash) throw new Error(`冻结源码与 commit 不一致：${relative}`);
    count++;
  }
  return { commit: mode.sourceCommit, trackedFiles: count };
}

// 冻结输入可只读链接到固定 native 资源；候选包必须包含真实目录。
export async function copyRuntimeDirectory(source, destination) {
  await fs.cp(await fs.realpath(source), destination, { recursive: true });
}
