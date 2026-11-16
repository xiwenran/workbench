import { withLocalHttp } from "../test-http.js";
import test from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { createSocialResearchRouter } from './social-research.js';
import type { SocialResearchWorkspace } from '../../../packages/core/src/social-research/workspace.js';
import type { ResearchEnvironmentManager } from '../../../packages/core/src/social-research/environment.js';
import { YizhuanTopics } from '../../../packages/core/src/social-research/yizhuan-topics.js';

test('热点读取和评论沿用本机鉴权，只接受固定操作', async () => {
  let refreshes = 0, comments = 0;
  const view = { boards: {}, refreshing: false } as unknown as Awaited<ReturnType<import('../../../packages/core/src/social-research/yizhuan-topics.js').YizhuanTopics['view']>>;
  const topics = { view: async () => view, refresh: async () => { refreshes++; return view; },
    comments: async () => { comments++; return { items: [], nextCursor: null, continuationUnknown: false }; } };
  const app = new Hono().route('/api', createSocialResearchRouter({} as SocialResearchWorkspace,
    { port: 1234, sessionToken: 'synthetic-session' }, undefined, undefined, topics));
  withLocalHttp(app, 1234);
  const base = 'http://127.0.0.1:1234/api/research/topics';
  const headers = { host: '127.0.0.1:1234', 'x-tuyan-session': 'synthetic-session', 'content-type': 'application/json' };
  const post = (url: string, data: unknown) => app.request(base + url, { method: 'POST', headers, body: JSON.stringify(data) });
  assert.equal((await app.request(base)).status, 401);
  assert.equal((await app.request(base, { headers })).status, 200);
  assert.equal((await post('/refresh', { args: ['other'] })).status, 400);
  assert.equal((await post('/comments', { platform: 'weibo', input: 'x' })).status, 400);
  assert.equal(refreshes + comments, 0);
  assert.equal((await post('/refresh', {})).status, 200);
  assert.equal((await post('/comments', { platform: 'xiaohongshu', input: '0123456789abcdef01234567' })).status, 200);
  assert.equal(refreshes, 1);
  assert.equal(comments, 1);
});

