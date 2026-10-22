import test from 'node:test';
import assert from 'node:assert/strict';
import { knowledgeRelativePath, renderKnowledgeMarkdown, knowledgeHeadingTarget } from './knowledge-renderer.js';

test('文章HTML隔离原始脚本，目录标题可定位，图片使用受控库内入口', () => {
  const r = renderKnowledgeMarkdown('# 标题\n<script>alert(1)</script>\n![图](assets/a.png)\n![外部](https://example.com/a.png)\n[[概念|相关页面]]\n[正文](../其他.md)', '项目/页.md');
  assert.doesNotMatch(r.html, /<script>/); assert.equal(r.headings[0]?.text, '标题');
  assert.match(r.html, /knowledge-heading-1/); assert.match(r.html, /\/api\/knowledge\/asset\?path=/);
  assert.doesNotMatch(r.html, /src="https:/); assert.match(r.html, /data-knowledge-wiki="概念"/);
  assert.match(r.html, /data-knowledge-path="其他.md"/);
});
test('内部链接保留标题片段，支持中文和常见标题锚点，重复标题不猜测', () => {
  const r = renderKnowledgeMarkdown('# 页面\n[跳转](#来源与同步)\n[跨页](其他.md#章节)\n## 来源与同步\n## Hello *World*\n## 重复\n## 重复', '项目/页.md');
  assert.equal(knowledgeHeadingTarget('来源与同步',r.headings),'knowledge-heading-2');
  assert.equal(knowledgeHeadingTarget(encodeURIComponent('来源与同步'),r.headings),'knowledge-heading-2');
  assert.equal(knowledgeHeadingTarget('hello-world',r.headings),'knowledge-heading-3');
  assert.equal(knowledgeHeadingTarget('重复',r.headings),null);
  assert.equal(knowledgeHeadingTarget('%invalid',r.headings),null);
  assert.ok(r.html.includes(`data-knowledge-fragment="${encodeURIComponent('章节')}"`));
});
test('相对引用保留库内层级，拒绝越界、绝对路径及外部scheme', () => {
  assert.equal(knowledgeRelativePath('项目/a.md', '../assets/a.png'), 'assets/a.png');
  for (const p of ['../../secret.png', 'file:///a.png', 'javascript:alert(1)', '/etc/passwd', 'a\\b']) assert.equal(knowledgeRelativePath('项目/a.md', p), null);
});
