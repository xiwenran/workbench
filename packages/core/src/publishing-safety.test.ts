import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { parseHTML } from 'linkedom';
import { reviewPublishingContent, publishingPageSafetyExpression, PublishingSafetyStop } from './publishing-safety.js';
import { PublishingPage, type PublishingCdp } from './publishing-cdp.js';
import type { PublishingTask } from './browser-publishing.js';

const task: PublishingTask = { schemaVersion: 1, taskId: 'policy', platform: 'xiaohongshu', channel: 'bitbrowser', profileId: 'fixture', accountId: 'fixture', title: '教学思路', content: '课堂问题设计', images: ['/mock/cover.png'],
  review: { rightsConfirmed: true, factsConfirmed: true, platformRulesConfirmed: true, aiGenerated: false, commercial: false } };
function documentContext(html: string, pathname = '/publish/publish') {
  const { document } = parseHTML(`<html><body>${html}</body></html>`);
  for (const element of document.querySelectorAll('*')) Object.defineProperty(element, 'getBoundingClientRect', { value: () => ({ width: 10, height: 10 }) });
  return { document, location: { protocol: 'https:', hostname: 'creator.xiaohongshu.com', pathname }, getComputedStyle: (e: HTMLElement) => ({ display: e.hasAttribute('hidden') ? 'none' : e.style.display || 'block', visibility: e.style.visibility || 'visible', opacity: e.style.opacity || '1' }) };
}
test('可见验证码、账号限制、登录失效和内容拒绝分别停止，隐藏控件和正文词语不误判', () => {
  const cases: [string,string|null][] = [
    ['<div class="captcha">请验证</div>', 'challenge'],
    ['<iframe src="/captcha"></iframe>', 'challenge'],
    ['<div role="alert">账号已受限</div>', 'restricted'],
    ['<div class="login-container">扫码登录</div>', 'login'],
    ['<div class="el-message">内容审核不通过</div>', 'content-rejected'],
    ['<div hidden><div class="captcha">验证</div></div>', null],
    ['<div contenteditable="true">文章讨论验证码与账号受限</div>', null],
  ];
  for (const [html, reason] of cases) assert.equal(runInNewContext(publishingPageSafetyExpression, documentContext(html)), reason);
  assert.equal(runInNewContext(publishingPageSafetyExpression, documentContext('', '/login')), 'login');
});
test('页面要求验证时，不上传、不点击、不等待循环重试', async () => {
  let inputs = 0, evaluations = 0;
  const context = documentContext('<div class="captcha">请验证</div>');
  const cdp = { send: async (method: string, params: {expression?:string}) => {
    if (method !== 'Runtime.evaluate') { inputs++; return {}; }
    evaluations++; return { result: { value: runInNewContext(params.expression!, context) } };
  } } as unknown as PublishingCdp;
  const page = new PublishingPage(cdp, 'offline', 'offline');
  for (const action of [() => page.click('document.querySelector("button")'), () => page.files('document.querySelector("input")', ['/mock/a.png']), () => page.wait('true')]) {
    await assert.rejects(action(), e => e instanceof PublishingSafetyStop && e.code === 'challenge');
  }
  assert.equal(inputs, 0); assert.equal(evaluations, 3);
});
test('声明、授权与事实缺失时不能准备；AI 和商业内容须有清晰说明', () => {
  assert.equal(reviewPublishingContent(task).issues.length, 0);
  assert.equal(reviewPublishingContent({ ...task, review: undefined }).issues.length, 3);
  assert.match(reviewPublishingContent({ ...task, review: { ...task.review!, aiGenerated: true } }).issues.join(), /AI/);
  assert.match(reviewPublishingContent({ ...task, review: { ...task.review!, commercial: true } }).issues.join(), /商业/);
  assert.equal(reviewPublishingContent({ ...task, content: '商业合作，图片由AI辅助创作', review: { ...task.review!, aiGenerated: true, commercial: true } }).issues.length, 0);
  assert.ok(reviewPublishingContent({ ...task, content: '永久不封，保证收益' }).issues.length);
  assert.ok(reviewPublishingContent({ ...task, content: '联系微信：test' }).warnings.length);
  assert.equal(reviewPublishingContent(task).humanReviewRequired, true);
});