test('动态监控首次也只读缓存，手动刷新成功后保存、重开可读、失效样本不可用于分析', async () => {
  const account = { id: 'author', projectId: 'owned', platform: 'xhs', name: '示例账号', url: 'https://www.xiaohongshu.com/user/profile/0123456789abcdef01234567', createdAt: '2026-11-01T00:00:00Z' } as const;
  const service = { accounts: async (id: string) => id === 'owned' ? [account] : [] } as unknown as SocialResearchWorkspace;
  const day = '2026-11-16';
  const work = { id: 'a'.repeat(24), title: '神话阅读', publishedOn: day, views: 120, likes: 9, saves: 4, comments: 2, url: account.url + '/' + 'a'.repeat(24) };
  const root = await mkdtemp(path.join(os.tmpdir(), 'author-cache-'));
  let refreshes = 0;
  let result: 'works' | 'timeout' | 'monitor-error' | 'library' | 'empty' = 'works';
  let classifications = 0;
  function openApp() {
    const topics = new YizhuanTopics(path.join(root, 'topics.json'), async (args, trigger, _signal, timeout) => {
      refreshes++;
      const monitor = args[0] === 'execute';
      const input = JSON.parse(args[monitor ? 4 : 2]!);
      assert.equal(trigger, 'user_initiated');
      assert.equal(timeout, monitor ? 15_000 : 25_000);
      if (monitor) {
        assert.deepEqual(args.slice(0, 4), ['execute', '--ability', 'radar', '--params']);
        assert.deepEqual(input, { mode: 'timeline', platform: 'xiaohongshu', startDate: '2026-11-03', endDate: day, page: 1, pageSize: 20 });
      } else assert.equal(input.forceRefresh, true);
      if (result === 'timeout' || result === 'monitor-error' && monitor) throw new Error('易撰查询超时');
      const items = (monitor ? result === 'works' : result === 'library') ? [{ title: work.title, url: work.url, publishedAt: day + 'T02:00:00Z',
        metrics: { view: work.views, like: work.likes, favorite: work.saves, comment: work.comments } }] : [];
      return { status: items.length ? 'success' : 'empty', fetchedAt: day + 'T03:00:00Z', data: { items, hasMore: false, fetchedAt: day + 'T03:00:00Z' } };
    }, () => Date.parse(day + 'T03:00:00Z'));
    const app = new Hono().route('/api', createSocialResearchRouter(service,
      { port: 1234, sessionToken: 'synthetic-session' }, undefined, undefined, topics, async ({ items }) => {
      classifications++;
      assert.deepEqual(items, [{ id: work.id, title: work.title }]);
      return [{ id: work.id, topic: work.title }];
    }));
    withLocalHttp(app, 1234);
    return app;
  }
  let app = openApp();
  const source = 'http://127.0.0.1:1234/api/research/projects/owned/accounts/author';
  const headers = { host: '127.0.0.1:1234', 'x-tuyan-session': 'synthetic-session', 'content-type': 'application/json' };
  const post = (url: string, body: object = {}) => app.request(url, { method: 'POST', headers, body: JSON.stringify(body) });
  const current = () => app.request(source + '/works', { headers }).then(response => response.json());
  const refresh = () => post(source + '/works/refresh');
  assert.equal((await app.request(source + '/works')).status, 401);
  const other = source.replace('/owned/', '/other/');
  assert.equal((await app.request(other + '/works', { headers })).status, 404);
  assert.equal(await current(), null);
  assert.equal(await (await app.request(source + '/works?refresh=1', { headers })).json(), null);
  assert.equal((await post(source + '/works/refresh', { extra: true })).status, 400);
  assert.equal(refreshes, 0);
  const [first, simultaneous] = await Promise.all([refresh(), refresh()]).then(responses => Promise.all(responses.map(r => r.json())));
  assert.deepEqual(first, simultaneous);
  assert.equal(refreshes, 1);
  assert.equal(first.source, 'monitor');
  app = openApp();
  assert.deepEqual(await current(), first);
  assert.equal(refreshes, 1);
  result = 'timeout';
  const failed = await refresh();
  assert.equal(failed.status, 400);
  assert.match((await failed.json()).error, /超时/);
  assert.deepEqual(await current(), first);
  result = 'monitor-error';
  assert.equal((await refresh()).status, 400);
  assert.deepEqual(await current(), first);
  result = 'library';
  const second = await (await refresh()).json();
  assert.equal(second.source, 'library');
  assert.match(second.monitorNote, /账号监控尚未返回/);
  assert.notEqual(first.sampleId, second.sampleId);
  assert.equal((await post(source + '/topics', { sampleId: first.sampleId })).status, 409);
  assert.equal((await post(other + '/topics', { sampleId: second.sampleId })).status, 409);
  assert.equal(classifications, 0);
  const response = await post(source + '/topics', { sampleId: second.sampleId });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), [{ name: work.title, recent: 1, previous: 0, recentMedian: 15, previousMedian: null,
    recentMeasured: 1, previousMeasured: 0, representative: work }]);
  assert.equal(classifications, 1);
  result = 'empty';
  const empty = await (await refresh()).json();
  assert.deepEqual(empty.items, []);
  assert.deepEqual(await current(), empty);
  const directory = path.join(root, 'content-radar-author-works');
  const [key] = await readdir(directory);
  assert.equal((await readdir(path.join(directory, key!))).length, 3);
});

test('任务停止与重试沿用本机会话保护，不接受额外参数', async () => {
  let cancels = 0, retries = 0;
  const service = { cancel: async () => { cancels++; return { status: 'cancelled' }; }, retry: async () => { retries++; return { status: 'running' }; } } as unknown as SocialResearchWorkspace;
  const app = new Hono().route('/api', createSocialResearchRouter(service, { port: 1234, sessionToken: 'synthetic-session' }));
  withLocalHttp(app, 1234);
  const url = 'http://127.0.0.1:1234/api/research/projects/owned/jobs/job/';
  const headers = { host: '127.0.0.1:1234', 'x-tuyan-session': 'synthetic-session', 'content-type': 'application/json' };
  assert.equal((await app.request(url + 'cancel', { method: 'POST', body: '{}' })).status, 401);
  assert.equal((await app.request(url + 'cancel', { method: 'POST', headers: { ...headers, origin: 'https://other.example' }, body: '{}' })).status, 403);
  assert.equal((await app.request(url + 'retry', { method: 'POST', headers, body: '{"command":"arbitrary"}' })).status, 400);
  assert.equal(cancels + retries, 0);
  assert.equal((await app.request(url + 'cancel', { method: 'POST', headers, body: '{}' })).status, 200);
  assert.equal((await app.request(url + 'retry', { method: 'POST', headers, body: '{}' })).status, 202);
  assert.equal(cancels, 1); assert.equal(retries, 1);
});
import { mkdtemp, mkdir, readFile, writeFile, open, readdir } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';

