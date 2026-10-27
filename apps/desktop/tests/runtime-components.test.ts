import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import JSZip from 'jszip';
import { loadDesktopComponents, dispatchRuntimeComponentRequest, prepareOptionalComputerUse } from '../src/runtime-components.js';
import { createRuntimeComponentClient } from '../../../server/src/runtime-component-client.js';
import { sha256 } from '../../../packages/core/src/runtime-component-catalog.js';

async function fixture() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'desktop-components-')));
  const bundledResourceRoot = path.join(root, 'bundled'); await fs.mkdir(path.join(bundledResourceRoot, 'runtime-components'), { recursive: true });
  const catalog = { schemaVersion: 1, release: 'fixture', target: `${process.platform}-${process.arch}`, sourceCommit: 'a'.repeat(40), baseFiles: {}, components: [] };
  const raw = Buffer.from(JSON.stringify(catalog)); const catalogPath = path.join(bundledResourceRoot, 'runtime-components/catalog.json');
  await fs.writeFile(catalogPath, raw);
  const buildInfo = { sourceCommit: catalog.sourceCommit, channel: 'candidate', runtimeComponents: { schemaVersion: 1, sourceCommit: catalog.sourceCommit, catalogPath: 'runtime-components/catalog.json', catalogSha256: sha256(raw), target: catalog.target, channel: 'candidate' } };
  return { root, catalogPath, buildInfo, options: { buildInfo, bundledResourceRoot, appDataDir: path.join(root, 'app'), onChange() {} } };
}

test('light host uses packaged digest and cache root; full packages stay unchanged', async () => {
  const f = await fixture(); const manager = (await loadDesktopComponents(f.options))!;
  assert.ok(manager.resourceRoot.startsWith(f.options.appDataDir + path.sep));
  assert.deepEqual((await manager.status()).components.map(item => item.state), Array(6).fill('unsupported'));
  assert.equal(await loadDesktopComponents({ ...f.options, buildInfo: undefined }), undefined);
  assert.ok(await loadDesktopComponents({ ...f.options, appDataDir: path.join(f.root, 'new-app'), buildInfo: { ...f.buildInfo, sourceCommit: 'b'.repeat(40) } }));
  await assert.rejects(loadDesktopComponents({ ...f.options, buildInfo: { ...f.buildInfo, runtimeComponents: { ...f.buildInfo.runtimeComponents, sourceCommit: 'b'.repeat(40) } } }), /版本不匹配/);
  await fs.appendFile(f.catalogPath, ' ');
  await assert.rejects(loadDesktopComponents(f.options), { code: 'CATALOG_HASH' });
});

test('component IPC roundtrip is read-only for status and rejects injected paths and URLs', async () => {
  const f = await fixture(); const manager = (await loadDesktopComponents(f.options))!;
  let preparedComputer = 0;
  const makeRequest = (action: string, extra = {}) => ({ type: 'runtime-component-request', id: randomUUID(), action, ...extra });
  for (const extra of [{ url: 'https://other.invalid' }, { directory: '/tmp' }]) {
    await assert.rejects(dispatchRuntimeComponentRequest(manager, makeRequest('status', extra), async () => {}), /请求无效/);
  }
  await assert.rejects(dispatchRuntimeComponentRequest(manager, makeRequest('ensure', { component: 'unknown' }), async () => {}), /未知组件/);
  let client: Awaited<ReturnType<typeof createRuntimeComponentClient>>;
  client = await createRuntimeComponentClient({ CONTENT_WORKBENCH_COMPONENT_CATALOG: f.catalogPath, CONTENT_WORKBENCH_COMPONENT_CATALOG_SHA256: f.buildInfo.runtimeComponents.catalogSha256, CONTENT_WORKBENCH_CODEX_RESOURCE_ROOT: manager.resourceRoot }, message => {
    const request = message as { id: string };
    void dispatchRuntimeComponentRequest(manager, message, async () => { preparedComputer++; }).then(
      value => client!.receive({ type: 'runtime-component-result', id: request.id, value }),
      () => client!.receive({ type: 'runtime-component-result', id: request.id, error: true })
    );
  });
  try {
    assert.equal((await client!.host.status()).mode, 'light'); assert.equal(preparedComputer, 0);
    await client!.host.prepareComputerUse(); assert.equal(preparedComputer, 1);
    await assert.rejects(client!.host.ensure('codex'), /准备失败/);
    assert.throws(() => client!.host.binding('codex', 'executable'), /未登记/);
  } finally { client!.close(); }
  const orphan = await createRuntimeComponentClient({ CONTENT_WORKBENCH_COMPONENT_CATALOG: f.catalogPath, CONTENT_WORKBENCH_COMPONENT_CATALOG_SHA256: f.buildInfo.runtimeComponents.catalogSha256, CONTENT_WORKBENCH_CODEX_RESOURCE_ROOT: manager.resourceRoot }, () => {});
  const waiting = orphan!.host.status(); orphan!.close(); await assert.rejects(waiting, /宿主已退出/);
});

