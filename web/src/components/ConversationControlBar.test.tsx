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

test('本机 CLI 模式下底部控制栏沿用原官方 CLI 权限并支持切换具体模型与思考等级，不渲染空壳圆环与语音按钮', async context => {
  const { window } = parseHTML('<html><body><div id="root"></div></body></html>');
  Object.defineProperty(window, 'location', { configurable: true, value: { protocol: 'http:' } });
  Object.defineProperty(window, 'innerWidth', { value: 1280 });
  Object.defineProperty(window, 'innerHeight', { value: 800 });
  Object.assign(globalThis, { React, window, document: window.document, HTMLElement: window.HTMLElement, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: window.navigator });
  let accountPollCount = 0;
  context.mock.method(codexAccountApi, 'status', async () => {
    accountPollCount += 1;
    return { engine: { available: false }, state: 'idle', models: [], rateLimits: [] } as any;
  });

  const host = document.getElementById('root')!;
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(host);
  let controls: ConversationControls = {};
  let refreshCount = 0;

  const render = () => root.render(
    <ConversationControlBar
      value={controls}
      onChange={next => { controls = next; render(); }}
      busy={false}
      locked={false}
      runtime={{ threadId: '' } as any}
      onCompact={() => {}}
      onManage={() => {}}
      localCli={{
        snapshot: {
          ok: true,
          activeCli: 'codex',
          clients: [
            {
              id: 'codex',
              label: 'Codex',
              status: 'ready',
              version: '0.177.3',
              loginCommand: 'codex login',
              defaultModel: 'gpt-6.2-sol',
              models: [
                { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', defaultEffort: 'medium', efforts: ['low', 'medium', 'high', 'xhigh'] },
                { id: 'gpt-5.4', label: 'GPT-5.4', defaultEffort: 'medium', efforts: ['low', 'medium', 'high'] },
              ],
              permissionModes: [
                { id: '', label: '跟随 CLI 默认权限', description: '沿用本机 config.toml' },
                { id: 'read-only', label: 'read-only（只读沙箱）', description: 'Codex 原生只读沙箱' },
                { id: 'approve-for-me', label: 'approve-for-me（自动审批）', description: 'Codex 原生自动审批' },
              ],
            },
          ],
        },
        refreshing: false,
        onRefresh: () => { refreshCount += 1; },
      }}
    />,
  );

  try {
    await act(async () => render());

    assert.equal(accountPollCount, 0, '本机 CLI 模式下不应轮询旧 /api/codex/account/status');
    assert.equal(host.querySelector('summary[aria-label="额度与上下文"]'), null);
    assert.equal(host.querySelector('button[aria-label="计划模式"]'), null);

    const permTrigger = host.querySelector<HTMLButtonElement>('button[aria-label="CLI 权限"]')!;
    assert.ok(permTrigger);
    assert.match(permTrigger.textContent ?? '', /跟随 CLI 默认权限/);
    await act(async () => permTrigger.click());
    const readOnlyOption = [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')].find(btn => btn.textContent?.includes('read-only'));
    assert.ok(readOnlyOption);
    await act(async () => readOnlyOption.click());
    assert.equal(controls.permissionMode, 'read-only');

    const modelTrigger = host.querySelector<HTMLButtonElement>('button[aria-label="会话模型"]')!;
    assert.ok(modelTrigger);
    assert.equal(modelTrigger.disabled, false);
    assert.match(modelTrigger.textContent ?? '', /GPT-6\.2 Sol/);
    await act(async () => modelTrigger.click());
    const options = [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')];
    assert.equal(options.length, 2, '默认模型不应在选项列表中重复出现两次');
    assert.match(options[0].textContent ?? '', /GPT-6\.2 Sol（默认）/);
    const modelOption = options.find(btn => btn.textContent?.includes('GPT-5.4'));
    assert.ok(modelOption);
    await act(async () => modelOption.click());
    assert.equal(controls.model, 'gpt-5.4');

    await act(async () => modelTrigger.click());
    const highEffortBtn = [...document.querySelectorAll<HTMLButtonElement>('.conversation__efforts button')].find(btn => btn.textContent === '深入');
    assert.ok(highEffortBtn);
    await act(async () => highEffortBtn.click());
    assert.equal(controls.effort, 'high');

    await act(async () => modelTrigger.click());
    const refreshBtn = [...document.querySelectorAll<HTMLButtonElement>('.local-cli-select-footer button')].find(btn => btn.textContent === '重新检查模型列表');
    assert.ok(refreshBtn);
    await act(async () => refreshBtn.click());
    assert.equal(refreshCount, 1);
  } finally {
    await act(async () => root.unmount());
  }
});
