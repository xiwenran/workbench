import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { startLocalService } from './local-service.js';
import type { RuntimeComponentHost } from '../../packages/core/src/runtime-component-host.js';
import type { RuntimeComponentId, RuntimeComponentSnapshot } from '../../packages/core/src/runtime-component-types.js';

test('知发移除独立写作后，读取状态不再依赖旧写作凭据', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'zhifa-no-writing-')));
  const purposes: string[] = [];
  const service = await startLocalService({ applicationRoot: root, appDataDir: path.join(root, 'app'), projectsRoot: path.join(root, 'projects'), port: 0,
    integrationVault: { available: async () => true, has: async () => false, write: async () => { throw new Error('此检查不写凭据'); }, readRuntime: async (purpose: string) => {
      purposes.push(purpose); if (purpose === 'zhifaWriting') throw new Error('旧写作凭据不可用');
      return (purpose === 'zhifaFeishu' ? { appSecret: null, appToken: null, xiaohongshuAppToken: null, douyinAppToken: null } : { apiKey: null }) as any;
    } }
  });
  const headers = { 'x-tuyan-session': service.sessionToken, 'content-type': 'application/json' };
  try {
    const created = await fetch(service.origin + '/api/projects', { method: 'POST', headers, body: JSON.stringify({ name: '状态检查' }) });
    assert.equal(created.status, 201); const { project } = await created.json();
    const response = await fetch(service.origin + '/api/zhifa/status?projectId=' + encodeURIComponent(project.id), { headers });
    assert.equal(response.status, 200, await response.text());
    assert.ok(purposes.includes('zhifaFeishu')); assert.ok(!purposes.includes('zhifaWriting'));
  } finally { await service.stop(); }
});

