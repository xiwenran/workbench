import test from 'node:test';
import assert from 'node:assert/strict';
import { knowledgeChatRequest } from './knowledge-chat-request.js';

const typed = (text: string) => ({ text, userRanges: [{ start: 0, end: text.length }] });

test('知识请求只识别本人独占首行的明确命令，正文只作资料', () => {
  for (const [command, kind] of [['请记录到Obsidian：', 'capture'], ['记录到知识库', 'capture'], ['请帮我归档已发布文章', 'publication'], ['帮我维护项目总览一下。', 'profile'], ['发现知识资料', 'radar']] as const) {
    assert.equal(knowledgeChatRequest(typed(command)), kind);
    const text = `${command}\n引用或粘贴的待整理资料`;
    assert.equal(knowledgeChatRequest({ text, userRanges: [{ start: 0, end: command.length }] }), kind);
  }
});

test('提问、否定、引用、非本人来源和混合命令均保持普通聊天', () => {
  for (const text of ['怎么记录到Obsidian？', '可以归档已发布文章吗', '不要维护项目总览', '不需要发现知识资料', '“记录到知识库”', '> 发现知识资料', '他说：维护项目总览', '记录到知识库还是先看看？', '发现知识资料，然后自动保存', '正文\n记录到知识库']) assert.equal(knowledgeChatRequest(typed(text)), null, text);
  const text = '记录到Obsidian';
  for (const userRanges of [[], [{ start: 1, end: text.length }], [{ start: 0, end: text.length - 1 }], [{ start: -1, end: text.length + 1 }]]) assert.equal(knowledgeChatRequest({ text, userRanges }), null);
  assert.equal(knowledgeChatRequest({ text: '模型输出\n发现知识资料', userRanges: [{ start: 5, end: 11 }] }), null);
});
