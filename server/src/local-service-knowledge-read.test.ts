import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { startLocalService } from './local-service.js';
import type { RuntimeComponentHost } from '../../packages/core/src/runtime-component-host.js';

test('目录、搜索与阅读不准备整套 Echo，写入准备和原库授权仍保留', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'knowledge-read-')));
  const libraryRoot = path.join(root, 'library');
  await fs.mkdir(path.join(libraryRoot, 'notes'), { recursive: true });
  await fs.writeFile(path.join(libraryRoot, 'notes/page.md'), '# 知识页\n\n目录读取回归正文');
  await fs.mkdir(path.join(libraryRoot, 'outside'));
  await fs.writeFile(path.join(libraryRoot, 'outside/private.md'), '不在授权目录');
  const ensured: string[] = [];
  const resourceRoot = path.join(root, 'resources');
  const host: RuntimeComponentHost = {
    mode: 'light', resourceRoot,
    catalog: { schemaVersion: 1, release: 'fixture', target: 'darwin-arm64', sourceCommit: 'a'.repeat(40), baseFiles: {}, components: [] },
    binding: (id, key) => path.join(resourceRoot, id, key),
    status: async () => ({ mode: 'light', components: [] }),
    ensure: async id => { ensured.push(id); throw new Error('此回归不应准备组件'); },
    prepare: async () => { throw new Error('此回归不应下载组件'); },
    prepareComputerUse: async () => { throw new Error('此回归不使用电脑操作'); }
  };
  const service = await startLocalService({ applicationRoot: root, appDataDir: path.join(root, 'app'), projectsRoot: path.join(root, 'projects'), port: 0, managedCodex: { resourceRoot, codexHome: path.join(root, 'codex') }, runtimeComponents: host });
  const headers = { 'x-tuyan-session': service.sessionToken, 'content-type': 'application/json' };
  const request = (route: string, init?: RequestInit) => fetch(service.origin + '/api/knowledge/' + route, { headers, signal: AbortSignal.timeout(3000), ...init });
  try {
    assert.equal((await request('register', { method: 'PUT', body: JSON.stringify({ root: libraryRoot, allowedDirectories: ['notes'], enabled: true, readonly: true }) })).status, 200);
    for (const route of ['directory?directory=notes&order=name', 'list?directory=notes', 'search?q=回归', 'read?path=notes/page.md', 'reader/document?path=notes/page.md']) {
      const response = await request(route);
      assert.equal(response.status, 200, route + ': ' + await response.clone().text());
      const value = await response.json();
      if (route.startsWith('directory')) assert.equal(value.entries[0].path, 'notes/page.md');
      if (route.startsWith('reader')) assert.match(value.document.content, /回归正文/);
    }
    assert.deepEqual(ensured, []);
    assert.equal((await request('directory?directory=outside&order=name')).status, 403);
    assert.equal((await request('directory?directory=notes&order=name&root=outside')).status, 400);
    assert.equal((await request('directory?directory=notes&order=name', { headers: {} })).status, 401);
    assert.deepEqual(ensured, []);
    const write = await request('editor/preview', { method: 'POST', body: '{}' });
    assert.equal(write.status, 500);
    assert.deepEqual(ensured, ['echo-runtime']);
  } finally { await service.stop(); }
});
