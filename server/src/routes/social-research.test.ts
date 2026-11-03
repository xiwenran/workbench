import { withLocalHttp } from "../test-http.js";
import test from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { createSocialResearchRouter } from './social-research.js';
import type { SocialResearchWorkspace } from '../../../packages/core/src/social-research/workspace.js';
import type { ResearchEnvironmentManager } from '../../../packages/core/src/social-research/environment.js';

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
import { mkdtemp, writeFile, open } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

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