test('desktop downloader consumes the injected network transport and reuses verified cache', async () => {
  const f = await fixture(); const target = `${process.platform}-${process.arch}`;
  const name = `vendor/codex/${target}/bin/codex`, content = Buffer.from('verified executable');
  const manifest = Buffer.from(JSON.stringify({ schemaVersion: 1, id: 'codex', target, sourceCommit: f.buildInfo.sourceCommit, files: { [name]: { kind: 'file', sha256: sha256(content), bytes: content.length, mode: 0o755 } } }));
  const zip = new JSZip(); zip.file(name, content, { unixPermissions: 0o100755 }); zip.file('component-manifest.json', manifest);
  const archive = await zip.generateAsync({ type: 'nodebuffer', platform: 'UNIX' });
  const catalog = { schemaVersion: 1, release: 'test', target, sourceCommit: f.buildInfo.sourceCommit, baseFiles: {}, components: [{ id: 'codex', label: 'AI', version: '1', requires: [], mounts: [`vendor/codex/${target}`], archive: { url: 'https://components.example.test/codex.zip', sha256: sha256(archive), bytes: archive.length }, manifestSha256: sha256(manifest), bindings: { executable: name } }] };
  const raw = Buffer.from(JSON.stringify(catalog)); await fs.writeFile(f.catalogPath, raw); f.buildInfo.runtimeComponents.catalogSha256 = sha256(raw);
  let downloads = 0;
  const manager = (await loadDesktopComponents({ ...f.options, fetch: async () => { downloads++; return new Response(new Uint8Array(archive)); } }))!;
  await manager.status(); assert.equal(downloads, 0);
  await manager.ensure('codex'); await manager.ensure('codex');
  assert.equal(downloads, 1); assert.equal(await fs.readFile(manager.binding('codex', 'executable'), 'utf8'), content.toString());
});

test('optional computer failure revokes stale connection and permits ordinary AI; failed revocation rejects', async () => {
  let revoked = 0, reports = 0;
  const failure = { ensure: async () => { throw new Error('offline'); }, prepare: async () => ({ enabled: false, state: 'error' }), revoke: async () => { revoked++; }, report: () => { reports++; } };
  await prepareOptionalComputerUse(failure); assert.equal(revoked, 1); assert.equal(reports, 1);
  await prepareOptionalComputerUse({ ...failure, ensure: async () => {}, prepare: async () => ({ enabled: false, state: 'error' }) });
  assert.equal(revoked, 2); assert.equal(reports, 2);
  await prepareOptionalComputerUse({ ...failure, ensure: async () => {}, prepare: async () => ({ enabled: true, state: 'permission_required' }) });
  assert.equal(revoked, 2);
  await assert.rejects(prepareOptionalComputerUse({ ...failure, revoke: async () => { throw new Error('revocation failed'); } }), /revocation failed/);
});
