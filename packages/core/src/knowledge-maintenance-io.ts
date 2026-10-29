import fs, { type FileHandle } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import MarkdownIt from "markdown-it";
import { KnowledgeLibrary, type KnowledgeAppendTarget, type KnowledgeConnection, type KnowledgeCreateTarget, KNOWLEDGE_LIMITS } from "./knowledge-library.js";
import { KnowledgeWorkflowRules } from "./knowledge-workflow-rules.js";
import { reserveKnowledgeTargets } from "./knowledge-target-lock.js";
import { windowsSafeIO, safeIOEnvironment, storageLstat, storageFstat, storageIdentityPair, sameStorageIdentity } from './windows-safe-io.js';

export const maintenanceHash = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
export const MAINTENANCE_TTL = 10 * 60_000;
export class KnowledgeMaintenanceError extends Error {
  constructor(message: string, readonly code: string, readonly status: 400 | 403 | 409 | 500 = 400,
    readonly result?: MaintenanceResult, readonly missingPaths?: string[]) { super(message); }
}
export function maintenanceFail(message: string, code = "INVALID_MAINTENANCE_REQUEST", status: 400 | 403 | 409 | 500 = 400): never { throw new KnowledgeMaintenanceError(message, code, status); }
export function maintenanceFields(value: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => !allowed.includes(key))) return maintenanceFail("请求包含未知字段或不是对象");
  return value as Record<string, unknown>;
}
export function maintenanceText(value: unknown, label: string, limit = 500): string {
  if (typeof value !== "string" || !value.trim() || value.length > limit || /[\x00-\x1f\x7f]/.test(value)) return maintenanceFail(`${label}需要非空单行文字，最多 ${limit} 字符`);
  return value;
}
export function maintenanceId(value: unknown): string { return maintenanceText(value, "对象引用", 100); }
export const sameMaintenanceIdentity = sameStorageIdentity;
export async function maintenanceConnection(library: KnowledgeLibrary, required: readonly string[]): Promise<KnowledgeConnection> {
  const status = await library.status(); const connection = status.connection;
  if (!connection?.enabled || !status.health.ok) throw new KnowledgeMaintenanceError("知识库连接未启用或当前不可用", "CONNECTION_UNAVAILABLE", 403);
  const missing = required.filter(value => !connection.allowedDirectories.some(dir => dir === "." || value === dir || value.startsWith(dir + "/")));
  if (missing.length) throw new KnowledgeMaintenanceError(`缺少本次流程授权：${missing.join("、")}。尚未读取目标正文。`, "MAINTENANCE_PERMISSION_MISSING", 403, undefined, missing);
  await library.assertConnection(connection); return connection;
}
export async function maintenanceVersion(): Promise<string> {
  const document = await new KnowledgeWorkflowRules().read("obsidian-capture");
  if (!document.readable || !document.sha256) return maintenanceFail("原知识记录流程来源不可用", "MAINTENANCE_SOURCE_UNAVAILABLE", 500);
  return document.sha256;
}
export async function maintenanceUnchanged(library: KnowledgeLibrary, connection: KnowledgeConnection, originals: readonly KnowledgeAppendTarget[]) {
  for (const original of originals) {
    const fresh = await library.snapshotAppendTarget(original.path, connection);
    if (!sameMaintenanceIdentity(original.identity, fresh.identity) || !sameMaintenanceIdentity(original.parentIdentity, fresh.parentIdentity) || !sameMaintenanceIdentity(original.rootIdentity, fresh.rootIdentity) || !original.bytes.equals(fresh.bytes)) return maintenanceFail("原页、父目录或库根已变化，请重新读取并预览", "MAINTENANCE_SOURCE_CHANGED", 409);
  }
}
/** 服务确认在首个 await 前使用；两条维护业务共享目标锁。 */
export function maintenanceLock(targets: readonly string[]): () => void {
  const release = reserveKnowledgeTargets([...targets]);
  if (!release) return maintenanceFail("相关知识页正在处理，请稍后重新预览", "MAINTENANCE_TARGET_BUSY", 409);
  return release;
}
export interface MaintenanceChange { path: string; before: string; after: string; diff: string; action: string; section?: string; sourcePath?: string }
export interface MaintenancePreview { previewId: string; previewHash: string; expiresAt: number; changes: MaintenanceChange[]; version: string }
export interface MaintenanceResult { status: "saved" | "partial" | "not_written"; changed: string[]; unverified: string[]; unchanged: string[]; backupPaths: string[]; journalPath?: string; error?: string }
export function maintenanceChange(path: string, before: string, after: string, action: string, extras: Partial<MaintenanceChange> = {}): MaintenanceChange {
  // 完整前后文另行显示；差异保留逐行内容，不把相似行当成唯一替换依据。
  return { path, before, after, action, diff: `--- ${path}\n+++ ${path}\n${before.split(/\r\n|\n|\r/).map(line => "-" + line).join("\n")}\n${after.split(/\r\n|\n|\r/).map(line => "+" + line).join("\n")}`, ...extras };
}
export function maintenancePreview(changes: MaintenanceChange[], version: string, now: number): MaintenancePreview {
  const value = { previewId: randomUUID(), expiresAt: now + MAINTENANCE_TTL, changes, version };
  return { ...value, previewHash: maintenanceHash(JSON.stringify(value)) };
}
export function maintenanceConfirmation(value: unknown) {
  const input = maintenanceFields(value, ["previewId", "expectedPreviewHash", "confirmed"]);
  if (input.confirmed !== true || typeof input.previewId !== "string" || typeof input.expectedPreviewHash !== "string") return maintenanceFail("需要明确确认当前完整预览", "CONFIRMATION_REQUIRED");
  return input as { previewId: string; expectedPreviewHash: string; confirmed: true };
}
export interface MaintenanceJournal { directory: string; path: string; result: MaintenanceResult }
export async function maintenanceBackup(appData: string, originals: readonly KnowledgeAppendTarget[]): Promise<MaintenanceJournal> {
  await fs.mkdir(appData, { recursive: true });
  if (await fs.realpath(appData) !== path.resolve(appData) || (await storageLstat(appData)).isSymbolicLink()) return maintenanceFail("维护证据目录不安全", "MAINTENANCE_BACKUP_INVALID", 500);
  const directory = await fs.mkdtemp(path.join(appData, "knowledge-maintenance-")); const backupPaths: string[] = [];
  for (const [index, original] of originals.entries()) {
    const file = path.join(directory, `${index}-before.md`); await fs.writeFile(file, original.bytes, { flag: "wx", mode: 0o600 });
    if (!(await fs.readFile(file)).equals(original.bytes)) return maintenanceFail("原文备份未核实，尚未写目标", "MAINTENANCE_BACKUP_FAILED", 500);
    backupPaths.push(file);
  }
  const journal = { directory, path: path.join(directory, "journal.json"), result: { status: "not_written" as const, changed: [], unverified: [], unchanged: originals.map(item => item.path), backupPaths } };
  await maintenanceJournal(journal); return journal;
}
export async function maintenanceJournal(value: MaintenanceJournal) {
  value.result.journalPath = value.path;
  await fs.writeFile(value.path, JSON.stringify(value.result, null, 2), { mode: 0o600 });
}
/** 维护专用：macOS 更新冻结文件 FD；Windows 以持锁校验和原子替换提交。 */
export async function maintenanceReplace(library: KnowledgeLibrary, connection: KnowledgeConnection, original: KnowledgeAppendTarget, bytes: Buffer, guard: () => Promise<void>, started: () => void) {
  if (bytes.length > KNOWLEDGE_LIMITS.fileBytes) return maintenanceFail("更新后页面超过 1 MiB", "MAINTENANCE_TOO_LARGE");
  await guard(); await maintenanceUnchanged(library, connection, [original]);
  if (process.platform === 'win32') {
    if (!library.storagePython) return maintenanceFail('安全更新运行资源不可用', 'MAINTENANCE_WRITE_UNAVAILABLE', 500);
    await guard(); started();
    await windowsSafeIO(library.storagePython, { operation: 'replace', root: connection.root, rootIdentity: storageIdentityPair(original.rootIdentity), parent: original.parent, parentIdentity: storageIdentityPair(original.parentIdentity), name: path.basename(original.target), identity: storageIdentityPair(original.identity), before: maintenanceHash(original.bytes), content: bytes.toString('base64') });
    const saved = await library.snapshotAppendTarget(original.path, connection);
    if (!saved.bytes.equals(bytes) || !sameMaintenanceIdentity(saved.parentIdentity, original.parentIdentity) || !sameMaintenanceIdentity(saved.rootIdentity, original.rootIdentity)) return maintenanceFail('页面更新后读回或路径核对失败', 'MAINTENANCE_READBACK_FAILED', 500);
    return;
  }
  const file = await fs.open(original.target, constants.O_RDWR | constants.O_NOFOLLOW);
  try {
    const before = await storageFstat(file);
    if (!before.isFile() || before.nlink !== 1 || !sameMaintenanceIdentity(before, original.identity) || !(await file.readFile()).equals(original.bytes)) return maintenanceFail("打开的原页已变化", "MAINTENANCE_SOURCE_CHANGED", 409);
    await guard(); await maintenanceUnchanged(library, connection, [original]);
    const ready = await storageFstat(file);
    if (ready.nlink !== 1 || before.size !== ready.size || before.mtimeMs !== ready.mtimeMs || before.ctimeMs !== ready.ctimeMs) return maintenanceFail("写入前原页已变化", "MAINTENANCE_SOURCE_CHANGED", 409);
    started();
    const writeAll = async (data: Buffer) => {
      let at = 0;
      while (at < data.length) { const write = await file.write(data, at, data.length - at, at); if (!write.bytesWritten) throw new Error("页面写入中断"); at += write.bytesWritten; }
      await file.truncate(data.length); await file.sync();
    };
    try { await writeAll(bytes); }
    catch {
      // 原地写入保留文件身份但不是原子提交：中途失败时用同一句柄写回原文，避免留下新旧混合的页面。
      const restored = await writeAll(original.bytes).then(() => true, () => false);
      return maintenanceFail(restored ? "页面写入失败，已恢复为原文" : "页面写入失败且原文未能恢复，请用维护备份恢复", "MAINTENANCE_WRITE_FAILED", 500);
    }
  } finally { await file.close(); }
  const saved = await library.snapshotAppendTarget(original.path, connection);
  if (!sameMaintenanceIdentity(saved.identity, original.identity) || !sameMaintenanceIdentity(saved.parentIdentity, original.parentIdentity) || !sameMaintenanceIdentity(saved.rootIdentity, original.rootIdentity) || !saved.bytes.equals(bytes)) return maintenanceFail("页面更新后读回或路径核对失败", "MAINTENANCE_READBACK_FAILED", 500);
}

