import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import MarkdownIt from "markdown-it";
import { safeIOEnvironment, windowsSafeIO } from './windows-safe-io.js';

export type SectionCaptureType = "pitfall" | "standard";
/** 只列真实标题；原 CLI 按行匹配，任何同名原始行都会使定位含糊。 */
export function captureSectionAnchors(content: string): string[] {
  const lines = content.split(/\r\n|\n|\r/);
  const parser = new MarkdownIt({ html: true }) as unknown as { parse(text: string, env: object): { type: string; map?: [number, number] }[] };
  const frontmatterEnd = lines[0] === "---" ? lines.findIndex((line, index) => index > 0 && /^(---|\.\.\.)$/.test(line)) : -1;
  if (lines[0] === "---" && frontmatterEnd < 0) return [];
  const headings = parser.parse(content, {}).filter(token => token.type === "heading_open" && token.map)
    .map(token => ({ index: token.map![0], line: lines[token.map![0]]! })).filter(heading => heading.index > frontmatterEnd && /^#{1,6}\s+\S/.test(heading.line));
  const counts = new Map<string, number>();
  for (const line of lines) counts.set(line.trim(), (counts.get(line.trim()) ?? 0) + 1);
  return headings.filter(({ index, line }, position) => {
    if (counts.get(line.trim()) !== 1) return false;
    const level = line.match(/^#+/)![0].length;
    let rawEnd = -1, headingEnd = -1;
    for (let n = index + 1; n < lines.length; n++) { const candidate = lines[n]!; if (/^(#+)\s+/.test(candidate) && candidate.match(/^#+/)![0].length <= level) { rawEnd = n; break; } }
    for (let n = position + 1; n < headings.length; n++) { const candidate = headings[n]!; if (candidate.line.match(/^#+/)![0].length <= level) { headingEnd = candidate.index; break; } }
    return rawEnd === headingEnd;
  }).map(heading => heading.line);
}

export const CURRENT_CAPTURE_SOURCES = {
  "scripts/obsidian_capture/capture.py": "6e4542b5381b0f1f15515b355d1cda1dda737996c9ff327b8862d64386cddfc2",
  "scripts/obsidian_capture/types.yml": "50371ff8be58fa60cd90c9c7a435fba7b0931c8a1a2c88f122991ab55d7691b0",
  "scripts/obsidian_lint/graph.py": "25cbcd4965cc2e41c1a05cfc9a32808ac4ef2151386423c690410d26a610ec58",
  "scripts/obsidian_lint/fm_compat.py": "65c1cfbcc5a735132c6dcb9405dc3a1f23edbc59126d45a0b1779e20f4fee375",
  "scripts/obsidian_lint/nx_compat.py": "a888b39d4a05dd7ada5199aa663f4bb7db42cddb3efe86a1ede2cc4b85037b06"
} as const;
const sha = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
// The frozen business computation performs every protocol/route/duplicate/zone
// check. This adapter only materializes its result inside the isolated mirror.
export const WINDOWS_CAPTURE_COMPUTE = "import sys,types,runpy; from pathlib import Path; sys.modules['fcntl']=types.ModuleType('fcntl'); a=sys.argv[1:]; script=a.pop(0); m=runpy.run_path(script); protocol=m['load_write_protocol'](a[a.index('--protocol')+1]); content=Path(a[a.index('--content-file')+1]).read_text(encoding='utf-8'); vault=Path(a[a.index('--vault')+1]); c=m['_compute_write'](protocol,content,vault=vault); print(c.message if c.blocked else c.diff); assert not c.blocked and c.target_path is not None and c.after_text is not None; c.target_path.write_bytes(c.after_text.encode('utf-8')) if a[0]=='write' else None";
export class KnowledgeCurrentCaptureError extends Error {
  constructor(message: string, readonly code: string, readonly attempted = false) { super(message); }
}
export interface CurrentCaptureCase {
  root: string; identity: { dev: number; ino: number }; python: string; targetName: string;
  originalSha: string; contentSha: string; protocolSha: string; outputSha: string; output: Buffer; diff: string;
}

async function bytes(file: string, limit = 2 * 1024 * 1024): Promise<Buffer> {
  if (await fs.realpath(file) !== file) throw new KnowledgeCurrentCaptureError("记录流程文件路径包含符号链接", "CURRENT_SOURCE_INVALID");
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.nlink !== 1 || before.size > limit) throw new KnowledgeCurrentCaptureError("记录流程需要独立普通文件", "CURRENT_SOURCE_INVALID");
    const buffer = Buffer.alloc(limit + 1); let total = 0;
    while (total < buffer.length) { const { bytesRead } = await handle.read(buffer, total, buffer.length - total, null); if (!bytesRead) break; total += bytesRead; }
    const after = await handle.stat(); const current = await fs.lstat(file);
    if (total > limit || before.dev !== after.dev || before.ino !== after.ino || after.dev !== current.dev || after.ino !== current.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || await fs.realpath(file) !== file) throw new KnowledgeCurrentCaptureError("记录流程文件读取期间变化", "CURRENT_SOURCE_CHANGED");
    return buffer.subarray(0, total);
  } finally { await handle.close(); }
}

/** 固定原 CLI 的宿主适配；不注册为模型工具，也不改变模型目录权限。 */
export class KnowledgeCurrentCapture {
  constructor(private appDataDir: string, private sourceRoot = path.join(os.homedir(), "Echo"), private pythonCandidates = ["/opt/homebrew/bin/python3", "/usr/local/bin/python3.13", "/usr/local/bin/python3", "/usr/bin/python3"]) {}
  private execute(python: string, args: string[], cwd: string, maxBuffer = 4 * 1024 * 1024): Promise<{ exit: number; stdout: string }> {
    return new Promise((resolve, reject) => {
      execFile(python, ["-I", "-B", "-X", "utf8", ...args], { cwd, timeout: 10_000, maxBuffer, env: safeIOEnvironment() }, (error, stdout) => {
        if (error && (error.killed || typeof error.code !== "number")) return reject(new KnowledgeCurrentCaptureError("记录流程启动、超时或输出上限检查未通过", "CURRENT_EXECUTION_FAILED"));
        resolve({ exit: error ? Number(error.code) : 0, stdout });
      });
    });
  }
  private async python(): Promise<string> {
    for (const candidate of this.pythonCandidates) {
      try {
        const result = await this.execute(candidate, ["-c", process.platform === 'win32' ? "import sys,yaml,msvcrt,ctypes; assert sys.version_info >= (3,10); assert ctypes.WinDLL('kernel32').SetFileInformationByHandle; print('current-ready')" : "import sys,yaml,fcntl; assert sys.version_info >= (3,10); print('current-ready')"], this.appDataDir, 4096);
        if (result.exit === 0 && result.stdout.trim() === "current-ready") return candidate;
      } catch (error) { if (!(error instanceof KnowledgeCurrentCaptureError)) throw error; }
    }
    throw new KnowledgeCurrentCaptureError("更新当前区需要本机 Python 3.10+、PyYAML 和文件协作锁支持；当前环境不可用", "CURRENT_DEPENDENCY_UNAVAILABLE");
  }
  private async sources(root: string): Promise<Map<string, Buffer>> {
    const result = new Map<string, Buffer>();
    for (const [relative, expected] of Object.entries(CURRENT_CAPTURE_SOURCES)) {
      let value: Buffer;
      try { value = await bytes(path.join(root, relative)); }
      catch { throw new KnowledgeCurrentCaptureError("记录流程原文件缺失或路径不安全，当前区未更新", "CURRENT_SOURCE_UNAVAILABLE"); }
      if (sha(value) !== expected) throw new KnowledgeCurrentCaptureError("记录流程原版本已变化，请核对来源后再更新", "CURRENT_SOURCE_CHANGED");
      result.set(relative, value);
    }
    return result;
  }
  async previewSection(original: Buffer, content: string, targetName: string, type: SectionCaptureType, anchor: string): Promise<CurrentCaptureCase> {
    if ((type !== "pitfall" && type !== "standard") || !captureSectionAnchors(original.toString("utf8")).includes(anchor)) throw new KnowledgeCurrentCaptureError("目标章节不存在、重复或不是可定位的真实标题", "SECTION_ANCHOR_INVALID");
    return this.preview(original, content, targetName, { type, anchor });
  }
  async previewZone(original: Buffer, content: string, targetName: string, zone: string): Promise<CurrentCaptureCase> {
    if (!zone.trim() || zone.length > 200 || /[\x00-\x1f\x7f]/.test(zone)) throw new KnowledgeCurrentCaptureError("同步区名称无效", "CURRENT_ZONE_INVALID");
    return this.preview(original, content, targetName, undefined, zone);
  }
  async previewPublicationRecord(original: Buffer, content: string, targetName: string, anchor: string): Promise<CurrentCaptureCase> {
    if (targetName !== "个人简介.md" || !captureSectionAnchors(original.toString("utf8")).includes(anchor)) throw new KnowledgeCurrentCaptureError("发布记录目标或真实章节无效", "SECTION_ANCHOR_INVALID");
    return this.preview(original, content, targetName, { type: "article-publish", anchor });
  }
  async preview(original: Buffer, content: string, targetName: string, section?: { type: SectionCaptureType | "article-publish"; anchor: string }, zone = "current"): Promise<CurrentCaptureCase> {
    if (path.basename(targetName) !== targetName || !targetName.toLowerCase().endsWith(".md")) throw new KnowledgeCurrentCaptureError("当前区目标文件名无效", "CURRENT_TARGET_INVALID");
    await fs.mkdir(this.appDataDir, { recursive: true });
    if (await fs.realpath(this.appDataDir) !== this.appDataDir) throw new KnowledgeCurrentCaptureError("记录流程临时目录不安全", "CURRENT_CASE_INVALID");
    const originals = await this.sources(this.sourceRoot); const python = await this.python();
    const root = await fs.mkdtemp(path.join(this.appDataDir, "current-capture-")); const identity = await fs.stat(root);
    for (const [relative, value] of originals) {
      const file = path.join(root, relative); await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, value, { flag: "wx", mode: 0o600 });
    }
    const originalSha = sha(original); const protocol = JSON.stringify({ route_id: section ? section.type === "pitfall" ? "project-pitfall" : section.type : "project_current_update", template_id: section?.type ?? "project-current", target_file: targetName, allowed_anchor: section?.anchor ?? zone, operation: section ? "append" : "replace_zone", duplicate_policy: section ? "block" : "replace", no_safe_route: "block", requires_user_confirmation: true, expected_source_sha256: originalSha });
    await fs.writeFile(path.join(root, "backup-before.md"), original, { flag: "wx", mode: 0o600 });
    await fs.writeFile(path.join(root, "content.md"), content, { flag: "wx", mode: 0o600 });
    await fs.writeFile(path.join(root, "protocol.json"), protocol, { flag: "wx", mode: 0o600 });
    const mirror = path.join(root, "mirror"); await fs.mkdir(mirror); await fs.writeFile(path.join(mirror, targetName), original, { flag: "wx", mode: 0o600 });
    const prepared: CurrentCaptureCase = { root, identity: { dev: identity.dev, ino: identity.ino }, python, targetName, originalSha, contentSha: sha(content), protocolSha: sha(protocol), outputSha: '', output: Buffer.alloc(0), diff: "" };
    await this.assertCase(prepared);
    const dry = await this.run(prepared, "dry-run", mirror);
    if (dry.exit !== 0) throw new KnowledgeCurrentCaptureError(section ? "章节追加被原记录流程拒绝，请检查重复内容和目标章节" : "当前区缺失、重复、结构不完整或草稿含区块标记，请检查目标页", section ? "SECTION_PREVIEW_REJECTED" : "CURRENT_ZONE_INVALID");
    const write = await this.run(prepared, "write", mirror);
    if (write.exit !== 0) throw new KnowledgeCurrentCaptureError("当前区预览计算未完成，原知识页未写入", "CURRENT_PREVIEW_FAILED");
    prepared.output = await bytes(path.join(mirror, targetName)); prepared.diff = dry.stdout;
    prepared.outputSha = sha(prepared.output);
    await fs.writeFile(path.join(root, 'computed-output.md'), prepared.output, { flag: 'wx', mode: 0o600 });
    await this.assertCase(prepared); return prepared;
  }
  private run(value: CurrentCaptureCase, action: "write" | "dry-run", vault: string) {
    const script = path.join(value.root, "scripts/obsidian_capture/capture.py");
    // Only the isolated mirror uses this adapter. Actual library writes always
    // go through Win32 pinned handles below; the frozen business source is intact.
    return this.execute(value.python, [...(process.platform === 'win32' ? ['-c', WINDOWS_CAPTURE_COMPUTE, script] : [script]), action, "--vault", vault, "--protocol", path.join(value.root, "protocol.json"), "--content-file", path.join(value.root, "content.md"), ...(action === "write" ? ["--confirm"] : [])], value.root);
  }
  private runInDirectory(value: CurrentCaptureCase, fd: number, identity: { dev: number; ino: number }): Promise<{ exit: number }> {
    // 仅启动桥：进入已核验目录对象后调用原公开 CLI，不计算或改写正文。
    const bridge = "import os,sys,stat,runpy; s=os.fstat(3); assert stat.S_ISDIR(s.st_mode) and (s.st_dev,s.st_ino)==(int(sys.argv[1]),int(sys.argv[2])); os.fchdir(3); script=sys.argv[3]; sys.argv=[script]+sys.argv[4:]; runpy.run_path(script,run_name='__main__')";
    const args = ["-I", "-B", "-c", bridge, String(identity.dev), String(identity.ino), path.join(value.root, "scripts/obsidian_capture/capture.py"), "write", "--vault", ".", "--protocol", path.join(value.root, "protocol.json"), "--content-file", path.join(value.root, "content.md"), "--confirm"];
    return new Promise((resolve, reject) => {
      const child = spawn(value.python, args, { cwd: value.root, env: { PYTHONDONTWRITEBYTECODE: "1" }, stdio: ["ignore", "pipe", "pipe", fd] });
      let exceeded = false; let total = 0; let timedOut = false; let failed = false;
      const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, 10_000);
      const count = (chunk: Buffer) => { total += chunk.length; if (total > 4 * 1024 * 1024) { exceeded = true; child.kill("SIGKILL"); } };
      child.stdout!.on("data", count); child.stderr!.on("data", count);
      child.once("error", () => { failed = true; });
      child.once("close", (exit, signal) => {
        clearTimeout(timer);
        if (failed || timedOut || exceeded || signal || exit === null) reject(new KnowledgeCurrentCaptureError("记录流程启动、超时或输出检查未通过", "CURRENT_EXECUTION_FAILED"));
        else resolve({ exit });
      });
    });
  }
  async assertCase(value: CurrentCaptureCase): Promise<void> {
    const root = await fs.lstat(value.root);
    if (!root.isDirectory() || root.isSymbolicLink() || await fs.realpath(value.root) !== value.root || root.dev !== value.identity.dev || root.ino !== value.identity.ino) throw new KnowledgeCurrentCaptureError("记录流程临时目录已变化，请重新预览", "CURRENT_CASE_CHANGED");
    await this.sources(this.sourceRoot); await this.sources(value.root);
    for (const [name, expected] of [["backup-before.md", value.originalSha], ["content.md", value.contentSha], ["protocol.json", value.protocolSha]]) {
      if (sha(await bytes(path.join(value.root, name!))) !== expected) throw new KnowledgeCurrentCaptureError("记录流程草稿、协议或原文副本已变化，请重新预览", "CURRENT_CASE_CHANGED");
    }
    if (value.outputSha && sha(await bytes(path.join(value.root, 'computed-output.md'))) !== value.outputSha) throw new KnowledgeCurrentCaptureError('原流程计算结果已变化，请重新预览', 'CURRENT_CASE_CHANGED');
  }
  async confirm(value: CurrentCaptureCase, parent: string, guard: () => Promise<void>, expectedParent?: { dev: number; ino: number }): Promise<void> {
    await this.assertCase(value);
    if (process.platform === 'win32') {
      if (!value.outputSha || value.outputSha !== sha(value.output)) throw new KnowledgeCurrentCaptureError('原流程计算的最终内容已变化，请重新预览', 'CURRENT_CASE_CHANGED');
      const identity = await fs.lstat(parent);
      if (!identity.isDirectory() || identity.isSymbolicLink() || expectedParent && (identity.dev !== expectedParent.dev || identity.ino !== expectedParent.ino)) throw new KnowledgeCurrentCaptureError('目标父目录已变化，请重新预览', 'CURRENT_PARENT_CHANGED');
      await guard();
      try { await windowsSafeIO(value.python, { operation: 'replace', parent, parentIdentity: [identity.dev, identity.ino], name: value.targetName, before: value.originalSha, content: value.output.toString('base64') }); }
      catch { throw new KnowledgeCurrentCaptureError('当前区更新结果未确认，请核对目标页和保留的原文副本，不会自动重试', 'CURRENT_WRITE_UNVERIFIED', true); }
      return;
    }
    const directory = await fs.open(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const identity = await directory.stat();
      if (!identity.isDirectory() || expectedParent && (identity.dev !== expectedParent.dev || identity.ino !== expectedParent.ino)) throw new KnowledgeCurrentCaptureError("目标父目录已变化，请重新预览", "CURRENT_PARENT_CHANGED");
      await guard();
      try {
        const result = await this.runInDirectory(value, directory.fd, identity);
        if (result.exit !== 0) throw new KnowledgeCurrentCaptureError("当前区更新被原记录流程拒绝，请核对目标页，不会自动重试", "CURRENT_WRITE_REJECTED", true);
      } catch (error) {
        if (error instanceof KnowledgeCurrentCaptureError && error.attempted) throw error;
        throw new KnowledgeCurrentCaptureError("当前区更新结果未确认，请核对目标页和保留的原文副本，不会自动重试", "CURRENT_WRITE_UNVERIFIED", true);
      }
    } finally { await directory.close(); }
  }
}
