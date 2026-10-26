import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { CURRENT_CAPTURE_SOURCES, captureSectionAnchors } from "./knowledge-current-capture.js";
import { KnowledgeLibrary, KnowledgeLibraryError, type KnowledgeConnection, type KnowledgeAppendTarget } from "./knowledge-library.js";
import { safeIOEnvironment, storageLstat, storageFstat, storageIdentity, sameStorageIdentity, type StorageIdentity } from './windows-safe-io.js';

export interface KnowledgeCurrentReadInput { path: string; zone?: string; section?: string; roadmap?: true }
export interface KnowledgeCurrentReadResult {
  status: "ok" | "unknown"; source_path: string; selector: { type: "zone" | "section" | "roadmap"; value: string };
  content: string; source_sha256: string; reason: string; unknown_count: number;
}
const sha = (value: Buffer) => createHash("sha256").update(value).digest("hex");
const fail = (message: string, code: string): never => { throw new KnowledgeLibraryError(message, code); };
const identityMatches = sameStorageIdentity;

/** 仅宿主准备会话使用：原 CLI 只读取单页隔离镜像，原知识页保持只读。 */
export class KnowledgeCurrentReader {
  constructor(private library: KnowledgeLibrary, private appDataDir: string,
    private sourceRoot = path.join(os.homedir(), "Echo"),
    private pythonCandidates = ["/opt/homebrew/bin/python3", "/usr/local/bin/python3.13", "/usr/local/bin/python3", "/usr/bin/python3"], private assertResources: () => Promise<void> = async () => {},
    private rulesRoot?: () => Promise<string>) {}

