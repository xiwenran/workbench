import test from 'node:test';
import assert from 'node:assert/strict';
import { createBrowserAutomationRouter } from './browser-automation.js';
import type { BrowserAutomationStatus } from '../../../packages/core/src/browser-automation-types.js';

test('浏览器连接仅本机会话可变更，拒绝未知字段且不回显内部异常', async () => {
  const status: BrowserAutomationStatus = { available: true, enabled: false, state: 'off', version: '0.0.84', occupied: false, message: '未连接' };
  let writes = 0;
  const app = createBrowserAutomationRouter({ status: async () => status, configure: async () => { writes++; return status; }, control: async () => { writes++; throw new Error('internal detail'); } }, { port: 4321, sessionToken: 'test-session' });
  const url = 'http://localhost:4321/browser-automation';
  const headers = { host: 'localhost:4321', 'x-tuyan-session': 'test-session', 'content-type': 'application/json' };
  assert.equal((await app.request(`${url}/status`, { headers })).status, 200);
  assert.equal((await app.request(`${url}/control`, { method: 'POST', headers: { ...headers, origin: 'https://other.test' }, body: '{"action":"connect"}' })).status, 403);
  assert.equal((await app.request(`${url}/control`, { method: 'POST', headers: { host: headers.host }, body: '{"action":"connect"}' })).status, 401);
  for (const body of [{ enabled: true, command: 'anything' }, { enabled: true, profileDirectory: '../other' }, { enabled: true, profileDirectory: 'Profile 0' }, null]) {
    assert.equal((await app.request(`${url}/config`, { method: 'PUT', headers, body: JSON.stringify(body) })).status, 400);
  }
  assert.equal(writes, 0);
  assert.equal((await app.request(`${url}/config`, { method: 'PUT', headers, body: '{"enabled":true,"profileDirectory":"Profile 1"}' })).status, 200);
  const failed = await app.request(`${url}/control`, { method: 'POST', headers, body: '{"action":"connect"}' });
  assert.equal(failed.status, 409); assert.doesNotMatch(await failed.text(), /internal detail/);
});
