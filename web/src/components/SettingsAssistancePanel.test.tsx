import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { parseHTML } from 'linkedom';
import { SettingsAssistancePanel } from './SettingsAssistancePanel.js';
import { assistanceApi, type AssistanceProposal } from '../lib/publishing-assistance-api.js';

const proposal: AssistanceProposal = { id: 'proposal1', kind: 'settings', target: 'rongjing', value: { cache: { retentionDays: 7 } }, digest: 'a'.repeat(64), createdAt: '2026-10-27T00:00:00Z' };
function setup() {
  const { window } = parseHTML('<html><body><div id="root"></div></body></html>');
  Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement, Node: window.Node, React, IS_REACT_ACT_ENVIRONMENT: true });
  const root = createRoot(document.getElementById('root')!);
  const button = (label: string) => { const value = [...document.querySelectorAll('button')].find(value => value.textContent === label); assert.ok(value, label); return value; };
  return { root, button };
}
test('AI设置候选显示不自动应用，取消确认零写入，明确确认才保存原摘要', async () => {
  const original = { ...assistanceApi }, { root, button } = setup(); let calls = 0, applied = 0;
  assistanceApi.read = async () => ({ proposals: [proposal] });
  assistanceApi.applySettings = async (projectId, id, digest) => { assert.equal(projectId, 'p1'); assert.equal(id, proposal.id); assert.equal(digest, proposal.digest); calls++; return { proposals: [{ ...proposal, applied: true }] }; };
  try {
    await act(async () => root.render(<SettingsAssistancePanel projectId="p1" onApplied={() => applied++} />)); assert.equal(calls, 0);
    await act(async () => button('核对并保存所列设置').click()); assert.equal(calls, 0);
    await act(async () => button('返回检查').click()); assert.equal(calls, 0);
    await act(async () => button('核对并保存所列设置').click());
    await act(async () => button('确认保存').click()); assert.equal(calls, 1); assert.equal(applied, 1);
  } finally { await act(async () => root.unmount()); Object.assign(assistanceApi, original); }
});
test('切换项目清除旧设置候选与确认，迟到回包不能跨项目显示', async () => {
  const original = { ...assistanceApi }, { root } = setup(); let resolve!: (value: { proposals: AssistanceProposal[] }) => void;
  assistanceApi.read = async id => id === 'p1' ? await new Promise(r => { resolve = r; }) : { proposals: [] };
  try {
    await act(async () => root.render(<SettingsAssistancePanel projectId="p1" onApplied={() => {}} />));
    await act(async () => root.render(<SettingsAssistancePanel projectId="p2" onApplied={() => {}} />));
    await act(async () => resolve({ proposals: [proposal] }));
    assert.equal(document.body.textContent?.includes('融景设置建议'), false); assert.equal(document.querySelector('[role="dialog"]'), null);
  } finally { await act(async () => root.unmount()); Object.assign(assistanceApi, original); }
});