  private select(input: KnowledgeCurrentReadInput): KnowledgeCurrentReadResult["selector"] {
    if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some(key => !["path", "zone", "section", "roadmap"].includes(key)) || typeof input.path !== "string") return fail("当前信息读取参数无效", "CURRENT_SELECTOR_INVALID");
    const keys = ["zone", "section", "roadmap"].filter(key => Object.hasOwn(input, key));
    if (keys.length > 1 || (Object.hasOwn(input, "roadmap") && input.roadmap !== true)) return fail("当前信息只能选择一个读取范围", "CURRENT_SELECTOR_INVALID");
    for (const value of [input.zone, input.section]) if (value !== undefined && (typeof value !== "string" || !value.trim() || value.length > 200 || /[\x00-\x1f\x7f]/.test(value))) return fail("当前信息的区块或标题名称无效", "CURRENT_SELECTOR_INVALID");
    if (keys.some(key => input[key as keyof KnowledgeCurrentReadInput] === undefined)) return fail("当前信息选择范围不能为空", "CURRENT_SELECTOR_INVALID");
    return input.roadmap ? { type: "roadmap", value: "当前主线状态" } : input.section !== undefined ? { type: "section", value: input.section } : { type: "zone", value: input.zone ?? "current" };
  }

  private execute(python: string, args: string[], cwd: string, maxBuffer = 4 * 1024 * 1024): Promise<{ exit: number; stdout: string }> {
    return new Promise((resolve, reject) => {
      execFile(python, ["-I", "-B", "-X", "utf8", ...args], { cwd, timeout: 10_000, maxBuffer, env: safeIOEnvironment() }, (error, stdout) => {
        if (error && (error.killed || typeof error.code !== "number")) return reject(new KnowledgeLibraryError("当前信息读取启动、超时或输出上限检查未通过", "CURRENT_EXECUTION_FAILED"));
        resolve({ exit: error ? Number(error.code) : 0, stdout });
      });
    });
  }

  private async sources(root: string): Promise<Map<string, Buffer>> {
    const sources = new Map<string, Buffer>();
    for (const [relative, expected] of Object.entries(CURRENT_CAPTURE_SOURCES)) {
      const file = path.join(root, relative);
      let handle;
      try {
        if (await fs.realpath(file) !== file) return fail("当前信息读取流程路径不安全", "CURRENT_SOURCE_INVALID");
        handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
        const before = await storageFstat(handle);
        if (!before.isFile() || before.nlink !== 1 || before.size > 2 * 1024 * 1024) return fail("当前信息读取流程文件无效", "CURRENT_SOURCE_INVALID");
        const value = Buffer.alloc(before.size + 1); let total = 0;
        while (total < value.length) { const read = await handle.read(value, total, value.length - total, null); if (!read.bytesRead) break; total += read.bytesRead; }
        const after = await storageFstat(handle); const current = await storageLstat(file);
        if (!identityMatches(before, after) || !identityMatches(after, current) || before.size !== total || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || await fs.realpath(file) !== file || sha(value.subarray(0, total)) !== expected) return fail("当前信息读取流程原版本已变化，请核对来源", "CURRENT_SOURCE_CHANGED");
        sources.set(relative, value.subarray(0, total));
      } catch (error) {
        if (error instanceof KnowledgeLibraryError) throw error;
        return fail("当前信息读取流程原文件不可用", "CURRENT_SOURCE_UNAVAILABLE");
      } finally { await handle?.close(); }
    }
    return sources;
  }

  private async unchanged(original: KnowledgeAppendTarget, connection: KnowledgeConnection): Promise<void> {
    const fresh = await this.library.snapshotAppendTarget(original.path, connection);
    if (fresh.target !== original.target || !identityMatches(fresh.identity, original.identity) || !identityMatches(fresh.rootIdentity, original.rootIdentity) || !identityMatches(fresh.parentIdentity, original.parentIdentity) || sha(fresh.bytes) !== sha(original.bytes)) return fail("读取期间知识页或目录已变化，请重新读取", "CURRENT_TARGET_CHANGED");
  }

  async read(input: KnowledgeCurrentReadInput, expected?: KnowledgeConnection): Promise<KnowledgeCurrentReadResult> {
    await this.assertResources();
    const selector = this.select(input);
    const connection = expected ?? (await this.library.status()).connection;
    if (!connection) throw new KnowledgeLibraryError("尚未登记知识库", "NOT_CONFIGURED", 403);
    const original = await this.library.snapshotAppendTarget(input.path, connection);
    return this.readMirror(original.bytes, original.path, selector, () => this.unchanged(original, connection));
  }

  /** 固定规则来源入口，复用单页原 CLI 镜像；不读取知识库目标。 */
  async ruleSource(sourceFile: string, section: string): Promise<{ read: KnowledgeCurrentReadResult; identity: StorageIdentity; sha256: string }> {
    await this.assertResources();
    if (!["config/CLAUDE.md", "config/AGENTS.md"].includes(sourceFile)) return fail("规则来源不在固定文件范围内", "SYNC_SOURCE_INVALID");
    const root = this.rulesRoot ? await this.rulesRoot() : this.sourceRoot;
    const file = path.join(root, sourceFile);
    const snapshot = async () => {
      if (await fs.realpath(file) !== file) return fail("规则来源含符号链接", "SYNC_SOURCE_INVALID");
      const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const before = await storageFstat(handle);
        if (!before.isFile() || before.size > 1024 * 1024) return fail("规则来源不是有效普通文件", "SYNC_SOURCE_INVALID");
        const bytes = Buffer.alloc(before.size + 1); let total = 0;
        while (total < bytes.length) { const result = await handle.read(bytes, total, bytes.length - total, null); if (!result.bytesRead) break; total += result.bytesRead; }
        const after = await storageFstat(handle); const current = await storageLstat(file);
        if (!identityMatches(before, after) || !identityMatches(after, current) || total !== before.size || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || await fs.realpath(file) !== file) return fail("规则读取期间变化", "SYNC_SOURCE_CHANGED");
        const raw = bytes.subarray(0, total); let text: string;
        try { text = new TextDecoder("utf-8", { fatal: true }).decode(raw); } catch { return fail("规则来源不是 UTF-8", "SYNC_SOURCE_INVALID"); }
        return { raw, text, identity: storageIdentity(after), sha256: sha(raw) };
      } finally { await handle.close(); }
    };
    const original = await snapshot();
    const headings = captureSectionAnchors(original.text).filter(title => title.replace(/^#+\s+/, "") === section || title === section);
    if (headings.length !== 1) return fail("规则来源章节缺失、重复或无法精确定位", "SYNC_SECTION_INVALID");
    const guard = async () => { if (this.rulesRoot && await this.rulesRoot() !== root) return fail("规则维护来源连接已变化", "SYNC_SOURCE_CHANGED"); const fresh = await snapshot(); if (!identityMatches(fresh.identity, original.identity) || fresh.sha256 !== original.sha256) return fail("规则来源已变化", "SYNC_SOURCE_CHANGED"); };
    const read = await this.readMirror(original.raw, sourceFile, { type: "section", value: headings[0]! }, guard);
    if (read.status !== "ok") return fail("原流程无法精确定位来源章节", "SYNC_SECTION_INVALID");
    return { read, identity: original.identity, sha256: original.sha256 };
  }

  private async readMirror(originalBytes: Buffer, sourcePath: string, selector: KnowledgeCurrentReadResult["selector"], unchanged: () => Promise<void>): Promise<KnowledgeCurrentReadResult> {
    const originalSha = sha(originalBytes);
    const sources = await this.sources(this.sourceRoot);
    await fs.mkdir(this.appDataDir, { recursive: true });
    if (await fs.realpath(this.appDataDir) !== this.appDataDir) return fail("当前信息读取临时目录不安全", "CURRENT_CASE_INVALID");
    const root = await fs.mkdtemp(path.join(this.appDataDir, "current-reader-")); const identity = await storageLstat(root);
    try {
      for (const [relative, value] of sources) { const file = path.join(root, relative); await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, value, { flag: "wx", mode: 0o600 }); }
      const mirrorFile = path.join(root, "page.md"); await fs.writeFile(mirrorFile, originalBytes, { flag: "wx", mode: 0o600 });
      let python: string | undefined;
      for (const candidate of this.pythonCandidates) {
        try { const result = await this.execute(candidate, ["-c", process.platform === 'win32' ? "import sys,yaml; assert sys.version_info >= (3,10); print('current-ready')" : "import sys,yaml,fcntl; assert sys.version_info >= (3,10); print('current-ready')"], root, 4096); if (result.exit === 0 && result.stdout.trim() === "current-ready") { python = candidate; break; } }
        catch (error) { if (!(error instanceof KnowledgeLibraryError) || error.code !== "CURRENT_EXECUTION_FAILED") throw error; }
      }
      if (!python) return fail("读取当前信息需要本机 Python 3.10+、PyYAML 和文件协作锁支持", "CURRENT_DEPENDENCY_UNAVAILABLE");
      await this.sources(this.sourceRoot); await this.sources(root); await unchanged();
      const args = selector.type === "roadmap" ? ["--roadmap"] : [`--${selector.type}`, selector.value];
      const script = path.join(root, 'scripts/obsidian_capture/capture.py');
      // read-current never invokes the frozen POSIX writer. The empty import
      // module lets the unchanged reader load; any unexpected flock use fails.
      const readBridge = "import sys,types,runpy; sys.modules['fcntl']=types.ModuleType('fcntl'); script=sys.argv.pop(1); sys.argv[0]=script; runpy.run_path(script,run_name='__main__')";
      const result = await this.execute(python, [...(process.platform === 'win32' ? ['-c', readBridge, script] : [script]), "read-current", "--file", mirrorFile, ...args], root);
      await this.sources(this.sourceRoot); await unchanged();
      let parsed: KnowledgeCurrentReadResult;
      try { parsed = JSON.parse(result.stdout) as KnowledgeCurrentReadResult; } catch { return fail("当前信息读取结果无法核对", "CURRENT_RESULT_INVALID"); }
      if (!parsed || !["ok", "unknown"].includes(parsed.status) || result.exit !== (parsed.status === "ok" ? 0 : 1) || parsed.source_path !== mirrorFile || parsed.source_sha256 !== originalSha || JSON.stringify(parsed.selector) !== JSON.stringify(selector) || typeof parsed.content !== "string" || typeof parsed.reason !== "string" || !Number.isSafeInteger(parsed.unknown_count) || parsed.unknown_count < 0 || (parsed.status === "unknown" && parsed.content !== "")) return fail("当前信息读取结果与原页不一致", "CURRENT_RESULT_INVALID");
      return { status: parsed.status, source_path: sourcePath, selector, content: parsed.content, source_sha256: originalSha, reason: parsed.reason, unknown_count: parsed.unknown_count };
    } finally {
      const current = await storageLstat(root);
      if (!current.isDirectory() || current.isSymbolicLink() || !identityMatches(current, identity) || await fs.realpath(root) !== root) return fail("当前信息读取临时目录已变化，无法安全回收", "CURRENT_CASE_CHANGED");
      await fs.rm(root, { recursive: true });
    }
  }
}
