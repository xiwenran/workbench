import {randomUUID} from 'node:crypto';
import type {PublishingTask} from './browser-publishing.js';
import type {PublishingCdp, PublishingPage} from './publishing-cdp.js';
import {PublishingSafetyStop} from './publishing-safety.js';

export interface CreatorPublicationObservation {
  status:'published'|'unresolved'; source:'creator-published-list'; checkedAt:string; accountId:string;
  postId?:string; title?:string; publishedAt?:string; reason?:string;
}
interface CreatorCard {postId:string;title:string;publishedAt:string;blocked:boolean}
interface CreatorList {accountId:string;rows:CreatorCard[]}

// Only the current rendered page is examined. These expressions never open card links.
export const creatorPublishedFilterExpression = `(() => {
  const candidates=Array.from(document.querySelectorAll('[role="tab"],button,.tab,.tab-item,.tabs-item,.d-tabs-item,.d-tabs-tab,.tab-content'))
    .filter(e=>/^已发布(?:\\s*[（(]?\\d+[）)]?)?$/.test(e.textContent.trim()));
  const leaves=candidates.filter(e=>!candidates.some(other=>other!==e&&e.contains(other)));
  return leaves.length===1?leaves[0]:null;
})()`;
const activeFilter = `(() => {const e=(${creatorPublishedFilterExpression});return !!e&&(e.getAttribute('aria-selected')==='true'||/(?:^|\\s)(?:active|selected|is-active|tab-active|tab-item--active)(?:\\s|$)/.test(e.className));})()`;

export function creatorVerificationIdentityExpression(accountExpression:string) {
  return `(() => {
    if(location.origin!=='https://creator.xiaohongshu.com'||location.pathname!=='/new/note-manager')return '';
    const auth=Array.from(document.querySelectorAll('#app,#root,[data-v-app]')).map(root=>root.__vue_app__?.config?.globalProperties?.$store?.state?.Auth?.userInfo).filter(Boolean);
    const raw=window.__INITIAL_STATE__?.user?.userInfo, info=raw?.value===undefined?raw:raw.value;
    if(auth.some(user=>user.guest===true)||(!auth.length&&info?.guest===true))return '';
    return (${accountExpression});
  })()`;
}

export function creatorPublishedCardsExpression(accountExpression:string) {
  return `(() => {
    if(!(${activeFilter}))return null;
    const cards=Array.from(document.querySelectorAll('.note-card'));
    if(!cards.length&&!/暂无笔记|还没有发布|暂无作品/.test(document.body.innerText))return null;
    return {accountId:(${creatorVerificationIdentityExpression(accountExpression)}),rows:cards.map(card=>{
      const impression=JSON.parse(card.getAttribute('data-impression')||'null');
      return {postId:impression?.noteTarget?.type==='NoteTarget'?impression.noteTarget.value?.noteId:'',
        title:card.querySelector('.note-card__title')?.textContent?.trim(),
        publishedAt:card.innerText.match(/(?:^|\\n)(\\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d)(?:\\n|$)/)?.[1],
        blocked:/审核中|未通过/.test(card.innerText)};
    })};
  })()`;
}

export function creatorListRefreshObserverExpression(key:string) {
  return `(() => {
    const state={changed:false,last:0,clicked:false};globalThis[${JSON.stringify(key)}]=state;
    new MutationObserver(records=>{if(!state.clicked)return;for(const r of records){
      const target=r.target.nodeType===1?r.target:r.target.parentElement;
      const nodes=[...r.addedNodes,...r.removedNodes];
      if(target?.closest?.('.note-card')||nodes.some(n=>{const e=n.nodeType===1?n:n.parentElement;return e&&(e.matches?.('.note-card')||e.closest?.('.note-card')||e.querySelector?.('.note-card')||/暂无笔记|还没有发布|暂无作品/.test(e.textContent||''));})){state.changed=true;state.last=Date.now();}
    }}).observe(document.body,{subtree:true,childList:true,characterData:true});
  })()`;
}

function publicationTime(value:unknown):number {
  if(typeof value!=='string'||!/^\d{4}-\d\d-\d\d \d\d:\d\d$/.test(value))return NaN;
  const time=Date.parse(value.replace(' ','T')+':00+08:00');
  // Reject normalized dates such as February 30.
  return Number.isFinite(time)&&new Date(time+8*3600_000).toISOString().slice(0,16).replace('T',' ')===value?time:NaN;
}