// macOS SDK sys/stdio.h: RENAME_EXCL=0x00000004；renameatx_np 使用目录 FD。
// 原子无覆盖移动不会 unlink 最后校验后被编辑器替换的新对象。
const moveBridge = `import os,sys,stat,hashlib,json,ctypes
assert sys.platform=='darwin'
s,d=3,4
x=json.loads(sys.argv[1])
def check(fd,ident):
 v=os.fstat(fd); assert stat.S_ISDIR(v.st_mode) and [v.st_dev,v.st_ino]==ident
check(s,x['sourceParent']); check(d,x['targetParent'])
for p,k in [(x['root'],'rootIdentity'),(x['sourceDirectory'],'sourceParent'),(x['targetDirectory'],'targetParent')]:
 v=os.lstat(p); assert stat.S_ISDIR(v.st_mode) and not stat.S_ISLNK(v.st_mode) and [v.st_dev,v.st_ino]==x[k] and os.path.realpath(p)==p
f=os.open(x['source'],os.O_RDONLY|os.O_NOFOLLOW,dir_fd=s)
try:
 v=os.fstat(f); assert stat.S_ISREG(v.st_mode) and v.st_nlink==1 and [v.st_dev,v.st_ino]==x['sourceIdentity']
 b=b''
 while True:
  chunk=os.read(f,65536)
  if not chunk: break
  b+=chunk; assert len(b)<=1048576
 assert hashlib.sha256(b).hexdigest()==x['sha']
 v2=os.stat(x['source'],dir_fd=s,follow_symlinks=False); assert [v2.st_dev,v2.st_ino]==x['sourceIdentity'] and v2.st_nlink==1
 assert os.fstat(s).st_dev==os.fstat(d).st_dev
 v3=os.fstat(f); assert (v.st_size,v.st_mtime_ns,v.st_ctime_ns)==(v3.st_size,v3.st_mtime_ns,v3.st_ctime_ns)
 libc=ctypes.CDLL(None,use_errno=True); rename=libc.renameatx_np
 rename.argtypes=[ctypes.c_int,ctypes.c_char_p,ctypes.c_int,ctypes.c_char_p,ctypes.c_uint]; rename.restype=ctypes.c_int
 print('validated',flush=True)
 assert sys.stdin.readline().strip()=='commit'
 v3=os.stat(x['source'],dir_fd=s,follow_symlinks=False); assert stat.S_ISREG(v3.st_mode) and [v3.st_dev,v3.st_ino]==x['sourceIdentity'] and v3.st_nlink==1
 print('committing',flush=True)
 ret=rename(s,os.fsencode(x['source']),d,os.fsencode(x['target']),4)
 if ret!=0: raise OSError(ctypes.get_errno(),'exclusive rename failed')
 v4=os.stat(x['target'],dir_fd=d,follow_symlinks=False)
 if [v4.st_dev,v4.st_ino]!=x['sourceIdentity']:
  # 提交瞬间源被替换：把移过来的未知对象无覆盖搬回原处，不让未预览内容留在归档目录。
  back=rename(d,os.fsencode(x['target']),s,os.fsencode(x['source']),4)
  raise OSError(0,'moved object changed; restored' if back==0 else 'moved object changed; restore failed')
 print('moved',flush=True)
finally: os.close(f)
`;
export class KnowledgeMaintenanceMover {
  constructor(private pythonCandidates = ["/usr/bin/python3", "/opt/homebrew/bin/python3", "/usr/local/bin/python3"]) {}
  private execute(python: string, args: string[], handles: FileHandle[] = [], onOutput?: (text: string) => void, validated?: () => Promise<void>): Promise<string> {
    return new Promise((resolve, reject) => {
      let output = "", failed = false, committing = false, validationError: unknown; const child = spawn(python, ["-I", "-B", ...args], { stdio: ["pipe", "pipe", "pipe", ...handles.map(handle => handle.fd)], env: safeIOEnvironment() });
      const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
      child.stdout!.on("data", chunk => { output += String(chunk); onOutput?.(output); if (output.length > 4096) child.kill("SIGKILL"); if (validated && !committing && output.includes("validated\n")) { committing = true; void validated().then(() => child.stdin!.end("commit\n"), error => { validationError = error; child.kill("SIGKILL"); }); } });
      child.stdin!.on("error", () => { /* 子进程退出由 close 分支判定。 */ });
      child.stderr!.on("data", chunk => { if (String(chunk).length > 4096) child.kill("SIGKILL"); });
      child.on("error", () => { failed = true; }); child.on("close", code => { clearTimeout(timer); if (validationError) reject(validationError); else if (failed || code !== 0) reject(new KnowledgeMaintenanceError("同卷原子无覆盖归档未完成，请核对保留的备份与操作记录", "MAINTENANCE_MOVE_FAILED", 500)); else resolve(output); });
    });
  }
  async ready(): Promise<string> {
    for (const candidate of this.pythonCandidates) {
      try { if ((await this.execute(candidate, ["-c", process.platform === 'win32' ? "import os,sys,ctypes,msvcrt; assert os.name=='nt'; assert ctypes.WinDLL('kernel32').SetFileInformationByHandle; print('ready')" : "import os,sys,ctypes; assert sys.platform=='darwin' and os.open in os.supports_dir_fd and hasattr(os,'O_NOFOLLOW'); assert ctypes.CDLL(None).renameatx_np; print('ready')"])).trim() === "ready") return candidate; } catch { /* 查询候选，不执行目标写入。 */ }
    }
    return maintenanceFail("当前系统缺少安全同卷原子归档支持；文章归档不可用", "MAINTENANCE_MOVE_UNAVAILABLE", 500);
  }
  protected async beforeCommit(guard: () => Promise<void>): Promise<void> { await guard(); }
  async move(library: KnowledgeLibrary, connection: KnowledgeConnection, source: KnowledgeAppendTarget, target: KnowledgeCreateTarget, guard: () => Promise<void>, started: () => void) {
    const python = await this.ready(); await guard(); await maintenanceUnchanged(library, connection, [source]);
    const fresh = await library.validateCreateTarget(target.path, connection);
    if (!sameMaintenanceIdentity(fresh.parentIdentity, target.parentIdentity) || !sameMaintenanceIdentity(fresh.rootIdentity, target.rootIdentity)) return maintenanceFail("归档目录已变化", "MAINTENANCE_SOURCE_CHANGED", 409);
    if (process.platform === 'win32') {
      await windowsSafeIO(python, { operation: 'move', root: connection.root, rootIdentity: storageIdentityPair(source.rootIdentity), parent: source.parent, parentIdentity: storageIdentityPair(source.parentIdentity), name: path.basename(source.target), identity: storageIdentityPair(source.identity), before: maintenanceHash(source.bytes), destinationParent: target.parent, destinationParentIdentity: storageIdentityPair(target.parentIdentity), destinationName: path.basename(target.target) }, { started, validated: () => this.beforeCommit(async () => {
        await guard(); const finalTarget = await library.validateCreateTarget(target.path, connection);
        if (!sameMaintenanceIdentity(finalTarget.parentIdentity, target.parentIdentity) || !sameMaintenanceIdentity(finalTarget.rootIdentity, target.rootIdentity)) return maintenanceFail('最终提交前归档目录已变化', 'MAINTENANCE_SOURCE_CHANGED', 409);
      }) });
    } else {
    const sourceDirectory = await fs.open(source.parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    let destination: FileHandle | undefined;
    try {
      destination = await fs.open(target.parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      if (!sameMaintenanceIdentity(await storageFstat(sourceDirectory), source.parentIdentity) || !sameMaintenanceIdentity(await storageFstat(destination), target.parentIdentity)) return maintenanceFail("归档目录对象已变化", "MAINTENANCE_SOURCE_CHANGED", 409);
      await guard(); await maintenanceUnchanged(library, connection, [source]); await library.validateCreateTarget(target.path, connection);
      const info = { source: path.basename(source.target), target: path.basename(target.target), root: connection.root, sourceDirectory: source.parent, targetDirectory: target.parent, rootIdentity: storageIdentityPair(source.rootIdentity), sourceParent: storageIdentityPair(source.parentIdentity), targetParent: storageIdentityPair(target.parentIdentity), sourceIdentity: storageIdentityPair(source.identity), sha: maintenanceHash(source.bytes) };
      if ((await storageFstat(sourceDirectory)).dev !== (await storageFstat(destination)).dev) return maintenanceFail("跨卷文章归档不可用，源文章保持原处", "MAINTENANCE_MOVE_CROSS_VOLUME", 409);
      await this.execute(python, ["-c", moveBridge, JSON.stringify(info)], [sourceDirectory, destination], text => { if (text.includes("committing")) started(); }, () => this.beforeCommit(async () => {
        await guard(); const finalTarget = await library.validateCreateTarget(target.path, connection);
        if (!sameMaintenanceIdentity(finalTarget.parentIdentity, target.parentIdentity) || !sameMaintenanceIdentity(finalTarget.rootIdentity, target.rootIdentity)) return maintenanceFail("最终提交前归档目录已变化", "MAINTENANCE_SOURCE_CHANGED", 409);
      }));
    } finally { await sourceDirectory.close(); await destination?.close(); }
    }
    await library.assertConnection(connection);
    try { await storageLstat(source.target); return maintenanceFail("归档目标可能已写入，但源文章仍存在", "MAINTENANCE_MOVE_UNVERIFIED", 500); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    const saved = await library.snapshotAppendTarget(target.path, connection);
    const sourceParent = await storageLstat(source.parent);
    if (!saved.bytes.equals(source.bytes) || !sameMaintenanceIdentity(saved.identity, source.identity) || !sameMaintenanceIdentity(sourceParent, source.parentIdentity) || !sameMaintenanceIdentity(saved.parentIdentity, target.parentIdentity) || !sameMaintenanceIdentity(saved.rootIdentity, source.rootIdentity)) return maintenanceFail("归档目标对象、全文或目录核对失败；所有现存对象保持，不会删除或回滚", "MAINTENANCE_MOVE_UNVERIFIED", 500);
  }
}

export interface MaintenanceLine { text: string; start: number; end: number }
export interface MaintenanceSection { id: string; title: string; line: number; start: number; end: number }
export function maintenanceStructure(content: string) {
  const lines: MaintenanceLine[] = []; let offset = 0;
  for (const match of content.matchAll(/[^\r\n]*(?:\r\n|\n|\r|$)/g)) { if (!match[0]) continue; lines.push({ text: match[0].replace(/[\r\n]+$/, ""), start: offset, end: offset + match[0].length }); offset += match[0].length; }
  const parser = new MarkdownIt({ html: false }) as unknown as { parse(text: string, env: object): { type: string; level: number; map?: [number, number] }[] }; const tokens = parser.parse(content, {});
  const frontmatter = lines[0]?.text === "---" ? lines.findIndex((line, index) => index > 0 && /^(?:---|\.\.\.)$/.test(line.text)) : -1;
  if (lines[0]?.text === "---" && frontmatter < 0) return maintenanceFail("页面 frontmatter 结构不完整", "MAINTENANCE_STRUCTURE_INVALID");
  const headings = tokens.filter(token => token.type === "heading_open" && token.level === 0 && token.map && token.map[0] > frontmatter && /^#{1,6}\s+\S/.test(lines[token.map[0]]!.text));
  const sections: MaintenanceSection[] = headings.map((heading, index) => {
    const line = heading.map![0], text = lines[line]!.text, level = text.match(/^#+/)![0].length;
    const next = headings.slice(index + 1).find(candidate => lines[candidate.map![0]]!.text.match(/^#+/)![0].length <= level);
    const start = lines[line]!.end, end = next ? lines[next.map![0]]!.start : content.length;
    return { id: maintenanceHash(`${maintenanceHash(content)}:section:${line}:${text}`), title: text, line, start, end };
  }).filter(section => lines.filter(line => line.text.trim() === section.title.trim()).length === 1);
  return { lines, tokens, sections, frontmatter };
}
