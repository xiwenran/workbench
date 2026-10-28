import test from 'node:test';
import assert from 'node:assert/strict';
import type { WechatChatImportService } from '../../../packages/core/src/wechat-chat-import-service.js';
import { createWechatChatImportRouter } from './wechat-chat-import.js';

test('微信导入设置保持本机会话鉴权并拒绝异常参数', async () => {
  const calls: unknown[] = [];
  const status = { supported: true, enabled: false, inbox: '/test/inbox', tasks: [] };
  const service = { status: async () => status, configure: async (enabled: boolean, consent: boolean) => { calls.push({ enabled, consent }); return { ...status, enabled }; },
    retry: async () => status, acknowledge: async () => status } as unknown as WechatChatImportService;
  const app = createWechatChatImportRouter(service, { port: 3722, sessionToken: 'local-test-session' });
  const base = 'http://127.0.0.1:3722/wechat-chat-import/';
  const headers = { host: '127.0.0.1:3722', 'x-tuyan-session': 'local-test-session', 'content-type': 'application/json' };
  assert.equal((await app.request(base + 'status', { headers: { host: headers.host } })).status, 401);
  assert.equal((await app.request(base + 'status', { headers: { ...headers, origin: 'https://outside.invalid' } })).status, 403);
  assert.equal((await app.request(base + 'configure', { method: 'POST', headers, body: JSON.stringify({ enabled: true, consent: true, inbox: '/another' }) })).status, 400);
  assert.deepEqual(calls, []);
  assert.equal((await app.request(base + 'configure', { method: 'POST', headers, body: JSON.stringify({ enabled: true, consent: true }) })).status, 200);
  assert.deepEqual(calls, [{ enabled: true, consent: true }]);
});