test('空轻量组件启动保留本地项目与知识登记，状态读取不下载，prepare 不重启服务', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'light-service-')));
  const resourceRoot = path.join(root, 'resources');
  const webRoot = path.join(root, 'web');
  await fs.mkdir(webRoot); await fs.writeFile(path.join(webRoot, 'index.html'), '<h1>fixture</h1>');
  const ensured: RuntimeComponentId[] = [], prepared: RuntimeComponentId[] = [];
  const ensureTraces: Array<{ id: RuntimeComponentId; stack: string }> = [];
  const snapshot = (id: RuntimeComponentId): RuntimeComponentSnapshot => ({ id, label: id, supported: true, state: 'downloading', message: '准备中' });
  const host: RuntimeComponentHost = {
    mode: 'light', resourceRoot,
    catalog: { schemaVersion: 1, release: 'fixture', target: 'darwin-arm64', sourceCommit: 'a'.repeat(40), baseFiles: {}, components: [] },
    binding: (id, key) => path.join(resourceRoot, id, key),
    status: async () => ({ mode: 'light', components: [] }),
    prepare: async id => { prepared.push(id); return snapshot(id); },
    ensure: async id => { ensured.push(id); const error = new Error('fixture component absent'); ensureTraces.push({ id, stack: error.stack ?? '' }); throw error; },
    prepareComputerUse: async () => { throw new Error('computer use must stay lazy'); }
  };
  const service = await startLocalService({ applicationRoot: root, webRoot, appDataDir: path.join(root, 'app'), projectsRoot: path.join(root, 'projects'), port: 0, managedCodex: { resourceRoot, codexHome: path.join(root, 'codex-home') }, runtimeComponents: host });
  const headers = { 'x-tuyan-session': service.sessionToken, 'content-type': 'application/json' };
  try {
    assert.deepEqual(ensured, []);
    const initial = await Promise.all(['/bootstrap', '/conversations/directories'].map(async route => {
      const response = await fetch(service.origin + '/api' + route, { headers, signal: AbortSignal.timeout(3000) });
      assert.equal(response.status, 200, route);
      assert.match(response.headers.get('content-type') ?? '', /application\/json/, route);
      return response.json();
    }));
    assert.ok(Array.isArray(initial[0].projects));
    assert.deepEqual(initial[1], { directories: [] });
    assert.deepEqual(ensureTraces, []);
    for (const route of ['/conversations/modes', '/conversations/client-state', '/conversations/skills?cwd=' + encodeURIComponent(root), '/conversations/approval-requirements', '/ai/providers']) {
      const response = await fetch(service.origin + '/api' + route, { headers, signal: AbortSignal.timeout(3000) });
      const runtimeMetadata = /\/(?:modes|skills|approval-requirements)(?:\?|$)/.test(route);
      assert.equal(response.status, runtimeMetadata ? 503 : 200, route);
      const body = await response.json();
      if (runtimeMetadata) assert.equal(body.code, 'COMPONENT_NOT_PREPARED', route);
      assert.deepEqual(ensureTraces, [], route);
    }
    assert.deepEqual(ensureTraces, []);
    // 多个会话控件可同时读取权限目录；缺少组件时立即返回，不解析正文或准备资源。
    await Promise.all(Array.from({ length: 4 }, async () => {
      const response = await fetch(service.origin + '/api/conversations/global/native/permissions', {
        method: 'POST', headers, body: '{', signal: AbortSignal.timeout(3000)
      });
      assert.equal(response.status, 503);
      assert.equal((await response.json()).code, 'COMPONENT_NOT_PREPARED');
    }));
    assert.deepEqual(ensureTraces, []);
    const created = await fetch(service.origin + '/api/projects', {
      method: 'POST', headers, body: JSON.stringify({ name: '权限目录隔离检查' }), signal: AbortSignal.timeout(3000)
    });
    assert.equal(created.status, 201);
    const { project } = await created.json();
    const assistance = await fetch(service.origin + '/api/publishing-assistance/projects/' + project.id, { headers, signal: AbortSignal.timeout(3000) });
    assert.equal(assistance.status, 200);
    assert.deepEqual(await assistance.json(), { proposals: [] });
    assert.deepEqual(ensureTraces, []);
    for (const route of ['/runtime-components', '/knowledge/status', '/bootstrap', '/codex/runtime', '/codex/account/status']) {
      const response = await fetch(service.origin + '/api' + route, { headers });
      assert.equal(response.status, 200, route);
      assert.match(response.headers.get('content-type') ?? '', /application\/json/, route);
      await response.json();
    }
    const runtime = await (await fetch(service.origin + '/api/codex/runtime', { headers })).json();
    assert.deepEqual(runtime, { managed: true, available: false });
    const libraryRoot = path.join(root, 'library');
    await fs.mkdir(path.join(libraryRoot, 'notes'), { recursive: true });
    const registered = await fetch(service.origin + '/api/knowledge/register', { method: 'PUT', headers, body: JSON.stringify({ root: libraryRoot, allowedDirectories: ['notes'], enabled: true, readonly: true }) });
    assert.equal(registered.status, 200);
    const libraries = await (await fetch(service.origin + '/api/knowledge/libraries', { headers })).json();
    assert.equal(libraries.libraries[0].root, libraryRoot);
    assert.deepEqual(ensured, []);
    assert.equal((await fetch(service.origin + '/api/runtime-components/codex/prepare', { method: 'POST', headers })).status, 202);
    assert.deepEqual(prepared, ['codex']);
    assert.equal((await fetch(service.origin + '/api/projects', { method: 'POST', headers, body: JSON.stringify({ name: '保留的项目' }) })).status, 201);
    assert.equal((await fetch(service.origin + '/health')).status, 200);
    assert.equal((await fetch(service.origin + '/api/runtime-components/not-an-id/prepare', { method: 'POST', headers })).status, 400);
    assert.equal((await fetch(service.origin + '/api/runtime-components/video/prepare?url=https://other.invalid', { method: 'POST', headers })).status, 400);
    assert.equal((await fetch(service.origin + '/api/runtime-components/video/prepare', { method: 'POST', headers, body: JSON.stringify({ url: 'https://other.invalid' }) })).status, 400);
    assert.equal((await fetch(service.origin + '/api/runtime-components/codex/prepare', { method: 'POST' })).status, 401);
    assert.deepEqual(ensured, []);
    // 首次账号调用在当前请求准备资源；准备失败仍保留本地服务和项目。
    const failed = await (await fetch(service.origin + '/api/codex/account/models', { headers })).json();
    assert.ok(failed.error);
    assert.ok(ensured.includes('codex'));
    assert.equal((await fetch(service.origin + '/health')).status, 200);
    const projects = await (await fetch(service.origin + '/api/bootstrap', { headers })).json() as { projects: { name: string }[] };
    assert.ok(projects.projects.some(project => project.name === '保留的项目'));
    const retained = await (await fetch(service.origin + '/api/knowledge/libraries', { headers })).json();
    assert.equal(retained.libraries[0].root, libraryRoot);
  } finally { await service.stop(); }
});
