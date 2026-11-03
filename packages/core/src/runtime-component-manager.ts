import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { RuntimeComponentError, componentFailure, parseRuntimeComponentCatalog, parseRuntimeComponentManifest } from './runtime-component-catalog.js';
import { assertSafeParents, extractRuntimeComponentArchive, verifyRuntimeComponentTree } from './runtime-component-archive.js';
import { RUNTIME_COMPONENT_IDS, type RuntimeComponentCatalog, type RuntimeComponentEntry, type RuntimeComponentId, type RuntimeComponentManagerOptions, type RuntimeComponentSnapshot, type RuntimeComponentsSnapshot, type VerifiedRuntimeComponent } from './runtime-component-types.js';
export type * from './runtime-component-types.js';

export class RuntimeComponentManager {
  readonly resourceRoot: string;
  readonly catalog: RuntimeComponentCatalog;
  private readonly metadataRoot: string;
  private readonly tasks = new Map<RuntimeComponentId, Promise<VerifiedRuntimeComponent>>();
  private readonly snapshots = new Map<RuntimeComponentId, RuntimeComponentSnapshot>();
  private baseTask?: Promise<void>;
  private observedTask?: Promise<void>;
  private readonly progressAt = new Map<RuntimeComponentId, number>();
  constructor(private readonly options: RuntimeComponentManagerOptions) {
    this.catalog = parseRuntimeComponentCatalog(options.catalogBytes, options.expectedCatalogSha256);
    const root = path.join(options.appDataDir, 'runtime-components', options.expectedCatalogSha256, this.catalog.target);
    this.resourceRoot = path.join(root, 'resources'); this.metadataRoot = path.join(root, 'metadata');
    for (const id of RUNTIME_COMPONENT_IDS) { const e = this.catalog.components.find(e => e.id === id); this.snapshots.set(id, { id, label: e?.label ?? (id === 'social-research' ? '内容雷达采集' : id), supported: !!e, state: e ? 'not_prepared' : 'unsupported', message: e ? '首次使用时准备组件' : '当前平台不支持', version: e?.version }); }
  }
  private emit(id: RuntimeComponentId, change: Partial<RuntimeComponentSnapshot>): void { this.snapshots.set(id, { ...this.snapshots.get(id)!, ...change }); const now = Date.now(); if (!change.state && now - (this.progressAt.get(id) ?? 0) < 200) return; this.progressAt.set(id, now); try { this.options.onChange?.(this.overview()); } catch { /* UI listeners do not own installation. */ } }
  private overview(): RuntimeComponentsSnapshot { return { mode: 'light', components: structuredClone([...this.snapshots.values()]) }; }
  private entry(id: RuntimeComponentId): RuntimeComponentEntry { const e = this.catalog.components.find(e => e.id === id); if (!e) componentFailure('UNSUPPORTED', '当前平台不支持此组件'); return e; }
  private async directories(): Promise<void> { await assertSafeParents(this.resourceRoot, 'sentinel'); await assertSafeParents(this.metadataRoot, 'sentinel'); }
  private async cleanOwnedDirectory(directory: string, token: string, identity: { ino: number; dev: number }): Promise<void> {
    if (path.dirname(directory) !== this.metadataRoot || !path.basename(directory).includes(token)) componentFailure('CLEANUP_OWNERSHIP');
    await assertSafeParents(this.metadataRoot, 'sentinel'); const stat = await fs.lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.ino !== identity.ino || stat.dev !== identity.dev || await fs.readFile(path.join(directory, '.owner'), 'utf8') !== token) componentFailure('CLEANUP_OWNERSHIP');
    await fs.rm(directory, { recursive: true });
  }
  private async locked<T>(name: string, operation: () => Promise<T>): Promise<T> {
    await this.directories(); const lock = path.join(this.metadataRoot, `${name}.lock`); const token = randomUUID(); let acquired = false;
    const pending = path.join(this.metadataRoot, `${name}.pending-${token}`);
    await fs.mkdir(pending); const identity = await fs.lstat(pending);
    await fs.writeFile(path.join(pending, '.owner'), token, { flag: 'wx', mode: 0o600 });
    await fs.writeFile(path.join(pending, '.process'), String(process.pid), { flag: 'wx', mode: 0o600 });
    try {
      for (let attempt = 0; attempt < 101; attempt++) {
        try { await fs.rename(pending, lock); acquired = true; break; }
        catch (e) {
          if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e;
          let st; try { st = await fs.lstat(lock); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
          if (!st.isDirectory() || st.isSymbolicLink()) componentFailure('UNSAFE_CACHE_PATH');
          if (await this.retireStoppedLock(lock, name, st)) continue;
          if (attempt < 100) await delay(100);
        }
      }
    } finally { if (!acquired) await this.cleanOwnedDirectory(pending, token, identity); }
    if (!acquired) throw new RuntimeComponentError('CACHE_BUSY', '组件正在由其他窗口准备，请稍后重试', true);
    try { return await operation(); } finally {
      const released = path.join(this.metadataRoot, `${name}.lock-${token}`); const current = await fs.lstat(lock);
      if (!current.isDirectory() || current.isSymbolicLink() || current.ino !== identity.ino || current.dev !== identity.dev || await fs.readFile(path.join(lock, '.owner'), 'utf8') !== token) componentFailure('LOCK_OWNERSHIP');
      await fs.rename(lock, released); await this.cleanOwnedDirectory(released, token, identity);
    }
  }
  private async retireStoppedLock(lock: string, name: string, identity: { ino: number; dev: number }): Promise<boolean> {
    let owner: string; let pid: number;
    try {
      owner = await fs.readFile(path.join(lock, '.owner'), 'utf8');
      pid = Number(await fs.readFile(path.join(lock, '.process'), 'utf8'));
    } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
    if (!/^[a-f0-9-]{36}$/.test(owner) || !Number.isSafeInteger(pid) || pid <= 0) componentFailure('LOCK_OWNERSHIP');
    try { process.kill(pid, 0); return false; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return false; }
    let current;
    try { current = await fs.lstat(lock); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true; throw error; }
    if (current.ino !== identity.ino || current.dev !== identity.dev) return false;
    try { if (await fs.readFile(path.join(lock, '.owner'), 'utf8') !== owner) return false; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true; throw error; }
    // 保留非空的固定隔离目录，使并发恢复者不能把新锁移到同一目标；不删除中断现场。
    try { await fs.rename(lock, path.join(this.metadataRoot, `${name}.abandoned-${owner}`)); return true; }
    catch (error) { if (['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) return false; throw error; }
  }
  initializeBase(): Promise<void> {
    if (!this.baseTask) this.baseTask = this.locked('base', async () => {
      for (const [name, entry] of Object.entries(this.catalog.baseFiles)) {
        await assertSafeParents(this.options.bundledResourceRoot, name); await assertSafeParents(this.resourceRoot, name);
        try { await fs.lstat(path.join(this.resourceRoot, name)); continue; } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
        if (entry.kind === 'symlink') await fs.symlink(entry.target, path.join(this.resourceRoot, name));
        else { await verifyRuntimeComponentTree(this.options.bundledResourceRoot, { [name]: entry }); const dest = path.join(this.resourceRoot, name); await fs.copyFile(path.join(this.options.bundledResourceRoot, name), dest, 1); await fs.chmod(dest, entry.mode); }
      }
      await verifyRuntimeComponentTree(this.resourceRoot, this.catalog.baseFiles);
    }).catch(e => { this.baseTask = undefined; throw e; }); return this.baseTask;
  }
  binding(id: RuntimeComponentId, key: string): string { const value = this.entry(id).bindings?.[key]; if (!value) componentFailure('UNKNOWN_BINDING', '组件路径未登记'); return path.join(this.resourceRoot, value); }
  private manifestPath(id: RuntimeComponentId): string { return path.join(this.metadataRoot, `${id}.manifest.json`); }
  private async cached(entry: RuntimeComponentEntry): Promise<boolean> {
    let bytes: Buffer; try { const p = this.manifestPath(entry.id); const st = await fs.lstat(p); if (!st.isFile() || st.size > 32 * 1024 * 1024) componentFailure('CACHE_MISMATCH'); bytes = await fs.readFile(p); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false; throw e; }
    const manifest = parseRuntimeComponentManifest(bytes, this.catalog, entry);
    await verifyRuntimeComponentTree(this.resourceRoot, manifest.files, entry.mounts); return true;
  }
  async status(): Promise<RuntimeComponentsSnapshot> {
    if (!this.observedTask) this.observedTask = (async () => {
      await this.directories();
      for (const e of this.catalog.components) if (!this.tasks.has(e.id)) {
        try { if (await this.cached(e)) this.emit(e.id, { state: 'ready', message: '组件文件已准备', error: undefined }); }
        catch { this.emit(e.id, { state: 'failed', message: '组件缓存校验失败', error: { code: 'CACHE_MISMATCH', message: '组件缓存校验失败', retryable: false } }); }
      }
    })();
    await this.observedTask;
    return this.overview();
  }
  async prepare(id: RuntimeComponentId): Promise<RuntimeComponentSnapshot> { this.entry(id); void this.ensure(id).catch(() => undefined); return structuredClone(this.snapshots.get(id)!); }
  ensure(id: RuntimeComponentId): Promise<VerifiedRuntimeComponent> {
    if (this.catalog.target !== `${process.platform}-${process.arch}`) return Promise.reject(new RuntimeComponentError('PLATFORM_MISMATCH', '组件与当前系统不匹配'));
    const existing = this.tasks.get(id); if (existing) return existing;
    const entry = this.entry(id); this.emit(id, { state: 'verifying', message: '正在检查组件', operationId: randomUUID(), error: undefined });
    const task = this.install(entry).catch(error => { const safe = error instanceof RuntimeComponentError ? error : new RuntimeComponentError((error as NodeJS.ErrnoException).code === 'ENOSPC' ? 'NO_SPACE' : 'PREPARE_FAILED', '组件准备失败，请检查网络和可用空间', true); this.emit(id, { state: 'failed', message: safe.message, error: { code: safe.code, message: safe.message, retryable: safe.retryable } }); throw safe; }).finally(() => this.tasks.delete(id));
    this.tasks.set(id, task); return task;
  }
  private async install(entry: RuntimeComponentEntry): Promise<VerifiedRuntimeComponent> {
    await this.initializeBase(); await verifyRuntimeComponentTree(this.resourceRoot, this.catalog.baseFiles); for (const id of entry.requires) await this.ensure(id);
    await this.locked(entry.id, async () => {
      if (await this.cached(entry)) return;
      const token = randomUUID(); const stage = path.join(this.metadataRoot, `${entry.id}.stage-${token}`); await fs.mkdir(stage); const identity = await fs.lstat(stage); await fs.writeFile(path.join(stage, '.owner'), token, { flag: 'wx', mode: 0o600 });
      try { const unpack = path.join(stage, 'unpack'); await fs.mkdir(unpack);
      const previous = await this.previousInstall(entry);
      if (previous) {
        // 旧版本已下载过同一份组件（清单校验值一致且文件逐个核对通过）：用硬链接沿用，不重新下载，也不改动旧版本的文件。
        this.emit(entry.id, { state: 'configuring', message: '正在沿用已下载的组件' });
        for (const mount of entry.mounts) {
          await assertSafeParents(this.resourceRoot, mount);
          let exists = false; try { await fs.lstat(path.join(this.resourceRoot, mount)); exists = true; } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
          if (!exists) { await fs.mkdir(path.dirname(path.join(unpack, mount)), { recursive: true }); await linkTree(path.join(previous.resources, mount), path.join(unpack, mount)); await fs.rename(path.join(unpack, mount), path.join(this.resourceRoot, mount)); }
        }
        await verifyRuntimeComponentTree(this.resourceRoot, previous.manifest.files, entry.mounts);
        await fs.writeFile(path.join(unpack, 'component-manifest.json'), previous.bytes, { flag: 'wx', mode: 0o600 });
        await fs.link(path.join(unpack, 'component-manifest.json'), this.manifestPath(entry.id));
        return;
      }
      const archivePath = path.join(stage, 'archive.zip'); const space = await fs.statfs(stage); if (entry.archive.bytes > space.bavail * space.bsize) componentFailure('NO_SPACE');
      this.emit(entry.id, { state: 'downloading', message: '正在下载组件', downloadedBytes: 0, totalBytes: entry.archive.bytes });
      const response = await this.downloadResponse(entry.archive.url);
      if (!response.ok || !response.body) componentFailure('DOWNLOAD_FAILED', '组件下载失败');
      const length = response.headers.get('content-length'); if (length && Number(length) !== entry.archive.bytes) { await response.body.cancel(); componentFailure('ARCHIVE_SIZE'); }
      const reader = response.body.getReader(); const output = await fs.open(archivePath, 'wx', 0o600); const hash = createHash('sha256'); let total = 0;
      try { while (true) { const chunk = await reader.read(); if (chunk.done) break; total += chunk.value.byteLength; if (total > entry.archive.bytes) componentFailure('ARCHIVE_SIZE'); hash.update(chunk.value); await output.writeFile(chunk.value); this.emit(entry.id, { downloadedBytes: total }); } } finally { await reader.cancel().catch(() => undefined); await output.close(); }
      if (total !== entry.archive.bytes || hash.digest('hex') !== entry.archive.sha256) componentFailure('ARCHIVE_HASH');
      this.emit(entry.id, { state: 'verifying', message: '正在校验组件' }); const manifest = await extractRuntimeComponentArchive(archivePath, unpack, this.catalog, entry, (phase, done, total) => this.emit(entry.id, { message: `${phase === 'extract' ? '正在解压组件' : '正在校验组件'}（${done}/${total}）` }));
      this.emit(entry.id, { state: 'configuring', message: '正在配置组件文件' });
      for (const mount of entry.mounts) {
        await assertSafeParents(this.resourceRoot, mount); const selected = Object.fromEntries(Object.entries(manifest.files).filter(([n]) => n === mount || n.startsWith(`${mount}/`)));
        let exists = false; try { await fs.lstat(path.join(this.resourceRoot, mount)); exists = true; } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
        if (exists) await verifyRuntimeComponentTree(this.resourceRoot, selected, [mount]); else await fs.rename(path.join(unpack, mount), path.join(this.resourceRoot, mount));
      }
      await verifyRuntimeComponentTree(this.resourceRoot, manifest.files, entry.mounts);
      // An atomic, exclusive link publishes the complete metadata file; a failed copy must not leave a truncated ready record.
      await fs.link(path.join(unpack, 'component-manifest.json'), this.manifestPath(entry.id));
      } finally { await this.cleanOwnedDirectory(stage, token, identity); }
    });
    this.emit(entry.id, { state: 'ready', message: '组件文件已准备', error: undefined }); return { id: entry.id, resourceRoot: this.resourceRoot, target: this.catalog.target, version: entry.version, manifestSha256: entry.manifestSha256 };
  }
  private async previousInstall(entry: RuntimeComponentEntry): Promise<{ resources: string; bytes: Buffer; manifest: ReturnType<typeof parseRuntimeComponentManifest> } | undefined> {
    const base = path.join(this.options.appDataDir, 'runtime-components'); let names: string[];
    try { names = await fs.readdir(base); } catch { return undefined; }
    for (const name of names) {
      if (name === this.options.expectedCatalogSha256 || !/^[a-f0-9]{64}$/.test(name)) continue;
      const root = path.join(base, name, this.catalog.target), resources = path.join(root, 'resources'), file = path.join(root, 'metadata', `${entry.id}.manifest.json`);
      try {
        const st = await fs.lstat(file); if (!st.isFile() || st.size > 32 * 1024 * 1024) continue;
        const bytes = await fs.readFile(file), manifest = parseRuntimeComponentManifest(bytes, this.catalog, entry);
        await verifyRuntimeComponentTree(resources, manifest.files, entry.mounts);
        return { resources, bytes, manifest };
      } catch { continue; }
    }
    return undefined;
  }
  private async downloadResponse(source: string): Promise<Response> {
    let url = new URL(source); const signal = AbortSignal.timeout(30 * 60 * 1000);
    for (let hop = 0; hop <= 5; hop++) {
      if (url.protocol !== 'https:' || url.username || url.password) componentFailure('INVALID_SOURCE');
      const response = await (this.options.fetch ?? globalThis.fetch)(url.href, { credentials: 'omit', redirect: 'manual', referrerPolicy: 'no-referrer', signal });
      if (![301, 302, 303, 307, 308].includes(response.status)) return response;
      await response.body?.cancel(); const next = response.headers.get('location'); if (!next || hop === 5) componentFailure('REDIRECT_LIMIT');
      try { url = new URL(next, url); } catch { componentFailure('INVALID_SOURCE'); }
    }
    return componentFailure('REDIRECT_LIMIT');
  }
}

async function linkTree(source: string, destination: string): Promise<void> {
  const st = await fs.lstat(source);
  if (st.isSymbolicLink()) await fs.symlink(await fs.readlink(source), destination);
  else if (st.isDirectory()) { await fs.mkdir(destination); for (const child of await fs.readdir(source)) await linkTree(path.join(source, child), path.join(destination, child)); }
  else if (st.isFile()) { try { await fs.link(source, destination); } catch (e) { if (!['EXDEV', 'EPERM', 'EMLINK'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e; await fs.copyFile(source, destination, fs.constants.COPYFILE_EXCL); await fs.chmod(destination, st.mode & 0o777); } }
  else componentFailure('CACHE_MISMATCH');
}