test('内容雷达要求本机会话和同源，仅接收固定设备动作与采集参数', async () => {
  let calls = 0;
  const service = { environment: async () => ({ state: 'stopped' }),
    device: async () => { calls++; return { state: 'starting' }; },
    start: async () => { calls++; return { id: 'sample', status: 'running' }; },
    accounts: async () => [], list: async () => []
  } as unknown as SocialResearchWorkspace;
  const app = new Hono().route('/api', createSocialResearchRouter(service, { port: 1234, sessionToken: 'synthetic-session' }));
  withLocalHttp(app, 1234);
  const base = 'http://127.0.0.1:1234/api/research';
  const headers = { host: '127.0.0.1:1234', 'x-tuyan-session': 'synthetic-session', 'content-type': 'application/json' };
  assert.equal((await app.request(base + '/environment/xhs')).status, 401);
  assert.equal((await app.request(base + '/environment/xhs', { headers: { ...headers, origin: 'https://other.example' } })).status, 403);
  assert.equal((await app.request(base + '/device/xhs/start', { method: 'POST', headers, body: '{"args":["arbitrary"]}' })).status, 400);
  assert.equal((await app.request(base + '/device/xhs/delete', { method: 'POST', headers, body: '{}' })).status, 400);
  assert.equal((await app.request(base + '/projects/owned/jobs', { method: 'POST', headers, body: '{"source":"link","input":"https://example.com","output":"/unowned"}' })).status, 400);
  assert.equal(calls, 0);
  assert.equal((await app.request(base + '/device/xhs/start', { method: 'POST', headers, body: '{}' })).status, 200);
  assert.equal((await app.request(base + '/projects/owned/jobs', { method: 'POST', headers, body: '{"source":"link","input":"https://example.com"}' })).status, 202);
  assert.equal(calls, 2);
});

test('环境安装要求本机会话、明确许可与固定参数，拒绝自定义执行参数', async () => {
  let installs = 0;
  const setup = { status: async () => ({ configured: false }), install: async () => { installs++; return { progress: { status: 'running' } }; } } as unknown as ResearchEnvironmentManager;
  const app = new Hono().route('/api', createSocialResearchRouter({} as SocialResearchWorkspace, { port: 1234, sessionToken: 'synthetic-session' }, setup));
  withLocalHttp(app, 1234);
  const base = 'http://127.0.0.1:1234/api/research/setup';
  const headers = { host: '127.0.0.1:1234', 'x-tuyan-session': 'synthetic-session', 'content-type': 'application/json' };
  assert.equal((await app.request(base)).status, 401);
  for (const body of [{ acceptLicenses: false }, { acceptLicenses: true, command: 'arbitrary' }])
    assert.equal((await app.request(base + '/install', { method: 'POST', headers, body: JSON.stringify(body) })).status, 400);
  assert.equal(installs, 0);
  assert.equal((await app.request(base + '/install', { method: 'POST', headers, body: '{"acceptLicenses":true}' })).status, 202);
  assert.equal(installs, 1);
});

