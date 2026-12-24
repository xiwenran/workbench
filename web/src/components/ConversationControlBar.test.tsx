import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import { parseHTML } from 'linkedom';
import { ConversationControlBar } from './ConversationControlBar.js';
import { codexAccountApi } from '../lib/codex-account-api.js';
import { conversationApi } from '../lib/conversation-api.js';
import type { ConversationControls } from '../lib/conversation-controls.js';

test('账号连接后的模型使用实时目录，不被服务启动空快照覆盖', async context => {
  const { window } = parseHTML('<html><body><div id="root"></div></body></html>');
  Object.defineProperty(window, 'location', { configurable: true, value: { protocol: 'http:' } });
  Object.defineProperty(window, 'innerWidth', { value: 1280 });
  Object.defineProperty(window, 'innerHeight', { value: 800 });
  Object.assign(globalThis, { React, window, document: window.document, HTMLElement: window.HTMLElement, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: window.navigator });
  let receive: Parameters<typeof codexAccountApi.subscribe>[0] | undefined;
  const initial = { engine: { available: true }, state: 'loading', models: [], rateLimits: [] } as any;
  context.mock.method(codexAccountApi, 'status', async () => initial);
  context.mock.method(codexAccountApi, 'subscribe', (callback: typeof receive) => { receive = callback; return () => {}; });
  context.mock.method(conversationApi, 'modes', async () => ({ data: [] }));
  context.mock.method(conversationApi, 'native', async () => ({ data: [] }));
  context.mock.method(conversationApi, 'approvalRequirements', async () => ({ allowedApprovalPolicies: [], allowedApprovalsReviewers: [] }));
  const host = document.getElementById('root')!;
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(host);
  let controls: ConversationControls = {};
  const render = () => root.render(
    <ConversationControlBar
      value={controls}
      onChange={next => { controls = next; render(); }}
      busy={false}
      locked={false}
      runtime={{ threadId: '' } as any}
      onCompact={() => {}}
      onManage={() => {}}
    />,
  );
  try {
    await act(async () => render());
    assert.match(host.textContent!, /选择模型/);
    await act(async () => receive?.({
      ...initial,
      state: 'ready',
      preference: { model: 'live-model', effort: 'medium' },
      models: [{ model: 'live-model', displayName: '实时模型', defaultReasoningEffort: 'medium', supportedReasoningEfforts: ['medium', 'high'] }],
    }));
    assert.match(host.textContent!, /实时模型/);
    assert.equal(host.querySelector<HTMLButtonElement>('[aria-label="会话模型"]')!.disabled, false);
    assert.equal(host.querySelector('[aria-label="会话 AI 服务"]'), null);
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="会话模型"]')!.click());
    await act(async () => [...document.querySelectorAll<HTMLButtonElement>('.conversation__efforts button')].find(button => button.textContent === '深入')!.click());
    assert.equal(controls.effort, 'high');
    assert.equal(document.querySelector('.workbench-choice'), null);
  } finally {
    await act(async () => root.unmount());
  }
});

test('本机 CLI 模式下底部控制栏联动执行模式并替换选择模型为 AI 引擎选择器', async context => {
  const { window } = parseHTML('<html><body><div id="root"></div></body></html>');
  Object.defineProperty(window, 'location', { configurable: true, value: { protocol: 'http:' } });
  Object.defineProperty(window, 'innerWidth', { value: 1280 });
  Object.defineProperty(window, 'innerHeight', { value: 800 });
  Object.assign(globalThis, { React, window, document: window.document, HTMLElement: window.HTMLElement, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: window.navigator });
  context.mock.method(codexAccountApi, 'status', async () => ({ engine: { available: false }, state: 'idle', models: [], rateLimits: [] } as any));
  context.mock.method(codexAccountApi, 'subscribe', () => () => {});
  context.mock.method(conversationApi, 'modes', async () => ({ data: [] }));
  context.mock.method(conversationApi, 'native', async () => ({ data: [] }));
  context.mock.method(conversationApi, 'approvalRequirements', async () => ({ allowedApprovalPolicies: [], allowedApprovalsReviewers: [] }));

  const host = document.getElementById('root')!;
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(host);
  const selectedClis: string[] = [];
  const selectedModes: string[] = [];
  let refreshCount = 0;

  try {
    await act(async () => root.render(
      <ConversationControlBar
        value={{}}
        onChange={() => {}}
        busy={false}
        locked={false}
        runtime={{ threadId: '' } as any}
        onCompact={() => {}}
        onManage={() => {}}
        localCli={{
          snapshot: {
            ok: true,
            activeCli: 'codex',
            executionMode: 'auto',
            clients: [
              { id: 'codex', label: 'Codex', status: 'ready', version: '0.99.0', loginCommand: 'codex login' },
              { id: 'agy', label: 'Antigravity (AGY)', status: 'needs_login', version: '1.2.0', loginCommand: 'agy login' },
              { id: 'grok', label: 'Grok', status: 'not_installed', version: null, loginCommand: 'grok login' },
            ],
          },
          refreshing: false,
          onSelectCli: cli => selectedClis.push(cli),
          onSelectMode: mode => selectedModes.push(mode),
          onRefresh: () => { refreshCount += 1; },
        }}
      />,
    ));

    const modeTrigger = host.querySelector<HTMLButtonElement>('button[aria-label="执行模式"]')!;
    assert.ok(modeTrigger);
    assert.match(modeTrigger.textContent ?? '', /工作区自动执行/);
    await act(async () => modeTrigger.click());
    const planOption = [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')].find(btn => btn.textContent?.includes('只读规划'));
    assert.ok(planOption);
    await act(async () => planOption.click());
    assert.deepEqual(selectedModes, ['plan']);

    assert.equal(host.querySelector('button[aria-label="会话模型"]'), null);
    const cliTrigger = host.querySelector<HTMLButtonElement>('button[aria-label="AI 引擎"]')!;
    assert.ok(cliTrigger);
    assert.equal(cliTrigger.disabled, false);
    assert.match(cliTrigger.textContent ?? '', /Codex/);
    await act(async () => cliTrigger.click());
    const agyOption = [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')].find(btn => btn.textContent?.includes('Antigravity (AGY)'));
    assert.ok(agyOption);
    await act(async () => agyOption.click());
    assert.deepEqual(selectedClis, ['agy']);

    await act(async () => cliTrigger.click());
    const refreshBtn = [...document.querySelectorAll<HTMLButtonElement>('.local-cli-select-footer button')].find(btn => btn.textContent === '重新检查状态');
    assert.ok(refreshBtn);
    await act(async () => refreshBtn.click());
    assert.equal(refreshCount, 1);
  } finally {
    await act(async () => root.unmount());
  }
});
