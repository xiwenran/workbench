import test from 'node:test';
import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {parseHTML} from 'linkedom';
import {creatorPublishedCardsExpression,creatorPublishedFilterExpression,creatorVerificationIdentityExpression,creatorListRefreshObserverExpression,matchCreatorPublication,observeCreatorPublication} from './publishing-creator-verification.js';
import {PublishingSafetyStop} from './publishing-safety.js';
import type {PublishingTask} from './browser-publishing.js';
import type {PublishingCdp} from './publishing-cdp.js';

const uid='a'.repeat(24),postId='b'.repeat(24),submittedAt='2026-10-30T11:20:30+08:00';
const task={accountId:uid,title:'精确标题'} as PublishingTask;
const row={postId,title:task.title,publishedAt:'2026-10-30 11:21',blocked:false};
const list=(rows:unknown[])=>({accountId:uid,rows});
function dom(html:string){
  const {document}=parseHTML(`<html><body><div id="app"></div>${html}</body></html>`);
  return {document,window:{},location:{origin:'https://creator.xiaohongshu.com',pathname:'/new/note-manager'}};
}
test('唯一候选要求精确标题、账号、时间与原编号；结果排除令牌和页面私有字段',()=>{
  const result=matchCreatorPublication({...list([{...row,url:'https://example.com?token=private'}]),token:'private'},task,submittedAt,postId);
  assert.equal(result.status,'published');assert.equal(result.publishedAt,'2026-10-30T11:21:00+08:00');
  assert.deepEqual(Object.keys(result).sort(),['status','source','checkedAt','accountId','postId','title','publishedAt'].sort());
  for(const rows of [[{...row,title:task.title+'！'}],[{...row,postId:'c'.repeat(24)}],[{...row,blocked:true}],[{...row,publishedAt:'2026-10-30 11:18'}],[{...row,publishedAt:'2026-10-30 11:31'}]])assert.equal(matchCreatorPublication(list(rows),task,submittedAt,postId).status,'unresolved');
  assert.throws(()=>matchCreatorPublication({...list([row]),accountId:'c'.repeat(24)},task,submittedAt),PublishingSafetyStop);
});
test('旧同名、多候选、重复编号、缺失或无效时间均无法证明唯一候选',()=>{
  for(const rows of [[{...row,publishedAt:'2026-10-29 11:21'}],[row,{...row,postId:'c'.repeat(24)}],[row,row],[{...row,publishedAt:'2026-02-30 11:21'}],[{...row,publishedAt:undefined}]])assert.equal(matchCreatorPublication(list(rows),task,submittedAt).status,'unresolved');
  assert.match(matchCreatorPublication(list([]),task,submittedAt).reason!,/未完整扫描/);
  assert.equal(matchCreatorPublication(list([row]),task,'2026-10-30 11:20').status,'unresolved');
  assert.equal(matchCreatorPublication(list([{...row,publishedAt:'2026-10-30 11:19'}]),task,submittedAt).status,'published');
  assert.equal(matchCreatorPublication(list([{...row,publishedAt:'2026-10-30 11:30'}]),task,submittedAt).status,'published');
  assert.equal(matchCreatorPublication(list([row]),task,'2026-10-30T03:20:30Z').status,'published');
});
test('DOM只从激活已发布列表读实际卡片编号、标题和发布时间',()=>{
  const context=dom(`<div role="tab" class="tab active">已发布 (2)</div><div class="note-card" data-impression='${JSON.stringify({noteTarget:{type:'NoteTarget',value:{noteId:postId}}})}'><div class="note-card__title">精确标题</div><div>2026-10-30 11:21</div></div>`);
  const filter=runInNewContext(creatorPublishedFilterExpression,context);assert.ok(filter);
  const raw=runInNewContext(creatorPublishedCardsExpression(JSON.stringify(uid)),context);
  assert.equal(raw.accountId,uid);assert.equal(raw.rows[0].postId,postId);assert.equal(raw.rows[0].publishedAt,'2026-10-30 11:21');
  filter.className='tab-item tab-item--active';assert.ok(runInNewContext(creatorPublishedCardsExpression(JSON.stringify(uid)),context));
  filter.className='tab-item tab-item--active-extra';assert.equal(runInNewContext(creatorPublishedCardsExpression(JSON.stringify(uid)),context),null);
  filter.className='tab';assert.equal(runInNewContext(creatorPublishedCardsExpression(JSON.stringify(uid)),context),null);
  filter.className='active';context.document.body.insertAdjacentHTML('beforeend','<button>已发布</button>');
  assert.equal(runInNewContext(creatorPublishedFilterExpression,context),null);
});
test('创作者游客和错误路径拒绝借账号表达式返回目标UID',()=>{
  const context=dom('');(context.document.querySelector('#app') as any).__vue_app__={config:{globalProperties:{$store:{state:{Auth:{userInfo:{guest:true,userId:uid}}}}}}};
  assert.equal(runInNewContext(creatorVerificationIdentityExpression(JSON.stringify(uid)),context),'');
  context.location.pathname='/publish/publish';assert.equal(runInNewContext(creatorVerificationIdentityExpression(JSON.stringify(uid)),context),'');
});
test('刷新观察器排除祖先下无关插入，仅点击后的卡片变化或空列表变化计入刷新',()=>{
  const context:any=dom('<div class="note-card"><span>原列表</span></div>');let callback:(records:unknown[])=>void=()=>{};
  context.MutationObserver=class {constructor(cb:typeof callback){callback=cb;}observe(){}};
  runInNewContext(creatorListRefreshObserverExpression('testState'),context);
  const card=context.document.querySelector('.note-card'),unrelated=context.document.createElement('span');unrelated.textContent='toast';
  callback([{target:card,addedNodes:[],removedNodes:[]}]);assert.equal(context.testState.changed,false);
  context.testState.clicked=true;
  callback([{target:context.document.body,addedNodes:[unrelated],removedNodes:[]}]);assert.equal(context.testState.changed,false);
  callback([{target:card.firstChild,addedNodes:[],removedNodes:[]}]);assert.equal(context.testState.changed,true);
  context.testState.changed=false;callback([{target:context.document.body,addedNodes:[],removedNodes:[card]}]);assert.equal(context.testState.changed,true);
  context.testState.changed=false;const empty=context.document.createElement('div');empty.textContent='暂无笔记';
  callback([{target:context.document.body,addedNodes:[empty],removedNodes:[]}]);assert.equal(context.testState.changed,true);
});
test('只创建自身页和原生点击筛选；刷新失败为未完成，安全异常传播',async()=>{
  for(const mode of ['success','refresh-failure','safety','identity'] as const){
    let closed=0,clicked=0,waits=0;
    const page={targetId:'own-target',navigate:async(url:string)=>assert.equal(url,'https://creator.xiaohongshu.com/new/note-manager'),
      wait:async()=>{waits++;if(mode==='safety')throw new PublishingSafetyStop('challenge');if(waits===1)return mode==='identity'?'c'.repeat(24):uid;if(waits===3&&mode==='refresh-failure')throw Error('signed url token is private');return true;},
      evaluate:async(expression:string)=>{if(expression.includes('rows:cards.map'))return list([row]);if(expression.includes('const auth='))return uid;return undefined;},
      click:async(expression:string,before:()=>Promise<void>)=>{assert.equal(expression,creatorPublishedFilterExpression);await before();clicked++;},
      assertSafe:async()=>{},closeOwnTab:async()=>{closed++;}};
    let created=0;const cdp={page:async(target?:string)=>{assert.equal(target,undefined);created++;return page;},send:async(method:string,params:unknown)=>{assert.equal(method,'Browser.getWindowForTarget');assert.deepEqual(params,{targetId:'own-target'});return {windowId:9,bounds:{windowState:'normal'}};}} as unknown as PublishingCdp;
    if(mode==='safety'||mode==='identity')await assert.rejects(observeCreatorPublication(cdp,task,JSON.stringify(uid),submittedAt),PublishingSafetyStop);
    else {const result=await observeCreatorPublication(cdp,task,JSON.stringify(uid),submittedAt);assert.equal(result.status,mode==='success'?'published':'unresolved');assert.ok(!JSON.stringify(result).includes('private'));assert.equal(clicked,1);}
    assert.equal(created,1);assert.equal(closed,1);
  }
});

