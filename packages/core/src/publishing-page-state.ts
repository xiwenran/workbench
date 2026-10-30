import type { PublishingTask } from './browser-publishing.js';
import type {PublishingPage} from './publishing-cdp.js';

export interface PublishingPageState {
  titleCount: number; titleLimit: number; contentCount: number; contentLimit: number;
  visibility: string; scheduled: boolean; original: boolean; declarations: string[];
}
export const publishingPageStateReady = `(() => {
  const selectors=['.publish-page-content-base .count-tip','.publish-page-content-base .editor-length-wrapper','.publish-page-content-setting-content .d-select-content','.permission-card-wrapper .d-select-content'];
  return selectors.every(selector=>{const nodes=document.querySelectorAll(selector);if(nodes.length!==1)return false;const e=nodes[0],r=e.getBoundingClientRect();if(!r.width||!r.height)return false;for(let n=e;n;n=n.parentElement){const s=getComputedStyle(n);if(s.display==='none'||s.visibility!=='visible'||Number(s.opacity)<0.1)return false;}return true;});
})()`;
export const publishingPageState = `(() => {
  const visible=e=>{if(!e)return false;const r=e.getBoundingClientRect();if(!r.width||!r.height)return false;for(let n=e;n;n=n.parentElement){const s=getComputedStyle(n);if(s.display==='none'||s.visibility!=='visible'||Number(s.opacity)<0.1)return false;}return true;};
  const one=selector=>{const nodes=Array.from(document.querySelectorAll(selector)).filter(visible);if(nodes.length!==1)throw Error('平台设置缺失或不唯一');return nodes[0];};
  const counter=selector=>{const text=one(selector).innerText.replace(/\\s/g,'');const m=text.match(/^(\\d+)\\/(\\d+)$/);if(!m)throw Error('平台字数计数无法核对');const count=Number(m[1]),limit=Number(m[2]);if(!Number.isSafeInteger(count)||!Number.isSafeInteger(limit)||limit<1||count>limit)throw Error('平台提示字数超限');return {count,limit};};
  const title=counter('.publish-page-content-base .count-tip'),body=counter('.publish-page-content-base .editor-length-wrapper');
  if(Array.from(document.querySelectorAll('.title-container .max_suffix,.edit-container .length-error,.count-tip.error')).some(visible))throw Error('平台提示标题或正文不符合要求');
  const toggle=label=>{const cards=Array.from(document.querySelectorAll('.custom-switch-card')).filter(e=>e.querySelector('.custom-switch-text-content')?.textContent.trim()===label&&visible(e));if(cards.length!==1)throw Error('平台开关缺失或不唯一');const inputs=cards[0].querySelectorAll('input[type="checkbox"]');if(inputs.length!==1||typeof inputs[0].checked!=='boolean')throw Error('平台开关状态未知');return inputs[0].checked;};
  const declaration=one('.publish-page-content-setting-content .d-select-content').innerText.trim();
  const known=['笔记含AI合成内容','内容包含营销广告'];
  let declarations=[];
  if(declaration!=='添加内容类型声明'){if(!known.includes(declaration))throw Error('平台内容类型声明无法核对');declarations=[declaration];}
  return {titleCount:title.count,titleLimit:title.limit,contentCount:body.count,contentLimit:body.limit,
    visibility:one('.permission-card-wrapper .d-select-content').innerText.trim(),scheduled:toggle('定时发布'),original:toggle('原创声明'),declarations};
})()`;
export function assertPublishingPageState(task: PublishingTask, state: PublishingPageState) {
  if(!state||!Number.isSafeInteger(state.titleCount)||!Number.isSafeInteger(state.titleLimit)||!Number.isSafeInteger(state.contentCount)||!Number.isSafeInteger(state.contentLimit)||state.titleCount<1||state.contentCount<1||state.titleLimit!==20||state.contentLimit!==1000||state.titleCount>state.titleLimit||state.contentCount>state.contentLimit)throw new Error('平台字数限制无法确认，请核对当前页面');
  if(state.visibility!=='公开可见'||state.scheduled!==false)throw new Error('当前任务要求立即公开发布，平台可见范围或定时开关不符');
  if(state.original!==false)throw new Error('当前任务未授权平台原创声明，请核对后重新准备');
  const expected=[...(task.review?.aiGenerated?['笔记含AI合成内容']:[]),...(task.review?.commercial?['内容包含营销广告']:[])];
  if(!Array.isArray(state.declarations)||JSON.stringify(state.declarations)!==JSON.stringify(expected))throw new Error('平台原生内容声明与已确认的 AI／商业性质不符');
}
export async function configurePublishingDeclarations(page: PublishingPage, task: PublishingTask) {
  const expected=[...(task.review?.aiGenerated?['笔记含AI合成内容']:[]),...(task.review?.commercial?['内容包含营销广告']:[])];
  if(expected.length>1)throw new Error('当前平台声明控件仅核实单项选择，AI 与商业同时为是时停止自动发布，请先人工核对');
  await page.click(`document.querySelector('input[placeholder*="标题"]')`);
  await page.wait(publishingPageStateReady,3000);
  const state=await page.evaluate<PublishingPageState>(publishingPageState);
  if(JSON.stringify(state.declarations)===JSON.stringify(expected))return;
  if(!expected.length||state.declarations.length)throw new Error('页面已有其他内容声明，保留现场并停止');
  await page.click(`document.querySelector('.publish-page-content-setting-content .d-select-content')`);
  const option=`Array.from(document.querySelectorAll('.d-options-wrapper .d-option-content')).find(e=>e.textContent.trim()===${JSON.stringify(expected[0])}&&e.getBoundingClientRect().width>0&&e.getBoundingClientRect().height>0)`;
  await page.wait(`Boolean(${option})`);await page.click(option);
  await page.wait(`document.querySelector('.publish-page-content-setting-content .d-select-content')?.innerText.trim()===${JSON.stringify(expected[0])}`);
}
