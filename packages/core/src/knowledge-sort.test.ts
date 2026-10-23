import test from 'node:test';
import assert from 'node:assert/strict';
import { sortKnowledgeEntries } from './knowledge-sort.js';

test('目录优先，章节按自然数字排序，保留原始输入', () => {
  const entries = ['26', '8', '12', '2'].map(n => ({ path: n + '.md', name: n + '.md', type: 'file' as const }));
  const before = entries.map(item => item.path);
  const sorted = sortKnowledgeEntries([...entries, { path: '目录', name: '目录', type: 'directory' }]);
  assert.deepEqual(sorted.map(item => item.name), ['目录', '2.md', '8.md', '12.md', '26.md']);
  assert.deepEqual(entries.map(item => item.path), before);
});

test('最近修改只改变文稿顺序，日期缺失或无效时稳定回落到名称', () => {
  const entries = [
    { path: '2.md', name: '2.md', type: 'file' as const, modifiedAt: '2026-10-20T00:00:00Z' },
    { path: '8.md', name: '8.md', type: 'file' as const, modifiedAt: '2026-10-23T00:00:00Z' },
    { path: '1.md', name: '1.md', type: 'file' as const, modifiedAt: 'invalid' },
    { path: '3.md', name: '3.md', type: 'file' as const },
    { path: '资料', name: '资料', type: 'directory' as const },
  ];
  assert.deepEqual(sortKnowledgeEntries(entries, 'modified').map(item => item.name), ['资料', '8.md', '2.md', '1.md', '3.md']);
  assert.deepEqual(sortKnowledgeEntries([]), []);
});
