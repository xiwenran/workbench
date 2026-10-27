import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import JSZip from 'jszip';
import { Readable } from 'node:stream';
import { componentFailure, inMount, parseRuntimeComponentManifest, safeRelative, sha256 } from './runtime-component-catalog.js';
import type { RuntimeComponentCatalog, RuntimeComponentEntry, RuntimeComponentFileEntry, RuntimeComponentPayloadManifest } from './runtime-component-types.js';

export async function assertSafeParents(root: string, relative: string): Promise<void> {
  const resolvedRoot = path.resolve(root); let current = path.parse(resolvedRoot).root;
  for (const part of path.relative(current, resolvedRoot).split(path.sep).filter(Boolean).concat(relative.split('/').slice(0, -1))) {
    current = path.join(current, part);
    try { const st = await fs.lstat(current); if (!st.isDirectory() || st.isSymbolicLink()) componentFailure('UNSAFE_CACHE_PATH'); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; try { await fs.mkdir(current); } catch (mkdirError) { if ((mkdirError as NodeJS.ErrnoException).code !== 'EEXIST') throw mkdirError; const st = await fs.lstat(current); if (!st.isDirectory() || st.isSymbolicLink()) componentFailure('UNSAFE_CACHE_PATH'); } }
  }
}
export async function fileDigest(file: string): Promise<string> { const hash = createHash('sha256'); for await (const chunk of createReadStream(file)) hash.update(chunk); return hash.digest('hex'); }
export async function verifyRuntimeComponentTree(root: string, files: Record<string, RuntimeComponentFileEntry>, mounts?: string[], onProgress?: (done: number, total: number) => void): Promise<void> {
  let checked = 0;
  const total = Object.keys(files).length;
  const directories = new Set<string>();
  for (const name of Object.keys(files)) { const parts = name.split('/'); for (let i = 1; i < parts.length; i++) directories.add(parts.slice(0, i).join('/')); }
  for (const [name, entry] of Object.entries(files)) {
    await assertSafeParents(root, name); const file = path.join(root, name); const stat = await fs.lstat(file);
    if (entry.kind === 'file') {
      if (!stat.isFile() || stat.size !== entry.bytes || (process.platform !== 'win32' && (stat.mode & 0o777) !== entry.mode) || await fileDigest(file) !== entry.sha256) componentFailure('CACHE_MISMATCH');
    } else {
      if (!stat.isSymbolicLink() || await fs.readlink(file) !== entry.target) componentFailure('CACHE_MISMATCH');
      const actual = await fs.realpath(file); const rel = path.relative(root, actual).split(path.sep).join('/'); safeRelative(rel); if (mounts && !inMount(rel, mounts)) componentFailure('UNSAFE_LINK');
    }
    onProgress?.(++checked, total);
  }
  async function walk(relative: string): Promise<void> {
    const st = await fs.lstat(path.join(root, relative));
    if (st.isDirectory() && !st.isSymbolicLink()) { if (!directories.has(relative)) componentFailure('CACHE_EXTRA'); for (const child of await fs.readdir(path.join(root, relative))) await walk(`${relative}/${child}`); }
    else if (!Object.hasOwn(files, relative)) componentFailure('CACHE_EXTRA');
  }
  if (mounts) for (const mount of mounts) await walk(mount);
}

