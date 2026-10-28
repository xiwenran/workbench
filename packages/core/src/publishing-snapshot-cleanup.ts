import { createHash } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { chmod, lstat, mkdtemp, open, readdir, realpath, rename, stat } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { PublishingRecord } from './browser-publishing.js';

export interface PublishingSnapshotCleanupPlan {
  digest: string; taskId: string; taskDigest: string; directory: string;
  files: { path: string; bytes: number; sha256: string }[]; totalBytes: number; destination: 'trash';
}
export interface PublishingSnapshotCleanupReceipt {
  status: 'trashed' | 'unknown'; at: string; planDigest: string; bytes: number;
  originalDirectory: string; quarantineDirectory?: string;
  code?: 'cleanup-started' | 'plan-changed' | 'quarantine-failed' | 'quarantine-mismatch' | 'trash-failed' | 'trash-not-confirmed';
}
export interface PublishingSnapshotCleanupOptions {
  /** Host-only injection. Never accept these values from an HTTP request. */
  temporaryRoot?: string; platform?: NodeJS.Platform; trash?: (directory: string) => Promise<void>;
  onQuarantine?: (directory: string) => Promise<void>;
}
const sha = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
const fingerprint = (s: Stats) => ({ dev: s.dev, ino: s.ino, mtime: s.mtimeMs, bytes: s.size });
function reject(): never { throw new Error('上传副本未通过归属、完整性或原素材保护检查，未清理'); }
function same(a: unknown, b: unknown) { return JSON.stringify(a) === JSON.stringify(b); }
async function fileIdentity(file: string, maximum: number) {
  const before = await lstat(file);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size < 1 || before.size > maximum) reject();
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await handle.stat();
    if (!same(fingerprint(before), fingerprint(opened)) || opened.nlink !== 1) reject();
    const hash = createHash('sha256'); let bytes = 0;
    for await (const chunk of handle.createReadStream({ autoClose: false })) { bytes += chunk.length; if (bytes > maximum) reject(); hash.update(chunk); }
    const after = await handle.stat();
    if (bytes !== opened.size || !same(fingerprint(after), fingerprint(opened)) || opened.ctimeMs !== after.ctimeMs || after.nlink !== 1) reject();
    return { ...fingerprint(opened), sha256: hash.digest('hex') };
  } finally { await handle.close(); }
}
async function collect(record: PublishingRecord, directory: string, originalDirectory: string) {
  const snapshot = record.preview?.uploadSnapshot;
  if (!snapshot || !Array.isArray(snapshot.files) || snapshot.files.length !== record.imageHashes.length || snapshot.files.length !== record.task.images.length || !snapshot.files.length || snapshot.files.length > 18) reject();
  const dir = await lstat(directory);
  if (!dir.isDirectory() || dir.isSymbolicLink() || await realpath(directory) !== directory) reject();
  const names = snapshot.files.map(file => {
    if (typeof file !== 'string' || !path.isAbsolute(file) || path.dirname(path.resolve(file)) !== path.resolve(snapshot.directory) || !/^\d+\.(?:png|jpe?g|webp)$/i.test(path.basename(file))) reject();
    return path.basename(file);
  });
  const expected = [...names, 'manifest.json'].sort();
  if (new Set(names).size !== names.length || !same((await readdir(directory)).sort(), expected)) reject();
  const manifestPath = path.join(directory, 'manifest.json');
  const manifestIdentity = await fileIdentity(manifestPath, 16_384);
  const manifestHandle = await open(manifestPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  let raw: string;
  try {
    const buffer = Buffer.alloc(16_385), read = await manifestHandle.read(buffer, 0, buffer.length, 0);
    if (read.bytesRead > 16_384) reject(); raw = buffer.subarray(0, read.bytesRead).toString('utf8');
  } finally { await manifestHandle.close(); }
  if (sha(raw) !== manifestIdentity.sha256) reject();
  const manifest = JSON.parse(raw);
  if (!manifest || Object.keys(manifest).sort().join(',') !== 'files,purpose,taskId' || manifest.taskId !== record.task.taskId || manifest.purpose !== 'validated-upload-source' || !same(manifest.files, names)) reject();
  const files = [];
  for (const [index, name] of names.entries()) {
    const identity = await fileIdentity(path.join(directory, name), 50 * 1024 * 1024);
    if (identity.sha256 !== record.imageHashes[index]) reject();
    files.push({ path: path.join(originalDirectory, name), ...identity });
  }
  // Original media is only inspected for ownership, never read, moved or changed.
  const originals = [];
  for (const source of record.task.images) {
    const actual = await realpath(source), original = await stat(actual);
    if (!original.isFile() || actual === originalDirectory || actual.startsWith(originalDirectory + path.sep) || files.some(file => actual === file.path || original.dev === file.dev && original.ino === file.ino) || original.dev === manifestIdentity.dev && original.ino === manifestIdentity.ino) reject();
    originals.push({ path: actual, ...fingerprint(original) });
  }
  const finalDir = await lstat(directory);
  if (!same(fingerprint(dir), fingerprint(finalDir)) || !same((await readdir(directory)).sort(), expected)) reject();
  return { directory: fingerprint(dir), files, manifest: manifestIdentity, originals };
}
async function inspect(record: PublishingRecord, options: PublishingSnapshotCleanupOptions) {
  if (record.status !== 'published' || record.snapshotCleanup || !record.attemptId || !/^[a-f0-9]{64}$/.test(record.digest)) throw new Error('仅可清理已确认发布且从未执行过清理的上传副本');
  const snapshot = record.preview?.uploadSnapshot;
  if (!snapshot || typeof snapshot.directory !== 'string' || !path.isAbsolute(snapshot.directory)) reject();
  const temporaryRoot = await realpath(options.temporaryRoot ?? tmpdir());
  const rawInfo = await lstat(snapshot.directory);
  if (!rawInfo.isDirectory() || rawInfo.isSymbolicLink() || !/^publishing-upload-[A-Za-z0-9_-]+$/.test(path.basename(snapshot.directory))) reject();
  const directory = await realpath(snapshot.directory);
  if (path.dirname(directory) !== temporaryRoot || directory !== path.join(temporaryRoot, path.basename(snapshot.directory))) reject();
  const detail = await collect(record, directory, directory);
  const digest = sha(JSON.stringify({ taskId: record.task.taskId, taskDigest: record.digest, attemptId: record.attemptId, status: record.status, directory, detail }));
  const files = [...detail.files.map(({ path, bytes, sha256 }) => ({ path, bytes, sha256 })), { path: path.join(directory, 'manifest.json'), bytes: detail.manifest.bytes, sha256: detail.manifest.sha256 }];
  return { temporaryRoot, detail, plan: { digest, taskId: record.task.taskId, taskDigest: record.digest, directory, files, totalBytes: files.reduce((sum, file) => sum + file.bytes, 0), destination: 'trash' as const } };
}
export async function previewPublishingSnapshotCleanup(record: PublishingRecord, options: PublishingSnapshotCleanupOptions = {}): Promise<PublishingSnapshotCleanupPlan> { return (await inspect(record, options)).plan; }
export function assertPublishingCleanupPlatform(options: PublishingSnapshotCleanupOptions = {}) {
  if (!options.trash && !['darwin', 'win32'].includes(options.platform ?? process.platform)) throw new Error('当前系统未提供受控回收站清理，上传副本保持原样');
}
async function systemTrash(directory: string, platform: NodeJS.Platform) {
  const run = promisify(execFile);
  if (platform === 'darwin') { await run('/usr/bin/trash', [directory]); return; }
  if (platform !== 'win32') throw new Error('unsupported cleanup platform');
  const script = "$ErrorActionPreference='Stop'; Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($env:TUYAN_PUBLISHING_CLEANUP_TARGET, [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs, [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin)";
  await run('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { env: { ...process.env, TUYAN_PUBLISHING_CLEANUP_TARGET: directory } });
}
/** Caller must hold the account lock and persist a non-retryable intent before entering. */
export async function executePublishingSnapshotCleanup(record: PublishingRecord, planDigest: string, options: PublishingSnapshotCleanupOptions = {}): Promise<PublishingSnapshotCleanupReceipt> {
  assertPublishingCleanupPlatform(options);
  let result: PublishingSnapshotCleanupReceipt = { status: 'unknown', at: new Date().toISOString(), planDigest, bytes: 0, originalDirectory: record.preview?.uploadSnapshot?.directory ?? '', code: 'plan-changed' };
  try {
    const inspected = await inspect(record, options), plan = inspected.plan;
    result = { ...result, bytes: plan.totalBytes, originalDirectory: plan.directory };
    if (plan.digest !== planDigest) return result;
    const quarantine = await mkdtemp(path.join(inspected.temporaryRoot, 'publishing-cleanup-'));
    result.quarantineDirectory = quarantine; result.code = 'quarantine-failed';
    await options.onQuarantine?.(quarantine);
    await chmod(quarantine, 0o700);
    const moved = path.join(quarantine, path.basename(plan.directory));
    const directoryHandle = await open(plan.directory, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      if (!same(fingerprint(await directoryHandle.stat()), inspected.detail.directory)) return result;
      // macOS requires owner-write permission on the directory being renamed.
      // Use the verified inode handle, then restore the sealed mode before rechecking contents.
      await directoryHandle.chmod(0o700);
      await rename(plan.directory, moved);
    } finally { try { await directoryHandle.chmod(0o500); } finally { await directoryHandle.close(); } }
    await chmod(quarantine, 0o500);
    result.code = 'quarantine-mismatch';
    if (!same(await collect(record, moved, plan.directory), inspected.detail)) return result;
    result.code = 'trash-failed';
    await (options.trash ?? (directory => systemTrash(directory, options.platform ?? process.platform)))(quarantine);
    result.code = 'trash-not-confirmed';
    try { await lstat(quarantine); return result; } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return result; }
    result.status = 'trashed'; delete result.code; result.at = new Date().toISOString(); return result;
  } catch { return result; }
}
