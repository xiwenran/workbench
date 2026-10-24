import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import { parseHTML } from 'linkedom';
import { EchoMaintenanceSourcePanel, type EchoMaintenanceApi } from './EchoMaintenanceSourcePanel.js';

test('来源设置只读手动操作，读取不发送会话，断开后清除编辑建议', async () => {
  const { window } = parseHTML('<html><body></body></html>');
  Object.defineProperty(window, 'location', { configurable: true, value: { protocol: 'http:' } });
  window.document.oninput = null;
  globalThis.window = window as typeof globalThis.window; globalThis.document = window.document;
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: window.navigator });
  globalThis.HTMLElement = window.HTMLElement; globalThis.HTMLInputElement = window.HTMLInputElement; globalThis.HTMLTextAreaElement = window.HTMLTextAreaElement;
  globalThis.Event = window.Event; globalThis.MouseEvent = window.MouseEvent; globalThis.Node = window.Node; globalThis.React = React;
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { configurable: true, value: true });
  const host = window.document.createElement('div'); window.document.body.append(host);
  const { createRoot } = await import('react-dom/client'); const root = createRoot(host);
  const calls: string[] = [];
  const api: EchoMaintenanceApi = {
    status: async () => ({ configured: true, root: '/fixture/source', reason: '已连接' }),
    setRoot: async input => { calls.push('set'); return { configured: true, root: input.root, reason: '已连接' }; },
    disconnect: async () => { calls.push('disconnect'); return { configured: false, root: null, reason: '尚未连接' }; },
    context: async input => { calls.push('context'); return { root: '/fixture/source', sourceFile: input.sourceFile, sha256: 'a'.repeat(64), content: '# 真实来源' }; },
    prepare: async () => { throw new Error('未明确预览时不得准备'); },
    reconcile: async () => { throw new Error('无候选时不得核对'); }
  };
  const button = (text: string) => [...host.querySelectorAll('button')].find(node => node.textContent === text)!;
  try {
    await act(async () => root.render(<EchoMaintenanceSourcePanel api={api} onProjectHandoff={() => { calls.push('handoff'); }} />));
    assert.deepEqual(calls, []);
    await act(async () => button('读取来源当前版本').click());
    assert.deepEqual(calls, ['context']); assert.equal((host.querySelector('textarea') as HTMLTextAreaElement).defaultValue, '# 真实来源');
    assert.equal(button('在已有来源项目会话中审阅'), undefined);
    await act(async () => button('断开来源').click());
    assert.deepEqual(calls, ['context', 'disconnect']); assert.equal(host.querySelector('textarea'), null); assert.match(host.textContent!, /尚未连接/);
  } finally { await act(async () => root.unmount()); }
});
