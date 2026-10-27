import test from 'node:test';
import assert from 'node:assert/strict';
import { createPublishingAssistanceRouter } from './publishing-assistance.js';
import type { PublishingAssistanceService } from '../../../packages/core/src/publishing-assistance.js';

test('确认路由拒绝缺失确认、额外字段、跨来源与缺失本机会话', async () => {
  let applied = 0, dismissed = 0;
  const service = { list: async () => ({ proposals: [] }), applySettingsSuggestion: async () => { applied++; return { proposals: [] }; }, dismiss: async () => { dismissed++; return { proposals: [] }; } } as unknown as PublishingAssistanceService;
  const app = createPublishingAssistanceRouter(service, { port: 4321, sessionToken: 'test-session' });
  const headers = { host: 'localhost:4321', 'x-tuyan-session': 'test-session', 'content-type': 'application/json' };
  const url = 'http://localhost:4321/publishing-assistance/projects/p/proposals/id/apply';
  for (const body of [{ digest: 'a'.repeat(64) }, { digest: 'a'.repeat(64), confirmed: false }, { digest: 'a'.repeat(64), confirmed: true, patch: {} }]) assert.equal((await app.request(url, { method: 'POST', headers, body: JSON.stringify(body) })).status, 400);
  const body = JSON.stringify({ digest: 'a'.repeat(64), confirmed: true });
  assert.equal((await app.request(url, { method: 'POST', headers: { ...headers, origin: 'https://evil.test' }, body })).status, 403);
  assert.equal((await app.request(url, { method: 'POST', headers: { host: 'localhost:4321' }, body })).status, 401);
  assert.equal(applied, 0);
  assert.equal((await app.request(url, { method: 'POST', headers, body })).status, 200); assert.equal(applied, 1);
  const dismissUrl = url.replace('/apply', '/dismiss');
  for (const value of [{ digest: 'a'.repeat(64) }, { digest: 'a'.repeat(64), confirmed: false }, { digest: 'a'.repeat(64), confirmed: true, patch: {} }]) assert.equal((await app.request(dismissUrl, { method: 'POST', headers, body: JSON.stringify(value) })).status, 400);
  assert.equal((await app.request(dismissUrl, { method: 'POST', headers: { ...headers, origin: 'https://evil.test' }, body })).status, 403);
  assert.equal(dismissed, 0);
  assert.equal((await app.request(dismissUrl, { method: 'POST', headers, body })).status, 200); assert.equal(dismissed, 1);
  assert.equal((await app.request('http://localhost:4321/publishing-assistance/projects/p/suggest', { method: 'POST', headers, body: '{}' })).status, 404);
});
