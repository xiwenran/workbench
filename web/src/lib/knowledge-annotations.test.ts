import { test } from 'node:test';
import assert from 'node:assert/strict';
import { annotationRange } from './knowledge-annotations.js';
test('标注只重连到上下文一致的唯一原文', () => {
  const item = { text: '重点', start: 1, end: 3, prefix: '甲', suffix: '乙' };
  assert.deepEqual(annotationRange('甲重点乙', item), { start: 1, end: 3 });
  assert.deepEqual(annotationRange('新增甲重点乙', item), { start: 3, end: 5 });
  assert.equal(annotationRange('甲重点乙、甲重点乙', { ...item, start: 99, end: 101 }), null);
  assert.equal(annotationRange('甲修改乙', item), null);
});
test('原文版本变化后，旧位置恰好匹配也不能在重复内容中猜测', () => {
  const item = { text: '重点', start: 1, end: 3, prefix: '甲', suffix: '乙' };
  assert.equal(annotationRange('甲重点乙、甲重点乙', item, false), null);
  assert.deepEqual(annotationRange('新增甲重点乙', item, false), { start: 3, end: 5 });
  assert.deepEqual(annotationRange('甲重点乙、甲重点乙', item, true), { start: 1, end: 3 });
});
