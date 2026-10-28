import assert from 'node:assert/strict';
import test from 'node:test';
import { teacherCoverTemplate, teacherCoverStyle, teacherCoverLines } from './teacher-cover-template.js';

test('教师封面固定两页网格和3:4，边距按画布缩放', () => {
  assert.equal(teacherCoverTemplate.rows * teacherCoverTemplate.cols, 2);
  assert.equal(teacherCoverTemplate.outputWidth / teacherCoverTemplate.outputHeight, .75);
  assert.equal(teacherCoverStyle.insetRatio * teacherCoverTemplate.outputWidth, 48);
});
test('标题与配套说明保持两行，过多文字明确报错', () => {
  assert.deepEqual(teacherCoverLines(' 诫子书\n\n 课件＋逐字稿 '), ['诫子书', '课件＋逐字稿']);
  assert.throws(() => teacherCoverLines('一\n二\n三'), /最多两行/);
});
