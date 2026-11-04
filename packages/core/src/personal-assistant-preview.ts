import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";

const prefixes = { notes: "note-", "metric-reviews": "review-", research: "research-", "project-reviews": "project-" } as const;
export type AssistantResultKind = keyof typeof prefixes;
export interface AssistantResult { id: string; version: number | null; status: string; markdown: string | null }
export interface AssistantPreviewBinding {
  projectId: string; bundleRoot: string; caller: string; manifestSha256: string; entrySha256: string;
}
type VerifiedBinding = AssistantPreviewBinding & { runtimeFiles: ReadonlyArray<readonly [string, string]> };
export interface AssistantPreviewOptions { pythonPath: string; bindings: readonly AssistantPreviewBinding[] }

export class AssistantPreviewError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 422 | 503) { super(message); }
}

const SHA256 = /^[a-f0-9]{64}$/;

async function interpreterIdentity(pythonPath: string): Promise<string> {
  const info = await stat(pythonPath, { bigint: true });
  if (!info.isFile()) throw new Error("invalid interpreter");
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":");
}

async function verifiedBytes(root: string, name: string, expected: string): Promise<Buffer> {
  const file = path.join(root, name);
  if (await realpath(file) !== file || !(await stat(file)).isFile()) throw new Error("invalid package file");
  const bytes = await readFile(file);
  if (createHash("sha256").update(bytes).digest("hex") !== expected) throw new Error("package file changed");
  return bytes;
}

export class AssistantPreview {
  private constructor(private readonly pythonPath: string, private readonly pythonIdentity: string,
    private readonly bindings: Map<string, VerifiedBinding>) {}

  static async create(options: AssistantPreviewOptions): Promise<AssistantPreview> {
    if (!path.isAbsolute(options.pythonPath)) throw new AssistantPreviewError("助理预览解释器未配置", 503);
    const [pythonPath, pythonIdentity] = await (async () => {
      const canonical = await realpath(options.pythonPath);
      return [canonical, await interpreterIdentity(canonical)] as const;
    })().catch(() => { throw new AssistantPreviewError("助理预览解释器不可用", 503); });
    const bindings = new Map<string, VerifiedBinding>();
    const roots = new Set<string>();
    for (const binding of options.bindings) {
      if (!binding.projectId || !path.isAbsolute(binding.bundleRoot) || !/^[A-Za-z0-9_-]{1,128}$/.test(binding.caller) ||
          !SHA256.test(binding.manifestSha256) || !SHA256.test(binding.entrySha256)) {
        throw new AssistantPreviewError("助理预览项目绑定无效", 503);
      }
      const bundleRoot = await realpath(binding.bundleRoot).catch(() => {
        throw new AssistantPreviewError("助理预览运行包不可用", 503);
      });
      if (bindings.has(binding.projectId) || roots.has(bundleRoot)) throw new AssistantPreviewError("助理预览项目绑定重复", 503);
      roots.add(bundleRoot);
      try {
        const manifest = JSON.parse((await verifiedBytes(bundleRoot, "manifest.json", binding.manifestSha256)).toString("utf8"));
        const files = Object.entries(manifest.runtime_sha256 as Record<string, string>);
        if (!files.length || files.some(([name, digest]) =>
            !/^(?:[a-z0-9_-]+\/)*[a-z0-9_-]+\.py$/.test(name) || typeof digest !== "string" || !SHA256.test(digest))) {
          throw new Error("invalid runtime manifest");
        }
        const runtimeFiles: VerifiedBinding["runtimeFiles"] = [
          ["manifest.json", binding.manifestSha256], ["entry.py", binding.entrySha256], ...files
        ];
        for (const [name, digest] of runtimeFiles) await verifiedBytes(bundleRoot, name, digest);
        bindings.set(binding.projectId, { ...binding, bundleRoot, runtimeFiles });
      } catch {
        throw new AssistantPreviewError("助理预览运行包未通过校验", 503);
      }
    }
    return new AssistantPreview(pythonPath, pythonIdentity, bindings);
  }

  hasProject(projectId: string): boolean { return this.bindings.has(projectId); }

  async read(projectId: string, kind: unknown, id: unknown): Promise<AssistantResult> {
    if (typeof kind !== "string" || !Object.prototype.hasOwnProperty.call(prefixes, kind) ||
        typeof id !== "string" || !new RegExp(`^${prefixes[kind as AssistantResultKind]}[a-f0-9]{32}$`).test(id)) {
      throw new AssistantPreviewError("助理成果种类或编号无效", 400);
    }
    const binding = this.bindings.get(projectId);
    if (!binding) throw new AssistantPreviewError("当前项目没有可查看的助理成果", 404);
    try {
      if (await interpreterIdentity(this.pythonPath) !== this.pythonIdentity) throw new Error("interpreter changed");
      for (const [name, digest] of binding.runtimeFiles) await verifiedBytes(binding.bundleRoot, name, digest);
    } catch {
      throw new AssistantPreviewError("助理预览运行文件已变化或不可用", 503);
    }
    const argv = ["-I", "-B", "-X", "utf8", path.join(binding.bundleRoot, "entry.py"), "preview",
      "--fixture", path.join(binding.bundleRoot, "fixtures", "example"), "--caller", binding.caller, kind, id];
    const { exitCode, value } = await new Promise<{ exitCode: number; value: unknown }>((resolve, reject) => {
      execFile(this.pythonPath, argv, { cwd: binding.bundleRoot, env: {}, encoding: "utf8", timeout: 10_000,
        maxBuffer: 2 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
        if ((error && error.code !== 1) || stderr) {
          reject(new AssistantPreviewError("助理预览运行不可用", 503));
          return;
        }
        try { resolve({ exitCode: error ? 1 : 0, value: JSON.parse(stdout) }); }
        catch { reject(new AssistantPreviewError("助理预览返回无法读取", 503)); }
      });
    });
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new AssistantPreviewError("助理预览返回无效", 503);
    const result = value as Record<string, unknown>;
    if (exitCode === 1) {
      if (Object.keys(result).length === 1 && result.error === "not_available") {
        throw new AssistantPreviewError("当前项目没有该助理成果", 404);
      }
      if (Object.keys(result).length === 1 && result.error === "preview_rejected") {
        throw new AssistantPreviewError("助理成果未通过校验", 422);
      }
      throw new AssistantPreviewError("助理预览运行失败", 503);
    }
    const version = result.version;
    const versionValid = kind === "research" || kind === "notes"
      ? typeof version === "number" && Number.isSafeInteger(version) && version > 0 : version === null;
    if (Object.keys(result).length !== 4 || result.id !== id || !versionValid ||
        typeof result.status !== "string" || !/^[a-z_]{1,40}$/.test(result.status) ||
        (result.status === "completed" ? typeof result.markdown !== "string" : result.markdown !== null)) {
      throw new AssistantPreviewError("助理预览返回无效", 503);
    }
    return result as unknown as AssistantResult;
  }
}