export function matchCreatorPublication(raw:unknown,task:PublishingTask,submittedAt:string,expectedPostId?:string):CreatorPublicationObservation {
  const base={source:'creator-published-list' as const,checkedAt:new Date().toISOString(),accountId:task.accountId};
  const unresolved=(reason:string):CreatorPublicationObservation=>({...base,status:'unresolved',reason});
  const submitted=/T.*(?:Z|[+-]\d\d:\d\d)$/.test(submittedAt)?Date.parse(submittedAt):NaN;
  if(!Number.isFinite(submitted)||!task.title||expectedPostId!==undefined&&!/^[a-f0-9]{24}$/.test(expectedPostId))return unresolved('提交时间、标题或原作品编号无效，未完成核验');
  const list=raw as CreatorList;
  if(!list||list.accountId!==task.accountId)throw new PublishingSafetyStop('identity');
  if(!Array.isArray(list.rows)||list.rows.length>1000)return unresolved('当前页列表结构异常，未完成核验');
  const ids=new Set<string>();
  for(const row of list.rows){
    if(!row||typeof row.postId!=='string'||!/^[a-f0-9]{24}$/.test(row.postId)||ids.has(row.postId)||typeof row.title!=='string'||!row.title||row.title.length>500||!Number.isFinite(publicationTime(row.publishedAt))||typeof row.blocked!=='boolean')return unresolved('当前页作品字段缺失或异常，未完成核验');
    ids.add(row.postId);
  }
  const candidates=list.rows.filter(row=>!row.blocked&&row.title===task.title&&(!expectedPostId||row.postId===expectedPostId)&&publicationTime(row.publishedAt)>=submitted-120_000&&publicationTime(row.publishedAt)<=submitted+600_000);
  if(candidates.length!==1)return unresolved(candidates.length?'当前页存在多个符合条件的作品，无法证明唯一候选':'当前页未找到符合编号、精确标题及提交时间的已发布作品；未完整扫描列表');
  const row=candidates[0]!;
  return {...base,status:'published',postId:row.postId,title:row.title,publishedAt:row.publishedAt.replace(' ','T')+':00+08:00'};
}

export async function observeCreatorPublication(cdp:PublishingCdp,task:PublishingTask,creatorAccountExpression:string,submittedAt:string,expectedPostId?:string):Promise<CreatorPublicationObservation> {
  let page:PublishingPage|undefined;
  let minimizedWindowId:number|undefined,restoreFailed=false;
  let observation:CreatorPublicationObservation|undefined;
  const unresolved=():CreatorPublicationObservation=>({status:'unresolved',source:'creator-published-list',checkedAt:new Date().toISOString(),accountId:task.accountId,reason:'创作者中心页面、已发布筛选、列表刷新或自建窗口恢复未能确认，未完成核验；未完整扫描列表'});
  try {
    page=await cdp.page();
    await page.navigate('https://creator.xiaohongshu.com/new/note-manager');
    const identity=creatorVerificationIdentityExpression(creatorAccountExpression);
    if(await page.wait<string>(identity)!==task.accountId)throw new PublishingSafetyStop('identity');
    await page.wait(creatorPublishedFilterExpression);
    const stateKey='creatorVerification_'+randomUUID(),key=JSON.stringify(stateKey);
    // Observe actual list mutations after the native click; an active tab alone is insufficient.
    await page.evaluate(creatorListRefreshObserverExpression(stateKey));
    // page() above created this target in its own window; never change a pre-existing user window.
    const ownWindow=await cdp.send('Browser.getWindowForTarget',{targetId:page.targetId});
    if(!Number.isSafeInteger(ownWindow.windowId)||!ownWindow.bounds||typeof ownWindow.bounds.windowState!=='string')throw Error('Own window state unavailable');
    if(ownWindow.bounds.windowState==='minimized'){
      minimizedWindowId=ownWindow.windowId;
      await cdp.send('Browser.setWindowBounds',{windowId:minimizedWindowId,bounds:{windowState:'normal'}});
    }
    await page.click(creatorPublishedFilterExpression,async()=>{
      if(await page!.evaluate(identity)!==task.accountId)throw new PublishingSafetyStop('identity');
      await page!.evaluate(`globalThis[${key}].clicked=true`);
    });
    await page.wait(`(() => {const s=globalThis[${key}];return s.changed&&Date.now()-s.last>=500&&(${activeFilter})&&!document.querySelector('[aria-busy="true"],.d-loading,.loading-mask');})()`);
    await page.assertSafe();
    if(await page.evaluate(identity)!==task.accountId)throw new PublishingSafetyStop('identity');
    const raw=await page.evaluate(creatorPublishedCardsExpression(creatorAccountExpression));
    if(!raw)throw Error('list not ready');
    observation=matchCreatorPublication(raw,task,submittedAt,expectedPostId);
  } catch(error) {
    if(error instanceof PublishingSafetyStop)throw error;
    observation=unresolved();
  } finally {
    if(minimizedWindowId!==undefined){
      try {await cdp.send('Browser.setWindowBounds',{windowId:minimizedWindowId,bounds:{windowState:'minimized'}});}
      catch {restoreFailed=true;}
    }
    if(page)await page.closeOwnTab().catch(()=>undefined);
  }
  return restoreFailed?unresolved():observation!;
}
