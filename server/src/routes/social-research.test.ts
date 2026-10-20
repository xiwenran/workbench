import test from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { createSocialResearchRouter } from './social-research.js';
import type { SocialResearchWorkspace } from '../../../packages/core/src/social-research/workspace.js';

test('内容雷达要求本机会话和同源，仅接收固定设备动作与采集参数', async () => {
  let calls = 0;
  const service = { environment: async () => ({ state: 'stopped' }),
    device: async () => { calls++; return { state: 'starting' }; },
    start: async () => { calls++; return { id: 'sample', status: 'running' }; },
    accounts: async () => [], list: async () => []
  } as unknown as SocialResearchWorkspace;
  const app = new Hono().route('/api', createSocialResearchRouter(service, { port: 1234, sessionToken: 'synthetic-session' }));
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
