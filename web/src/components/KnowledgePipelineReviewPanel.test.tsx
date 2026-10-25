import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { parseHTML } from 'linkedom';
import { KnowledgePipelineReviewPanel } from './KnowledgePipelineReviewPanel.js';
import { knowledgeApi } from '../lib/knowledge-api.js';
import type { PipelineReview, PipelineReviewHandoff } from '@core/echo-pipeline-review.js';

test('真实组件由本人点击交接三类结果，载入预览不写知识库、不自动保存项目', async () => {
  const original = { ...knowledgeApi }, { window } = parseHTML('<html><body></body></html>');
  Object.defineProperty(window, 'location', { configurable: true, value: { protocol: 'http:' } });
  Object.assign(globalThis, { window, document: window.document, React, HTMLElement: window.HTMLElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: window.navigator });
  const { createRoot } = await import('react-dom/client'), host = document.createElement('div'); document.body.append(host); const root = createRoot(host);
  const source = { threadId: 'thread', turnId: 'turn', itemId: 'item' }; let writes = 0, handed: PipelineReviewHandoff | null = null;
  knowledgeApi.pipelineDraft = async id => { writes++; assert.equal(id, 'server-review'); return next; };
  knowledgeApi.confirmSave = async () => assert.fail('此审阅组件不能执行知识写入确认');
  let next: PipelineReviewHandoff = { kind: 'topic', path: '选题库/页.md', requestId: 'server-review' };
  async function ready(fn: () => boolean) { for (let i = 0; i < 60; i++) { if (fn()) return; await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); }); } assert.fail(host.textContent ?? ''); }
  try {
    for (const kind of ['topic', 'knowledge', 'artifact'] as const) {
      handed = null; const before = writes;
      const review: PipelineReview = { id: 'server-review', source, projectId: 'project', command: kind === 'topic' ? 'topic-flow' : kind === 'knowledge' ? 'content-draft' : 'usage-artifacts', state: 'preview', createdAt: Date.now(), sources: [], documents: kind === 'topic' ? [] : [{ kind, markdown: '# 真实完整稿\n正文', layer: kind === 'knowledge' ? 'topic' : 'project', onlyCreate: true, suggestedRelativePath: '分享/草稿/稿件.md' }], ...(kind === 'topic' ? { transition: { path: '选题库/页.md', old_status: 'candidate', new_status: 'selected', applied: false as const, sourceSha256: 'a'.repeat(64), afterContent: '# 选题新文稿' } } : {}) };
      knowledgeApi.pipelinePreview = async input => { assert.deepEqual(input, { ...source, itemId: kind }); return review; };
      next = kind === 'topic' ? { kind, path: '选题库/页.md', requestId: review.id } : { kind, requestId: review.id, projectId: 'project', contentId: 'draft', createdAt: Date.now(), suggestedDirectory: '分享/草稿', suggestedName: '稿件.md', directorySuggestion: '新建记录' };
      await act(async () => root.render(<KnowledgePipelineReviewPanel source={{ ...source, itemId: kind }} onClose={() => {}} onHandoff={value => { handed = value; }} />));
      await ready(() => !!host.querySelector('pre') && !host.querySelector('button.primary-button:disabled'));
      assert.equal(writes, before); assert.equal(handed, null); assert.ok(host.textContent?.includes(kind === 'topic' ? '选题新文稿' : '真实完整稿'));
      await act(async () => (host.querySelector('button.primary-button') as HTMLButtonElement).click()); await ready(() => handed !== null);
      assert.deepEqual(handed, next); assert.equal(writes, before + 1);
    }
  } finally { await act(async () => root.unmount()); Object.assign(knowledgeApi, original); }
});
