import test from 'node:test';
import assert from 'node:assert/strict';
import { beforeKnowledgeConnectionChange, registerKnowledgeConnectionGuard } from './knowledge-connection-guard.js';

test('知识库切换先等待已注册草稿保存，失败时不进入后续切换', async () => {
  const events: string[] = []; let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const remove = registerKnowledgeConnectionGuard(async () => { events.push('saving'); await pending; events.push('saved'); });
  try {
    const changing = beforeKnowledgeConnectionChange().then(() => { events.push('switch'); });
    await Promise.resolve(); assert.deepEqual(events, ['saving']); release(); await changing;
    assert.deepEqual(events, ['saving', 'saved', 'switch']);
  } finally { remove(); }
  const removeFailure = registerKnowledgeConnectionGuard(async () => { throw new Error('草稿未保存'); });
  try { await assert.rejects(beforeKnowledgeConnectionChange(), /草稿未保存/); }
  finally { removeFailure(); }
  await beforeKnowledgeConnectionChange();
});