// Inspect the central directory before JSZip can normalize paths or collapse duplicate names.
function inspectZip(bytes: Buffer): Map<string, { bytes: number; mode: number; directory: boolean }> {
  let end = -1; for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) if (bytes.readUInt32LE(i) === 0x06054b50 && i + 22 + bytes.readUInt16LE(i + 20) === bytes.length) { end = i; break; }
  if (end < 0 || bytes.readUInt16LE(end + 4) || bytes.readUInt16LE(end + 6) || bytes.readUInt16LE(end + 8) !== bytes.readUInt16LE(end + 10)) componentFailure('INVALID_ZIP');
  const count = bytes.readUInt16LE(end + 10); let offset = bytes.readUInt32LE(end + 16); const directoryEnd = offset + bytes.readUInt32LE(end + 12);
  if (count === 65535 || directoryEnd !== end) componentFailure('INVALID_ZIP');
  const entries = new Map<string, { bytes: number; mode: number; directory: boolean }>(); const folded = new Set<string>();
  for (let i = 0; i < count; i++) {
    if (offset + 46 > end || bytes.readUInt32LE(offset) !== 0x02014b50) componentFailure('INVALID_ZIP');
    const flags = bytes.readUInt16LE(offset + 8); const nameLength = bytes.readUInt16LE(offset + 28); const extraLength = bytes.readUInt16LE(offset + 30); const commentLength = bytes.readUInt16LE(offset + 32);
    const next = offset + 46 + nameLength + extraLength + commentLength; if (next > end || flags & 1) componentFailure('INVALID_ZIP');
    const raw = bytes.subarray(offset + 46, offset + 46 + nameLength); const name = raw.toString('utf8'); if (!Buffer.from(name).equals(raw)) componentFailure('UNSAFE_PATH');
    const directory = name.endsWith('/'); safeRelative(directory ? name.slice(0, -1) : name);
    const key = (directory ? name.slice(0, -1) : name).normalize('NFD').toLowerCase();
    if (folded.has(key)) componentFailure('DUPLICATE_MEMBER'); folded.add(key);
    const mode = bytes.readUInt32LE(offset + 38) >>> 16; entries.set(name, { bytes: bytes.readUInt32LE(offset + 24), mode, directory }); offset = next;
  }
  if (offset !== directoryEnd) componentFailure('INVALID_ZIP'); return entries;
}
export async function extractRuntimeComponentArchive(archivePath: string, stageRoot: string, catalog: RuntimeComponentCatalog, component: RuntimeComponentEntry, onProgress?: (phase: 'extract' | 'verify', done: number, total: number) => void): Promise<RuntimeComponentPayloadManifest> {
  const archive = await fs.readFile(archivePath); if (archive.length !== component.archive.bytes || sha256(archive) !== component.archive.sha256) componentFailure('ARCHIVE_HASH');
  const members = inspectZip(archive); const meta = members.get('component-manifest.json'); if (!meta || meta.directory || meta.bytes > 32 * 1024 * 1024) componentFailure('INVALID_MANIFEST');
  const zip = await JSZip.loadAsync(archive);
  for (const [name, member] of Object.entries(zip.files)) if (!members.has(name) || (member.unsafeOriginalName !== undefined && member.unsafeOriginalName !== name)) componentFailure('UNSAFE_PATH');
  const chunks: Buffer[] = []; let manifestLength = 0;
  for await (const part of new Readable().wrap(zip.file('component-manifest.json')!.nodeStream())) { const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part); manifestLength += chunk.length; if (manifestLength > meta.bytes) componentFailure('MANIFEST_SIZE'); chunks.push(chunk); }
  const manifestBytes = Buffer.concat(chunks);
  if (manifestBytes.length !== meta.bytes || sha256(manifestBytes) !== component.manifestSha256) componentFailure('MANIFEST_HASH');
  const manifest = parseRuntimeComponentManifest(manifestBytes, catalog, component);
  for (const [name, member] of members) {
    if (name === 'component-manifest.json') continue;
    if (member.directory) { if (!Object.keys(manifest.files).some(n => n.startsWith(name))) componentFailure('EXTRA_MEMBER'); continue; }
    if (!Object.hasOwn(manifest.files, name)) componentFailure('EXTRA_MEMBER'); const entry = manifest.files[name]!;
    const kind = member.mode & 0o170000; if (entry.kind === 'file' ? (kind !== 0 && kind !== 0o100000) || member.bytes !== entry.bytes || (member.mode & 0o777) !== entry.mode : kind !== 0o120000 || member.bytes !== Buffer.byteLength(entry.target)) componentFailure('MEMBER_MODE');
  }
  const needed = Object.values(manifest.files).reduce((n, e) => n + (e.kind === 'file' ? e.bytes : 0), 0); const space = await fs.statfs(stageRoot); if (!Number.isSafeInteger(needed) || needed + 1024 * 1024 > space.bavail * space.bsize) componentFailure('NO_SPACE');
  let extracted = 0;
  const total = Object.keys(manifest.files).length;
  for (const [name, entry] of Object.entries(manifest.files)) {
    const member = zip.file(name); if (!member) componentFailure('MISSING_MEMBER'); await assertSafeParents(stageRoot, name); const destination = path.join(stageRoot, name);
    if (entry.kind === 'symlink') {
      const chunks: Buffer[] = []; let written = 0; const limit = Buffer.byteLength(entry.target);
      for await (const part of new Readable().wrap(member.nodeStream())) { const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part); written += chunk.length; if (written > limit) componentFailure('EXPANDED_SIZE'); chunks.push(chunk); }
      if (!Buffer.concat(chunks).equals(Buffer.from(entry.target))) componentFailure('UNSAFE_LINK'); continue;
    }
    const output = await fs.open(destination, 'wx', entry.mode); let written = 0; const hash = createHash('sha256');
    try { for await (const part of new Readable().wrap(member.nodeStream())) { const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part); written += chunk.length; if (written > entry.bytes) componentFailure('EXPANDED_SIZE'); hash.update(chunk); await output.writeFile(chunk); } await output.chmod(entry.mode); } finally { await output.close(); }
    if (written !== entry.bytes || hash.digest('hex') !== entry.sha256) componentFailure('PAYLOAD_HASH');
    onProgress?.('extract', ++extracted, total);
  }
  for (const [name, entry] of Object.entries(manifest.files)) if (entry.kind === 'symlink') await fs.symlink(entry.target, path.join(stageRoot, name));
  await verifyRuntimeComponentTree(stageRoot, manifest.files, component.mounts, (done, count) => onProgress?.('verify', done, count));
  await fs.writeFile(path.join(stageRoot, 'component-manifest.json'), manifestBytes, { flag: 'wx', mode: 0o600 }); return manifest;
}
