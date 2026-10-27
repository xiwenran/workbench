import type { PublishingTask } from './browser-publishing.js';

export interface PublishingReview {
  rightsConfirmed: boolean; factsConfirmed: boolean; platformRulesConfirmed: boolean;
  aiGenerated: boolean; commercial: boolean;
}
export class PublishingSafetyStop extends Error {
  constructor(readonly code: 'challenge' | 'restricted' | 'login' | 'identity' | 'page-changed' | 'content-rejected') {
    super(({ challenge: '页面要求安全验证，已停止，不自动重试', restricted: '页面提示账号受限，已停止发布', login: '登录已失效，请人工核对', identity: '账号身份不一致，已停止发布', 'page-changed': '页面结构或发布内容发生变化，已停止', 'content-rejected': '平台拒绝当前内容，已停止发布' })[code]);
  }
}
export function reviewPublishingContent(task: PublishingTask) {
  const issues: string[] = [], warnings: string[] = [];
  const review = task.review;
  if (!review?.rightsConfirmed) issues.push('尚未确认图片、文字及涉及人物的使用授权');
  if (!review?.factsConfirmed) issues.push('尚未确认内容事实与效果表述');
  if (!review?.platformRulesConfirmed) issues.push('尚未确认当前平台规则及发布方式适用');
  const text = task.title + '\n' + task.content;
  if (review?.aiGenerated && !/(?:AI|人工智能).{0,8}(?:生成|辅助|创作)/iu.test(task.content)) issues.push('声明为 AI 内容，但正文缺少清晰的 AI 生成或辅助说明');
  if (review?.commercial && !/(?:广告|商业合作|推广)/u.test(task.content)) issues.push('声明为商业推广，但正文缺少商业性质说明');
  if (/(?:加|联系|私信|领取).{0,8}(?:微信|VX|QQ|手机号)|(?:微信|VX|QQ).{0,8}(?:[:：]|\d{5})|https?:\/\/(?![^\s/]*xiaohongshu\.com\b)/iu.test(text)) warnings.push('可能包含站外导流或外部链接，需按平台场景人工复核');
  if (/(?:全网第一|百分之百有效|保证收益|稳赚|包过|永久不封|绝不封号|绝不被检测)/u.test(text)) issues.push('包含无法直接证明的绝对化效果或安全承诺，请修正文案');
  return { issues, warnings, humanReviewRequired: true as const, scope: '仅检查文字与明确声明，不代替图片内容、事实、版权或平台审核' };
}
// 只读取可见提示和登录／验证控件，返回固定分类，不传出页面正文。
export const publishingPageSafetyExpression = `(() => {
  const visible = e => { if(!e) return false; const r=e.getBoundingClientRect(); if(r.width<=0||r.height<=0) return false; for(let n=e;n;n=n.parentElement){const s=getComputedStyle(n);if(s.visibility==='hidden'||s.display==='none'||Number(s.opacity)<0.1)return false;} return true; };
  if (!['www.xiaohongshu.com','creator.xiaohongshu.com'].includes(location.hostname) || location.protocol !== 'https:') return 'page-changed';
  if (/\\/(?:login|signin)(?:\\/|$)/i.test(location.pathname)) return 'login';
  if (Array.from(document.querySelectorAll('[id*="captcha"], [class*="captcha"], iframe[src*="captcha"], [class*="verify-modal"]')).some(visible)) return 'challenge';
  if (Array.from(document.querySelectorAll('input[type="password"], .login-container, .login-modal')).some(visible)) return 'login';
  const notices = Array.from(document.querySelectorAll('[role="alert"], .el-message, .d-message, .notice, .error-message')).filter(visible).map(e=>e.innerText||'').join(' ');
  if (/账号.{0,8}(?:受限|封禁|异常)|禁止发笔记|禁止发布|违反社区规范/.test(notices)) return 'restricted';
  if (/验证码|安全验证|滑块验证/.test(notices)) return 'challenge';
  if (/内容.{0,8}(?:违规|不符合|审核不通过)|发布失败/.test(notices)) return 'content-rejected';
  return null;
})()`;