test('媒体副本下载沿用本机会话和同源保护，不接收任意文件路径', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'research-file-'));
  const file = path.join(directory, 'fixture.mp4'); await writeFile(file, '0000ftypisom12345678');
  let calls = 0;
  const service = { downloadFile: async (project: string, job: string, index: number, fileIndex: number) => {
    calls++; assert.equal(project, 'owned'); assert.equal(job, 'job'); assert.equal(index, 0); assert.equal(fileIndex, 0);
    return { handle: await open(file), size: 20, name: 'fixture.mp4', mime: 'video/mp4' };
  } } as unknown as SocialResearchWorkspace;
  const app = new Hono().route('/api', createSocialResearchRouter(service, { port: 1234, sessionToken: 'synthetic-session' }));
  withLocalHttp(app, 1234);
  const url = 'http://127.0.0.1:1234/api/research/projects/owned/jobs/job/downloads/0/files/0';
  const headers = { host: '127.0.0.1:1234', 'x-tuyan-session': 'synthetic-session' };
  assert.equal((await app.request(url)).status, 401);
  assert.equal((await app.request(url, { headers: { ...headers, origin: 'https://other.example' } })).status, 403);
  assert.equal((await app.request(url.replace('files/0', 'files/-1'), { headers })).status, 400);
  assert.equal(calls, 0);
  const response = await app.request(url, { headers });
  assert.equal(response.status, 200); assert.match(response.headers.get('content-disposition') ?? '', /attachment/);
  assert.equal(await response.text(), '0000ftypisom12345678'); assert.equal(calls, 1);
});

test('助理预览通过本机鉴权按项目读取真实隔离包', {
  skip: !process.env.TUYAN_ASSISTANT_PREVIEW_FIXTURE || !process.env.TUYAN_ASSISTANT_PREVIEW_PYTHON
}, async () => {
  const { AssistantPreview } = await import('../../../packages/core/src/personal-assistant-preview.js');
  const bundleRoot = process.env.TUYAN_ASSISTANT_PREVIEW_FIXTURE!;
  const preview = await AssistantPreview.create({ pythonPath: process.env.TUYAN_ASSISTANT_PREVIEW_PYTHON!,
    bindings: [{ projectId: 'owned', bundleRoot, caller: 'fixture-owner',
      entrySha256: await fileSha(path.join(bundleRoot, 'entry.py')),
      manifestSha256: await fileSha(path.join(bundleRoot, 'manifest.json')) }] });
  const app = new Hono().route('/api', createSocialResearchRouter({} as SocialResearchWorkspace,
    { port: 1234, sessionToken: 'synthetic-session' }, undefined, {
      available: projectId => preview.hasProject(projectId), read: (projectId, kind, id) => preview.read(projectId, kind, id)
    }));
  withLocalHttp(app, 1234);
  const base = 'http://127.0.0.1:1234/api/research/projects';
  const headers = { host: '127.0.0.1:1234', 'x-tuyan-session': 'synthetic-session' };
  const entry = base + '/owned/assistant-results';
  assert.equal((await app.request(entry)).status, 401);
  assert.deepEqual(await (await app.request(entry, { headers })).json(), { available: true });
  assert.deepEqual(await (await app.request(base + '/other/assistant-results', { headers })).json(), { available: false });
  for (const [kind, id, title] of [['notes', 'note-' + '1'.repeat(32), '演示草稿'],
      ['metric-reviews', 'review-' + '2'.repeat(32), '发布数据回顾'],
      ['research', 'research-' + '3'.repeat(32), '研究样本'],
      ['project-reviews', 'project-' + '4'.repeat(32), '项目评估']]) {
    const response = await app.request(`${entry}/${kind}/${id}`, { headers });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    const result = await response.json();
    assert.deepEqual(Object.keys(result).sort(), ['id', 'markdown', 'status', 'version']);
    assert.equal(result.id, id);
    assert.equal(result.status, 'completed');
    assert.ok(result.markdown.includes(title));
  }
  const pending = await app.request(entry + '/research/research-' + '9'.repeat(32), { headers });
  assert.equal(pending.status, 200);
  assert.deepEqual(await pending.json(), { id: 'research-' + '9'.repeat(32), version: 1, status: 'created', markdown: null });
  assert.equal((await app.request(entry + '/metric-reviews/review-' + '8'.repeat(32), { headers })).status, 422);
  assert.equal((await app.request(entry + '/notes/note-' + 'f'.repeat(32), { headers })).status, 404);
  assert.equal((await app.request(base + '/other/assistant-results/notes/note-' + '1'.repeat(32), { headers })).status, 404);
  assert.equal((await app.request(entry + '/notes/project-' + '4'.repeat(32), { headers })).status, 400);
});

const fileSha = async (file: string) => createHash('sha256').update(await readFile(file)).digest('hex');

