import assert from 'node:assert/strict';
import test from 'node:test';
import { wechatChatImportApi } from './wechat-chat-import-api.js';

test('微信接收设置经桌面确认，取消后读回原状态', async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const originalFetch = globalThis.fetch;
  const calls: unknown[] = [];
  const status = { supported:true, enabled:false, inbox:'', tasks:[] };
  Object.defineProperty(globalThis, 'window', { configurable:true, value:{ __TAURI_INTERNALS__:{ invoke:async (command: string, args: unknown) => { calls.push([command,args]); return null; } } } });
  globalThis.fetch = async (url) => { assert.equal(url, '/api/wechat-chat-import/status'); return Response.json(status); };
  try {
    await assert.rejects(wechatChatImportApi.configure(true, false), /请先确认/);
    assert.equal(calls.length, 0);
    assert.deepEqual(await wechatChatImportApi.configure(true, true), status);
    assert.deepEqual(calls, [['workbench_configure_wechat_receiver', {enabled:true}]]);
  } finally {
    globalThis.fetch = originalFetch;
    if (previous) Object.defineProperty(globalThis, 'window', previous);
    else Reflect.deleteProperty(globalThis, 'window');
  }
});
