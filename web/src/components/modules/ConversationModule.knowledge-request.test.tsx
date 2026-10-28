import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { parseHTML } from 'linkedom';
import { ConversationModule } from './ConversationModule.js';
import { conversationApi } from '../../lib/conversation-api.js';
import { codexAccountApi } from '../../lib/codex-account-api.js';
import type { BootstrapState } from '../../shared/contracts.js';
import type { KnowledgeChatRequest } from '../../lib/knowledge-chat-request.js';

test('知识dock本人命令打开既有流程并保留草稿；粘贴与普通聊天走原发送', async () => {
  const original = { ...conversationApi }, originalAccount = { ...codexAccountApi };
  let starts = 0;
  const requests: KnowledgeChatRequest[] = [];
  conversationApi.preferences = async () => ({ pinnedThreads: [], collapsedCwds: [] });
  conversationApi.savePreferences = async value => value;
  conversationApi.skills = async cwd => ({ cwd, skills: [], errors: [] });
  conversationApi.clientState = async () => ({});
  conversationApi.saveClientState = async () => ({});
  conversationApi.list = async () => ({ threads: [], nextCursor: null });
  conversationApi.start = async () => { starts++; throw new Error('普通发送路径样例'); };
  codexAccountApi.subscribe = () => () => {};
  const window: any = parseHTML('<html><body></body></html>').window; window.document.oninput = null;
  Object.defineProperty(window, 'location', { configurable: true, value: { protocol: 'http:' } });
  Object.assign(globalThis, { React, window, document: window.document, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true, ResizeObserver: class { observe() {} disconnect() {} } });
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: window.navigator });
  const host = document.createElement('div'); document.body.append(host);
  const { createRoot } = await import('react-dom/client'); const root = createRoot(host);
  const bootstrap = { settings: { projectRoot: '/work' }, projects: [] } as unknown as BootstrapState;
  const render = async (scope?: 'knowledge') => act(async () => root.render(<ConversationModule key={scope ?? 'ordinary'} bootstrap={bootstrap} selectedProjectId="" embedded draftScope={scope} onKnowledgeRequest={request => { requests.push(request); }} />));
  const type = async (value: string) => act(async () => { const input = host.querySelector<HTMLTextAreaElement>('.conversation__composer textarea')!; Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!.call(input, value); input.dispatchEvent(new window.Event('input', { bubbles: true })); });
  const send = async () => act(async () => host.querySelector<HTMLButtonElement>('.conversation__send')!.click());
  try {
    await render('knowledge'); await type('请维护项目总览'); await send();
    assert.deepEqual(requests, [{ kind: 'profile', text: '请维护项目总览', cwd: '/work' }]); assert.equal(starts, 0);
    assert.equal(host.querySelector<HTMLTextAreaElement>('textarea')!.value, '请维护项目总览');
    const paste = new window.Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(paste, 'clipboardData', { value: { files: [], items: [], getData: () => '发现知识资料' } });
    await act(async () => host.querySelector('textarea')!.dispatchEvent(paste)); await type('发现知识资料'); await send();
    assert.equal(requests.length, 1); assert.equal(starts, 1);
    await render(); await type('维护项目总览'); await send();
    assert.equal(requests.length, 1); assert.equal(starts, 2);
  } finally { await act(async () => root.unmount()); Object.assign(conversationApi, original); Object.assign(codexAccountApi, originalAccount); host.remove(); }
});