test('仅本次自建最小化窗口恢复输入，finally恢复最小化后关闭；普通窗口不改状态',async()=>{
  for(const mode of ['normal','minimized','click-failure','lookup-failure','restore-failure','normal-failure','safety'] as const){
    const calls:{method:string;params:unknown}[]=[];let waits=0,closed=0,clicked=0;
    const page={targetId:'own-target',navigate:async()=>{},wait:async()=>++waits===1?uid:true,
      evaluate:async(expression:string)=>expression.includes('rows:cards.map')?list([row]):expression.includes('const auth=')?uid:undefined,
      click:async(_expression:string,before:()=>Promise<void>)=>{
        await before();clicked++;
        if(mode==='click-failure')throw Error('click failed');
        if(mode==='safety')throw new PublishingSafetyStop('challenge');
      },assertSafe:async()=>{},closeOwnTab:async()=>{closed++;calls.push({method:'close',params:{targetId:'own-target'}});}};
    const cdp={page:async(target?:string)=>{assert.equal(target,undefined);return page;},
      send:async(method:string,params:any)=>{
        calls.push({method,params});
        if(method==='Browser.getWindowForTarget'){
          assert.deepEqual(params,{targetId:'own-target'});if(mode==='lookup-failure')throw Error('lookup failed');
          return {windowId:17,bounds:{windowState:mode==='normal'?'normal':'minimized'}};
        }
        assert.equal(method,'Browser.setWindowBounds');assert.equal(params.windowId,17);
        if(mode==='restore-failure'&&params.bounds.windowState==='minimized'||mode==='normal-failure'&&params.bounds.windowState==='normal')throw Error('window state failed');
        return {};
      }} as unknown as PublishingCdp;
    if(mode==='safety')await assert.rejects(observeCreatorPublication(cdp,task,JSON.stringify(uid),submittedAt),PublishingSafetyStop);
    else assert.equal((await observeCreatorPublication(cdp,task,JSON.stringify(uid),submittedAt)).status,['normal','minimized'].includes(mode)?'published':'unresolved');
    assert.equal(closed,1);assert.equal(clicked,['lookup-failure','normal-failure'].includes(mode)?0:1);
    const changes=calls.filter(c=>c.method==='Browser.setWindowBounds').map(c=>(c.params as any).bounds.windowState);
    assert.deepEqual(changes,['normal','lookup-failure'].includes(mode)?[]:['normal','minimized']);
    assert.equal(calls.at(-1)!.method,'close');
  }
});
