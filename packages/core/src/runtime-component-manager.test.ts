import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import JSZip from 'jszip';
import { RuntimeComponentManager } from './runtime-component-manager.js';
import { parseRuntimeComponentCatalog, parseRuntimeComponentManifest, sha256, validateFiles } from './runtime-component-catalog.js';
import type { RuntimeComponentCatalog } from './runtime-component-types.js';
const logs = path.resolve('.tmp/light-share-20261027/component/qa/logs');
async function fixture(options: { target?: string; extra?: boolean; mode?: number; link?: string; video?: boolean; research?:boolean } = {}) {
  await fs.mkdir(logs, { recursive: true }); const root = await fs.mkdtemp(path.join(logs, 'fixture-')); const mount = options.research ? 'social-research/runtime/darwin-arm64' : options.video ? 'video' : 'vendor/codex/darwin-arm64'; const name = `${mount}/codex`; const body = Buffer.from('fixture runtime');
  const files: Record<string, any> = { [name]: { kind: 'file', bytes: body.length, sha256: sha256(body), mode: 0o755 } };
  if (options.link) files[`${mount}/alias`] = { kind: 'symlink', target: options.link };
  if (options.video) files['bin/codex'] = { ...files[name] };
  const id = options.research ? 'social-research' : options.video ? 'video' : 'codex';
  const manifest = Buffer.from(JSON.stringify({ schemaVersion: 1, id, target: options.target ?? 'darwin-arm64', sourceCommit: 'a'.repeat(40), files }));
  const zip = new JSZip(); zip.file('component-manifest.json', manifest); zip.file(name, body, { unixPermissions: options.mode ?? 0o100755 }); if (options.extra) zip.file(`${mount}/extra`, 'extra'); if (options.link) zip.file(`${mount}/alias`, options.link, { unixPermissions: 0o120777 });
  if (options.video) zip.file('bin/codex', body, { unixPermissions: 0o100755 });
  const archive = await zip.generateAsync({ type: 'nodebuffer', platform: 'UNIX' });
  const catalog: RuntimeComponentCatalog = { schemaVersion: 1, release: 'test', target: 'darwin-arm64', sourceCommit: 'a'.repeat(40), baseFiles: {}, components: [{ id, label: 'AI', version: '1', requires: [], mounts: options.video ? ['video', 'bin'] : [mount], archive: { url: 'https://components.example.test/codex.zip', sha256: sha256(archive), bytes: archive.length }, manifestSha256: sha256(manifest), bindings: { executable: name } }] };
  const bytes = Buffer.from(JSON.stringify(catalog)); let downloads = 0;
  const init = { catalogBytes: bytes, expectedCatalogSha256: sha256(bytes), appDataDir: root, bundledResourceRoot: root, fetch: (async () => { downloads++; return new Response(new Uint8Array(archive)); }) as typeof fetch };
  return { root, archive, manifest, catalog, init, manager: new RuntimeComponentManager(init), downloads: () => downloads };
}
function withArchive(f: Awaited<ReturnType<typeof fixture>>, archive: Buffer): RuntimeComponentManager {
  const catalog = structuredClone(f.catalog); catalog.components[0].archive = { ...catalog.components[0].archive, bytes: archive.length, sha256: sha256(archive) };
  const bytes = Buffer.from(JSON.stringify(catalog));
  return new RuntimeComponentManager({ ...f.init, catalogBytes: bytes, expectedCatalogSha256: sha256(bytes), fetch: (async () => new Response(new Uint8Array(archive))) as typeof fetch });
}
test('采集组件复用下载和完整性检查，只允许自己的 macOS 挂载范围',async()=>{
  const f=await fixture({research:true});
  await Promise.all([f.manager.ensure('social-research'),f.manager.ensure('social-research')]);assert.equal(f.downloads(),1);
  assert.equal(await fs.readFile(f.manager.binding('social-research','executable'),'utf8'),'fixture runtime');
  const wrong=structuredClone(f.catalog);wrong.components[0].mounts=['vendor/codex/darwin-arm64'];
  const bytes=Buffer.from(JSON.stringify(wrong));assert.throws(()=>parseRuntimeComponentCatalog(bytes,sha256(bytes)),{code:'MOUNT_CONFLICT'});
  wrong.target='win32-x64';wrong.components[0].mounts=['social-research/runtime/win32-x64'];
  const windows=Buffer.from(JSON.stringify(wrong));assert.throws(()=>parseRuntimeComponentCatalog(windows,sha256(windows)),{code:'MOUNT_CONFLICT'});
  const extra=await fixture({research:true,extra:true});await assert.rejects(extra.manager.ensure('social-research'),{code:'EXTRA_MEMBER'});
});
test('prepares exact ZIP, singleflight, reuses verified cache across managers and detects corruption', async () => {
  const f = await fixture(); assert.equal((await f.manager.status()).components[0].state, 'not_prepared'); assert.equal(f.downloads(), 0);
  const a = f.manager.ensure('codex'); const b = f.manager.ensure('codex'); assert.equal(a, b); await a; assert.equal(f.downloads(), 1);
  await new RuntimeComponentManager(f.init).ensure('codex'); assert.equal(f.downloads(), 1); assert.equal((await f.manager.status()).components[0].state, 'ready');
  await fs.writeFile(f.manager.binding('codex', 'executable'), 'tampered'); await assert.rejects(f.manager.ensure('codex'), { code: 'CACHE_MISMATCH' }); assert.equal(f.downloads(), 1);
});
test('two instances serialize installation without duplicate download', async () => { const f = await fixture(); await Promise.all([f.manager.ensure('codex'), new RuntimeComponentManager(f.init).ensure('codex')]); assert.equal(f.downloads(), 1); });
test('two managers recover a stopped process lock and retain its nonempty quarantine', async t => {
  const f = await fixture(); await f.manager.initializeBase();
  const metadata = path.join(path.dirname(f.manager.resourceRoot), 'metadata');
  const lock = path.join(metadata, 'codex.lock'); const owner = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
  await fs.mkdir(lock); await fs.writeFile(path.join(lock, '.owner'), owner); await fs.writeFile(path.join(lock, '.process'), '2147483647');
  const kill = process.kill.bind(process);
  t.mock.method(process, 'kill', (pid: number, signal: any) => { if (pid === 2147483647) throw Object.assign(new Error('stopped'), { code: 'ESRCH' }); return kill(pid, signal); });
  await Promise.all([f.manager.ensure('codex'), new RuntimeComponentManager(f.init).ensure('codex')]);
  assert.equal(f.downloads(), 1);
  assert.equal(await fs.readFile(path.join(metadata, `codex.abandoned-${owner}`, '.owner'), 'utf8'), owner);
});
test('interruption before atomic lock publication cannot block another manager', async () => {
  const f = await fixture(); await f.manager.initializeBase();
  const metadata = path.join(path.dirname(f.manager.resourceRoot), 'metadata');
  for (const suffix of ['empty', 'owner-only']) {
    const pending = path.join(metadata, `codex.pending-${suffix}`); await fs.mkdir(pending);
    if (suffix === 'owner-only') await fs.writeFile(path.join(pending, '.owner'), 'interrupted');
  }
  await f.manager.ensure('codex'); assert.equal(f.downloads(), 1);
  assert.ok((await fs.readdir(metadata)).includes('codex.pending-empty'));
  assert.equal(await fs.readFile(path.join(metadata, 'codex.pending-owner-only/.owner'), 'utf8'), 'interrupted');
});
test('retries if another recovery moves the lock between identity and owner checks', async t => {
  const f = await fixture(); await f.manager.initializeBase();
  const metadata = path.join(path.dirname(f.manager.resourceRoot), 'metadata'); const lock = path.join(metadata, 'codex.lock');
  const owner = 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb';
  await fs.mkdir(lock); await fs.writeFile(path.join(lock, '.owner'), owner); await fs.writeFile(path.join(lock, '.process'), '2147483647');
  const kill = process.kill.bind(process); t.mock.method(process, 'kill', (pid: number, signal: any) => { if (pid === 2147483647) throw Object.assign(new Error('stopped'), { code: 'ESRCH' }); return kill(pid, signal); });
  const read = fs.readFile.bind(fs); let checks = 0;
  t.mock.method(fs, 'readFile', (async (file: any, options: any) => {
    if (file === path.join(lock, '.owner') && ++checks === 2) await fs.rename(lock, path.join(metadata, `codex.abandoned-${owner}`));
    return read(file, options);
  }) as typeof fs.readFile);
  await f.manager.ensure('codex'); assert.equal(f.downloads(), 1);
});
for (const [label, opts, code] of [['wrong target', { target: 'win32-x64' }, 'MANIFEST_IDENTITY'], ['extra member', { extra: true }, 'EXTRA_MEMBER'], ['execute bits', { mode: 0o100644 }, 'MEMBER_MODE'], ['escaping link', { link: '../../../../escape' }, 'UNSAFE_PATH']] as const) test(`rejects ${label}`, async () => { const f = await fixture(opts); await assert.rejects(f.manager.ensure('codex'), { code }); });
test('accepts declared internal symlink', async () => { const f = await fixture({ link: 'codex' }); await f.manager.ensure('codex'); assert.equal(await fs.readlink(path.join(f.manager.resourceRoot, 'vendor/codex/darwin-arm64/alias')), 'codex'); });
test('rejects catalog hash, invalid paths and dependency cycles', async () => {
  const f = await fixture(); assert.throws(() => parseRuntimeComponentCatalog(f.init.catalogBytes, '0'.repeat(64)), { code: 'CATALOG_HASH' });
  for (const name of ['../escape', '/absolute', 'x\\escape', 'C:/evil', 'x/../evil', 'a/NUL.txt']) assert.throws(() => validateFiles({ [name]: { kind: 'file', bytes: 0, sha256: 'a'.repeat(64), mode: 0o644 } }), { code: 'UNSAFE_PATH' });
  f.catalog.components[0].requires = ['codex']; const raw = Buffer.from(JSON.stringify(f.catalog)); assert.throws(() => parseRuntimeComponentCatalog(raw, sha256(raw)), { code: 'DEPENDENCY_CYCLE' });
});
test('download byte limit and digest fail without ready', async () => {
  const f = await fixture(); const oversized = new RuntimeComponentManager({ ...f.init, fetch: (async () => new Response(new Uint8Array(Buffer.concat([f.archive, Buffer.from('x')])))) as typeof fetch }); await assert.rejects(oversized.ensure('codex'), { code: 'ARCHIVE_SIZE' });
  const g = await fixture(); const bad = Buffer.from(g.archive); bad[10] ^= 1; const manager = new RuntimeComponentManager({ ...g.init, fetch: (async () => new Response(new Uint8Array(bad))) as typeof fetch }); await assert.rejects(manager.ensure('codex'), { code: 'ARCHIVE_HASH' });
});
test('refuses unknown mount content and a symlinked cache parent', async () => {
  const f = await fixture(); await fs.mkdir(path.dirname(f.manager.binding('codex', 'executable')), { recursive: true }); await fs.writeFile(f.manager.binding('codex', 'executable'), 'unknown'); await assert.rejects(f.manager.ensure('codex'), { code: 'CACHE_MISMATCH' });
  const g = await fixture(); await fs.mkdir(g.manager.resourceRoot, { recursive: true }); await fs.symlink(g.root, path.join(g.manager.resourceRoot, 'vendor')); await assert.rejects(g.manager.ensure('codex'), { code: 'UNSAFE_CACHE_PATH' });
});
test('follows bounded HTTPS redirects without credentials and rejects HTTP downgrade', async () => {
  const f = await fixture(); const calls: string[] = [];
  const redirected = new RuntimeComponentManager({ ...f.init, fetch: (async (url, init) => { assert.equal(init?.credentials, 'omit'); assert.equal(init?.redirect, 'manual'); calls.push(String(url)); return calls.length === 1 ? new Response(null, { status: 302, headers: { location: 'https://cdn.example.test/file.zip' } }) : new Response(new Uint8Array(f.archive)); }) as typeof fetch });
  await redirected.ensure('codex'); assert.equal(calls.length, 2);
  const g = await fixture(); const insecure = new RuntimeComponentManager({ ...g.init, fetch: (async () => new Response(null, { status: 302, headers: { location: 'http://cdn.example.test/file.zip' } })) as typeof fetch }); await assert.rejects(insecure.ensure('codex'), { code: 'INVALID_SOURCE' });
  const h = await fixture(); let count = 0; const loop = new RuntimeComponentManager({ ...h.init, fetch: (async () => { count++; return new Response(null, { status: 302, headers: { location: '/loop' } }); }) as typeof fetch }); await assert.rejects(loop.ensure('codex'), { code: 'REDIRECT_LIMIT' }); assert.equal(count, 6);
});
test('status reuses observation while ensure still revalidates installed bytes', async () => {
  const f = await fixture(); await f.manager.ensure('codex'); let events = 0; const manager = new RuntimeComponentManager({ ...f.init, onChange: () => { events++; } });
  await manager.status(); const observedEvents = events; await fs.writeFile(manager.binding('codex', 'executable'), 'tampered'); await manager.status(); await manager.status(); assert.equal(events, observedEvents); await assert.rejects(manager.ensure('codex'), { code: 'CACHE_MISMATCH' });
});
test('space failure occurs before extraction writes payload files', async t => {
  const f = await fixture(); const statfs = fs.statfs.bind(fs); let calls = 0;
  t.mock.method(fs, 'statfs', async (location: string) => { const value = await statfs(location); calls++; return calls === 2 ? { ...value, bavail: 0 } : value; });
  await assert.rejects(f.manager.ensure('codex'), { code: 'NO_SPACE' }); await assert.rejects(fs.lstat(f.manager.binding('codex', 'executable')), { code: 'ENOENT' });
});
test('successful and failed operations remove only their own staging and locks', async () => {
  const f = await fixture(); await f.manager.ensure('codex'); const metadata = path.join(path.dirname(f.manager.resourceRoot), 'metadata'); assert.deepEqual(await fs.readdir(metadata), ['codex.manifest.json']);
  const g = await fixture({ extra: true }); await assert.rejects(g.manager.ensure('codex')); const failedMetadata = path.join(path.dirname(g.manager.resourceRoot), 'metadata'); assert.deepEqual(await fs.readdir(failedMetadata), []);
});
test('cached closure rejects inherited property names and altered manifest bytes', async () => {
  const f = await fixture(); await f.manager.ensure('codex');
  await fs.writeFile(path.join(path.dirname(f.manager.binding('codex', 'executable')), 'toString'), 'unknown');
  await assert.rejects(f.manager.ensure('codex'), { code: 'CACHE_EXTRA' });
  const g = await fixture(); await g.manager.ensure('codex');
  await fs.appendFile(path.join(path.dirname(g.manager.resourceRoot), 'metadata/codex.manifest.json'), ' ');
  await assert.rejects(g.manager.ensure('codex'), { code: 'MANIFEST_HASH' }); assert.equal(g.downloads(), 1);
});
test('rejects duplicate ZIP members before JSZip can collapse them', async () => {
  const f = await fixture(); const zip = await JSZip.loadAsync(f.archive);
  zip.file('vendor/codex/darwin-arm64/other', 'other', { unixPermissions: 0o100755 });
  const archive = await zip.generateAsync({ type: 'nodebuffer', platform: 'UNIX' });
  const original = Buffer.from('vendor/codex/darwin-arm64/other'); const duplicate = Buffer.from('vendor/codex/darwin-arm64/codex');
  for (let offset = 0; offset + 46 < archive.length; offset++) if (archive.readUInt32LE(offset) === 0x02014b50 && archive.subarray(offset + 46, offset + 46 + original.length).equals(original)) duplicate.copy(archive, offset + 46);
  await assert.rejects(withArchive(f, archive).ensure('codex'), { code: 'DUPLICATE_MEMBER' });
});
test('manifest rejects case and Unicode directory aliases, file ancestors, empty mounts and null', async () => {
  const entry = { kind: 'file', bytes: 0, sha256: 'a'.repeat(64), mode: 0o644 };
  for (const names of [['Foo/a', 'foo/b'], ['café/a', 'cafe\u0301/b'], ['file', 'file/child']]) assert.throws(() => validateFiles(Object.fromEntries(names.map(n => [n, entry]))), { code: 'PATH_COLLISION' });
  const f = await fixture(); const component = { ...f.catalog.components[0] };
  for (const value of [null, { schemaVersion: 1, id: 'codex', target: 'darwin-arm64', sourceCommit: 'a'.repeat(40), files: {} }]) {
    const bytes = Buffer.from(JSON.stringify(value)); component.manifestSha256 = sha256(bytes);
    assert.throws(() => parseRuntimeComponentManifest(bytes, f.catalog, component), { code: value === null ? 'MANIFEST_IDENTITY' : 'EMPTY_MOUNT' });
  }
  const nullCatalog = Buffer.from('null'); assert.throws(() => parseRuntimeComponentCatalog(nullCatalog, sha256(nullCatalog)), { code: 'INVALID_CATALOG' });
});
test('resumes strictly matching published mounts after interruption and preserves unknown content', async t => {
  const f = await fixture({ video: true }); const rename = fs.rename.bind(fs); let interrupted = false;
  const mock = t.mock.method(fs, 'rename', async (from: string, to: string) => {
    if (to === path.join(f.manager.resourceRoot, 'bin') && !interrupted) { interrupted = true; throw Object.assign(new Error('fixture interruption'), { code: 'EACCES' }); }
    return rename(from, to);
  });
  await assert.rejects(f.manager.ensure('video'), { code: 'PREPARE_FAILED' }); mock.mock.restore();
  assert.equal(await fs.readFile(f.manager.binding('video', 'executable'), 'utf8'), 'fixture runtime');
  await f.manager.ensure('video'); assert.equal(f.downloads(), 2); assert.equal((await f.manager.status()).components.find(c => c.id === 'video')?.state, 'ready');
  const g = await fixture({ video: true }); await fs.mkdir(path.join(g.manager.resourceRoot, 'bin'), { recursive: true }); await fs.writeFile(path.join(g.manager.resourceRoot, 'bin', 'personal.txt'), 'keep');
  await assert.rejects(g.manager.ensure('video')); assert.equal(await fs.readFile(path.join(g.manager.resourceRoot, 'bin', 'personal.txt'), 'utf8'), 'keep');
});
test('progress is throttled to 200ms while terminal state retains the full byte count', async t => {
  const f = await fixture(); let now = 1000; t.mock.method(Date, 'now', () => now); const events: { at: number; downloaded: number }[] = [];
  const chunks = Array.from({ length: 20 }, (_, i) => f.archive.subarray(Math.floor(i * f.archive.length / 20), Math.floor((i + 1) * f.archive.length / 20)));
  const manager = new RuntimeComponentManager({ ...f.init, onChange: overview => { const c = overview.components[0]; if (c.state === 'downloading' && c.downloadedBytes) events.push({ at: now, downloaded: c.downloadedBytes }); }, fetch: (async () => new Response(new ReadableStream({ pull(controller) { now += 50; const chunk = chunks.shift(); if (chunk) controller.enqueue(new Uint8Array(chunk)); else controller.close(); } }))) as typeof fetch });
  await manager.ensure('codex'); assert.ok(events.length > 0 && events.length < 20);
  for (let i = 1; i < events.length; i++) assert.ok(events[i].at - events[i - 1].at >= 200);
  assert.equal((await manager.status()).components[0].downloadedBytes, f.archive.length);
});
test('base files are reverified before each component use', async () => {
  const f = await fixture(); const body = Buffer.from('static trusted rule'); await fs.writeFile(path.join(f.root, 'rule.txt'), body);
  f.catalog.baseFiles = { 'rule.txt': { kind: 'file', bytes: body.length, sha256: sha256(body), mode: 0o600 } };
  await fs.chmod(path.join(f.root, 'rule.txt'), 0o600); const bytes = Buffer.from(JSON.stringify(f.catalog));
  const manager = new RuntimeComponentManager({ ...f.init, catalogBytes: bytes, expectedCatalogSha256: sha256(bytes) });
  await manager.ensure('codex'); await fs.writeFile(path.join(manager.resourceRoot, 'rule.txt'), 'tampered');
  await assert.rejects(manager.ensure('codex'), { code: 'CACHE_MISMATCH' }); assert.equal(f.downloads(), 1);
});
test('metadata publication failure leaves resumable mounts and no partial ready record', async t => {
  const f = await fixture(); const mock = t.mock.method(fs, 'link', async () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); });
  await assert.rejects(f.manager.ensure('codex'), { code: 'NO_SPACE' }); mock.mock.restore();
  const manifest = path.join(path.dirname(f.manager.resourceRoot), 'metadata/codex.manifest.json'); await assert.rejects(fs.lstat(manifest), { code: 'ENOENT' });
  await f.manager.ensure('codex'); assert.equal(f.downloads(), 2); assert.equal(sha256(await fs.readFile(manifest)), f.catalog.components[0].manifestSha256);
});
test('rejects foreign platform before filesystem work or download', async () => {
  const f = await fixture(); f.catalog.target = 'win32-x64'; f.catalog.components = []; const bytes = Buffer.from(JSON.stringify(f.catalog));
  const manager = new RuntimeComponentManager({ ...f.init, catalogBytes: bytes, expectedCatalogSha256: sha256(bytes) });
  await assert.rejects(manager.ensure('codex'), { code: 'PLATFORM_MISMATCH' }); assert.equal(f.downloads(), 0); await assert.rejects(fs.lstat(manager.resourceRoot), { code: 'ENOENT' });
});
test('preserves foreign staging directories during own cleanup', async () => {
  const f = await fixture(); const metadata = path.join(path.dirname(f.manager.resourceRoot), 'metadata'); const foreign = path.join(metadata, 'codex.stage-foreign');
  await fs.mkdir(foreign, { recursive: true }); await fs.writeFile(path.join(foreign, '.owner'), 'foreign-owner'); await fs.writeFile(path.join(foreign, 'keep'), 'personal');
  await f.manager.ensure('codex'); assert.equal(await fs.readFile(path.join(foreign, 'keep'), 'utf8'), 'personal'); assert.deepEqual((await fs.readdir(metadata)).sort(), ['codex.manifest.json', 'codex.stage-foreign']);
});
test('accepts framework directory aliases but rejects cyclic declared links', async () => {
  const f = await fixture(); const mount = f.catalog.components[0].mounts[0]; const framework = `${mount}/Framework.framework`; const body = Buffer.from('framework runtime');
  const files = { [`${framework}/Versions/A/binary`]: { kind: 'file', bytes: body.length, sha256: sha256(body), mode: 0o755 }, [`${framework}/Versions/Current`]: { kind: 'symlink', target: 'A' }, [`${framework}/binary`]: { kind: 'symlink', target: 'Versions/Current/binary' } };
  const manifest = Buffer.from(JSON.stringify({ schemaVersion: 1, id: 'codex', target: f.catalog.target, sourceCommit: f.catalog.sourceCommit, files })); f.catalog.components[0].manifestSha256 = sha256(manifest);
  const zip = new JSZip(); zip.file('component-manifest.json', manifest); zip.file(`${framework}/Versions/A/binary`, body, { unixPermissions: 0o100755 }); zip.file(`${framework}/Versions/Current`, 'A', { unixPermissions: 0o120777 }); zip.file(`${framework}/binary`, 'Versions/Current/binary', { unixPermissions: 0o120777 });
  const manager = withArchive(f, await zip.generateAsync({ type: 'nodebuffer', platform: 'UNIX' })); await manager.ensure('codex'); assert.equal(await fs.readFile(path.join(manager.resourceRoot, framework, 'binary'), 'utf8'), 'framework runtime');
  const g = await fixture({ link: 'alias' }); await assert.rejects(g.manager.ensure('codex')); assert.notEqual((await g.manager.status()).components[0].state, 'ready');
});
test('新版本组件清单与旧版本一致时沿用已下载文件，旧文件被改动则重新下载', async () => {
  const f = await fixture(); await f.manager.ensure('codex'); assert.equal(f.downloads(), 1);
  let downloads = 0;
  const next = (release: string) => { const catalog = { ...structuredClone(f.catalog), release }; const bytes = Buffer.from(JSON.stringify(catalog));
    return new RuntimeComponentManager({ ...f.init, catalogBytes: bytes, expectedCatalogSha256: sha256(bytes), fetch: (async () => { downloads++; return new Response(new Uint8Array(f.archive)); }) as typeof fetch }); };
  const reused = next('test-2'); await reused.ensure('codex');
  assert.equal(downloads, 0); assert.equal((await reused.status()).components[0].state, 'ready');
  const [oldFile, newFile] = [f.manager.binding('codex', 'executable'), reused.binding('codex', 'executable')];
  assert.notEqual(oldFile, newFile); assert.equal((await fs.stat(oldFile)).ino, (await fs.stat(newFile)).ino);
  await fs.rm(newFile); await fs.writeFile(oldFile, 'tampered');
  const fresh = next('test-3'); await fresh.ensure('codex'); assert.equal(downloads, 1);
});