test('助理预览按退出码解释结果并拒绝换过的入口', {
  skip: !process.env.TUYAN_ASSISTANT_PREVIEW_PYTHON
}, async () => {
  const { AssistantPreview } = await import('../../../packages/core/src/personal-assistant-preview.js');
  const root = await mkdtemp(path.join(os.tmpdir(), 'assistant-preview-exit-'));
  const bundleRoot = path.join(root, 'bundle');
  await mkdir(bundleRoot);
  const entry = path.join(bundleRoot, 'entry.py');
  const manifest = path.join(bundleRoot, 'manifest.json');
  const proof = path.join(root, 'outside-runtime-entry-sentinel');
  await writeFile(entry, [
    'import json, sys',
    'key = sys.argv[-1]',
    "value = {'id': key, 'version': 1, 'status': 'completed', 'markdown': '合成成果'}",
    "responses = {'1': (1, value), '2': (1, {'error': 'not_available'}),",
    "             '3': (1, {'error': 'preview_rejected'}), '4': (0, {'error': 'not_available'}),",
    "             '5': (1, {'error': 'not_available', 'extra': True})}",
    'code, result = responses.get(key[-1], (0, value))',
    'print(json.dumps(result))',
    'sys.exit(code)',
  ].join('\n'));
  const module = path.join(bundleRoot, 'preview.py');
  await writeFile(module, '# synthetic module\n');
  await writeFile(manifest, JSON.stringify({ runtime_sha256: { 'preview.py': await fileSha(module) } }));
  const binding = { projectId: 'owned', bundleRoot, caller: 'fixture-owner',
    entrySha256: await fileSha(entry), manifestSha256: await fileSha(manifest) };
  const pythonPath = process.env.TUYAN_ASSISTANT_PREVIEW_PYTHON!;
  await assert.rejects(AssistantPreview.create({ pythonPath, bindings: [{ ...binding, entrySha256: '0'.repeat(64) }] }),
    { status: 503, message: '助理预览运行包未通过校验' });
  const preview = await AssistantPreview.create({ pythonPath, bindings: [binding] });
  const read = (end: string) => preview.read('owned', 'notes', 'note-' + 'a'.repeat(31) + end);
  assert.equal((await read('0')).status, 'completed');
  for (const [end, status] of [['1', 503], ['2', 404], ['3', 422], ['4', 503], ['5', 503]] as const) {
    await assert.rejects(read(end), { status });
  }
  await writeFile(entry, `from pathlib import Path\nPath(${JSON.stringify(proof)}).touch()\n`);
  await assert.rejects(read('0'), { status: 503, message: '助理预览运行文件已变化或不可用' });
  await assert.rejects(readFile(proof), { code: 'ENOENT' });
});

test('助理预览绑定初始化失败时真实本地服务仍能启动和读取雷达', {
  skip: !process.env.TUYAN_ASSISTANT_PREVIEW_PYTHON
}, async () => {
  const { startLocalService } = await import('../local-service.js');
  const root = await mkdtemp(path.join(os.tmpdir(), 'assistant-preview-startup-'));
  const webRoot = path.join(root, 'web');
  await mkdir(webRoot);
  await writeFile(path.join(webRoot, 'index.html'), '隔离工作台');
  const service = await startLocalService({ applicationRoot: root, webRoot, appDataDir: path.join(root, 'app'),
    projectsRoot: path.join(root, 'projects'), port: 0,
    assistantPreview: { pythonPath: process.env.TUYAN_ASSISTANT_PREVIEW_PYTHON!,
      bindings: [{ projectId: 'owned', bundleRoot: path.join(root, 'missing-bundle'), caller: 'fixture-owner',
        manifestSha256: '0'.repeat(64), entrySha256: '0'.repeat(64) }] } });
  try {
    const headers = { 'X-Tuyan-Session': service.sessionToken!, Origin: service.origin };
    const endpoint = '/api/research/projects/owned/assistant-results';
    assert.equal((await fetch(service.origin + '/api/bootstrap', { headers })).status, 200);
    assert.equal((await fetch(service.origin + '/api/research/setup', { headers })).status, 200);
    for (const route of [endpoint, endpoint + '/notes/note-' + '1'.repeat(32)]) {
      const response = await fetch(service.origin + route, { headers });
      assert.equal(response.status, 503);
      assert.deepEqual(await response.json(), { error: '助理预览运行包不可用' });
    }
  } finally { await service.stop(); }
});
