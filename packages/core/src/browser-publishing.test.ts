import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, mkdir,stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import {runInNewContext} from 'node:vm';
import { BrowserPublishingService, inspectPublishingTask, type PublishingAdapter, type PublishingTask } from './browser-publishing.js';
import { BitBrowserClient } from './publishing-bitbrowser.js';
import { PublishingCdp, PublishingPage } from './publishing-cdp.js';
import { XiaohongshuPublishingAdapter, matchesPublishingCreateRequest,publishingCreateRequestDiagnostic, publishingCreateReceipt,creatorAccount,publishingImageTab,publishingImageInput,publishingImageGuideButton,publishingContentText,publishingTopics,publishingTopicNames,publishingTopicOption,bindPublishingTopic,clickPublishingButton,focusPublishingTitle } from './publishing-xiaohongshu.js';
import { PublishingLedger } from './publishing-ledger.js';
import { PublishingSafetyStop } from './publishing-safety.js';
import {publishingPageState} from './publishing-page-state.js';
import {assertStaticPublishingImage} from './publishing-image-evidence.js';
const safePageSettings={titleCount:4,titleLimit:20,contentCount:4,contentLimit:1000,visibility:'公开可见',scheduled:false,original:false,declarations:[]};
const imageHash = createHash('sha256').update(Buffer.from('89504e470d0a1a0a', 'hex')).digest('hex');

test('准备和重试登录失效只失败原尝试，重新登录可复用原任务，身份错配仍停账号',async()=>{
 for(const code of ['login','identity'] as const){
  const f=await fixture(),prepare=f.adapter.prepare;
  f.adapter.prepare=async()=>{throw new PublishingSafetyStop(code);};
  await assert.rejects(f.service.prepare(f.task),PublishingSafetyStop);
  const status=await f.ledger.status(f.task.platform,f.task.accountId),record=await f.service.read(f.task.taskId);
  assert.equal(Boolean(status.stop),code==='identity');assert.equal(f.clicks(),0);
  if(code==='identity'){await assert.rejects(f.service.retryPreparation(f.task.taskId,record.digest),/暂停/);continue;}
  await assert.rejects(f.service.retryPreparation(f.task.taskId,record.digest),PublishingSafetyStop);
  assert.equal((await f.ledger.status(f.task.platform,f.task.accountId)).stop,undefined);
  f.adapter.prepare=prepare;
  assert.equal((await f.service.retryPreparation(f.task.taskId,record.digest)).status,'prepared');
  assert.equal((await f.ledger.status(f.task.platform,f.task.accountId)).attempts.length,1);
 }
});
test('提交前登录失效零发送且不暂停账号，恢复登录后原任务可提交一次',async()=>{
 const f=await fixture(),record=await f.service.prepare(f.task),inspect=f.adapter.inspect;
 f.adapter.inspect=async()=>{throw new PublishingSafetyStop('login');};
 await assert.rejects(f.service.submit(f.task.taskId,record.digest),/登录/);
 assert.equal(f.clicks(),0);assert.equal((await f.ledger.status(f.task.platform,f.task.accountId)).stop,undefined);
 assert.equal((await f.service.read(f.task.taskId)).submissionFailure?.noPointerInput,true);
 f.adapter.inspect=inspect;
 const result=await f.service.submit(f.task.taskId,record.digest);
 assert.equal(f.clicks(),1);assert.equal(result.status,'unknown');
 await assert.rejects(f.service.retryPreparation(f.task.taskId,record.digest),/提交|结果未明/);
});
test('发送后即使报登录失效也保留未知和账号停止，不当作安全重试',async()=>{
 const f=await fixture(),record=await f.service.prepare(f.task);
 f.adapter.submit=async()=>{throw new PublishingSafetyStop('login');};
 assert.equal((await f.service.submit(f.task.taskId,record.digest)).status,'unknown');
 assert.ok((await f.ledger.status(f.task.platform,f.task.accountId)).stop);
 await assert.rejects(f.service.submit(f.task.taskId,record.digest),/再次提交/);
});

test('新版封闭发布组件精确定位发布按钮，遮挡或多目标时零鼠标事件',async()=>{
 const events:string[]=[];let point:unknown={x:700,y:900},duplicate=false;
 const fake={assertSafe:async()=>{},evaluate:async()=>true,send:async(method:string,params:any)=>{
   if(method==='Accessibility.getFullAXTree')return {nodes:[{role:{value:'button'},name:{value:'暂存离开'},backendDOMNodeId:1},{role:{value:'button'},name:{value:'发布'},backendDOMNodeId:2},...(duplicate?[{role:{value:'button'},name:{value:'发布'},backendDOMNodeId:3}]:[])]};
   if(method==='DOM.resolveNode'){assert.equal(params.backendNodeId,2);return {object:{objectId:'publish'}};}
   if(method==='Runtime.callFunctionOn')return {result:{value:point}};
   if(method==='Input.dispatchMouseEvent')events.push(params.type);return {};
 }};
 await clickPublishingButton(fake as unknown as PublishingPage);assert.deepEqual(events,['mouseMoved','mousePressed','mouseReleased']);
 events.length=0;await assert.rejects(clickPublishingButton(fake as unknown as PublishingPage,async()=>{throw Error('checkpoint failed');}),/尚未发送鼠标/);assert.equal(events.length,0);
 events.length=0;point=null;await assert.rejects(clickPublishingButton(fake as unknown as PublishingPage),/尚未发送鼠标/);assert.equal(events.length,0);
 duplicate=true;await assert.rejects(clickPublishingButton(fake as unknown as PublishingPage),/尚未发送鼠标/);assert.equal(events.length,0);
});

test('普通点击在点位校验后先持久化检查点，检查点失败零输入',async()=>{
 const input:string[]=[];
 const fake={assertSafe:async()=>{},evaluate:async()=>({x:20,y:30}),send:async(method:string)=>{input.push(method);}};
 await assert.rejects(PublishingPage.prototype.click.call(fake as unknown as PublishingPage,'target',async()=>{throw Error('disk full');}),/disk full/);
 assert.deepEqual(input,[]);
});
test('提交前正文首尾空白变化也拒绝，不以trim放过编辑',async()=>{
 const f=await fixture(),ready=await f.service.prepare(f.task),old=f.adapter.inspect;
 f.adapter.inspect=async(t,p)=>({...await old(t,p),content:t.content+'\n'});
 await assert.rejects(f.service.submit(f.task.taskId,ready.digest),/预览/);assert.equal(f.clicks(),0);
});

test('可靠创建回执只记已受理，公开未核验时持续占用原尝试且不允许再次提交',async()=>{
 const f=await fixture();f.adapter.verify=async()=>({status:'pending',source:'xiaohongshu-create-response',taskId:'a'.repeat(24),accountId:f.task.accountId,providerStatus:'accepted'});
 const prepared=await f.service.prepare(f.task),pending=await f.service.submit(f.task.taskId,prepared.digest);
 assert.equal(pending.status,'submitting');assert.equal(pending.evidence?.status,'pending');assert.equal(f.clicks(),1);
 await assert.rejects(f.service.submit(f.task.taskId,prepared.digest),/不可再次/);assert.equal(f.clicks(),1);
 f.adapter.verify=async()=>({status:'pending',source:'xiaohongshu-create-response',taskId:'b'.repeat(24),accountId:'wrong',providerStatus:'accepted'});
 assert.equal((await f.service.verify(f.task.taskId)).status,'unknown');
});

test('创作者中心只按本次受理的作品编号确认发布，失败或错配保留受理', async () => {
  const f = await fixture(), postId = 'a'.repeat(24), submittedAt = new Date().toISOString();
  const submit = f.adapter.submit;
  f.adapter.submit = async (task, preview, progress) => {
    await progress?.({ stage: 'validated', code: 'validation-passed' });
    await progress?.({ stage: 'pointer-intent', code: 'pointer-dispatch-intent' });
    return submit(task, preview);
  };
  f.adapter.verify = async task => ({ status: 'pending', source: 'xiaohongshu-create-response', taskId: postId, accountId: task.accountId, providerStatus: 'accepted' });
  const prepared = await f.service.prepare(f.task);
  assert.equal((await f.service.submit(f.task.taskId, prepared.digest)).status, 'submitting');
  f.adapter.observeCreatorPublication = async () => { throw Error('读取失败'); };
  assert.equal((await f.service.verify(f.task.taskId)).status, 'submitting');
  for (const identity of [{ postId: 'b'.repeat(24), accountId: f.task.accountId }, { postId, accountId: 'wrong' }, { postId, accountId: f.task.accountId }]) {
    f.adapter.observeCreatorPublication = async (task, time, expectedPostId) => {
      assert.ok(Number.isFinite(Date.parse(time)));
      assert.equal(expectedPostId, postId);
      return { status: 'published', source: 'creator-published-list', ...identity, title: task.title, checkedAt: submittedAt, publishedAt: submittedAt };
    };
    const result = await f.service.verify(f.task.taskId);
    assert.equal(result.status, identity.postId === postId && identity.accountId === f.task.accountId ? 'published' : 'submitting');
  }
  const record = await f.service.read(f.task.taskId);
  assert.equal(record.evidence?.status === 'published' && record.evidence.source, 'creator-published-list');
  assert.equal(record.publicVerification, undefined);
  assert.equal((await f.ledger.status(f.task.platform, f.task.accountId)).attempts[0]?.stage, 'published');
  await assert.rejects(f.service.submit(f.task.taskId, prepared.digest), /不可再次提交/);
  assert.equal(f.clicks(), 1);
});

test('公开图片仅无损重新编码可用完整像素证据核验，一像素差异仍未知',async()=>{
 for(const equal of [true,false]){
  const f=await fixture(),original=f.adapter.prepare;
  const identity={sha256:imageHash,width:2,height:2,pixelSha256:'c'.repeat(64)};
  f.adapter.prepare=async t=>({...await original(t),imageIdentities:[identity]});
  f.adapter.inspect=async(t,p)=>({...await original(t),imageIdentities:[identity]});
  const changed='d'.repeat(64);
  f.adapter.verify=async()=>({status:'published',source:'public-note',postId:'a'.repeat(24),url:'https://www.xiaohongshu.com/explore/'+'a'.repeat(24),accountId:f.task.accountId,title:f.task.title,content:f.task.content,imageCount:1,imageHashes:[changed],imageIdentities:[{...identity,sha256:changed,pixelSha256:equal?identity.pixelSha256:'e'.repeat(64)}]});
  const r=await f.service.prepare(f.task),result=await f.service.submit(f.task.taskId,r.digest);
  assert.equal(result.status,equal?'published':'unknown');
 }
});

test('话题必须精确选择联想名称，近似、不可见字符后缀都不误选',()=>{
 const item=(name:string)=>({querySelector:()=>({textContent:name})});
 const wrong=item('#职场成长记'),invisible=item('#职场成长\u200b'),exact=item('#职场成长');
 const select=(items:unknown[])=>runInNewContext(publishingTopicOption('职场成长'),{document:{querySelectorAll:()=>items}});
 assert.equal(select([wrong,invisible]),undefined);assert.equal(select([wrong,exact]),exact);
 assert.deepEqual(publishingTopicNames('正文\n\n#i人职场 #职场成长 #能力积累'),['i人职场','职场成长','能力积累']);
});

test('真实话题读取编号与名称并仅排除已知平台标记，伪造或额外内容拒绝',()=>{
 const metadata={id:'a'.repeat(24),name:'职场成长'};
 const text={nodeType:3,nodeValue:'#职场成长'};
 const marker={nodeType:1,tagName:'SPAN',className:'content-hide',textContent:'[话题]#'};
 const anchor={nodeType:1,tagName:'A',classList:{contains:()=>true},firstChild:text,childNodes:[text,marker],getAttribute:(key:string)=>key==='data-topic'?JSON.stringify(metadata):'false'};
 const editor={classList:{contains:()=>true},childNodes:[{nodeType:1,tagName:'P',textContent:'#职场成长[话题]#',childNodes:[anchor]}],querySelectorAll:()=>[anchor]};
 const context={document:{querySelector:()=>editor},getComputedStyle:()=>({display:'block',visibility:'visible',opacity:'1'})};
 assert.equal(runInNewContext(publishingContentText,context),'#职场成长');
 assert.equal(JSON.stringify(runInNewContext(publishingTopics,context)),JSON.stringify([metadata]));
 marker.textContent='隐藏的其他正文';assert.throws(()=>runInNewContext(publishingContentText,context),/话题结构/);marker.textContent='[话题]#';
 const separator={nodeType:1,tagName:'IMG',className:'ProseMirror-separator',getAttribute:()=>'',attributes:[{name:'class'},{name:'alt'}]};
 const trailing={nodeType:1,tagName:'BR',className:'ProseMirror-trailingBreak'};
 editor.childNodes[0]!.childNodes.push(separator as any,trailing as any);
 assert.equal(runInNewContext(publishingContentText,context),'#职场成长');
 separator.attributes.push({name:'src'});assert.throws(()=>runInNewContext(publishingContentText,context),/嵌入结构/);
 metadata.id='invalid';assert.throws(()=>runInNewContext(publishingTopics,context),/绑定/);
});

test('找不到精确话题时保留页面停止，已绑定话题不重复输入',async()=>{
 let clicks=0,inserts=0;
 const fake={evaluate:async(expression:string)=>expression===publishingTopics?[]:true,click:async()=>{clicks++;},assertSafe:async()=>{},send:async()=>{inserts++;},wait:async()=>{throw Error('没有精确项');}};
 await assert.rejects(bindPublishingTopic(fake as unknown as PublishingPage,'职场成长'),/未找到精确话题/);
 assert.equal(clicks,1);assert.equal(inserts,2);
 fake.evaluate=async()=>[{id:'a'.repeat(24),name:'职场成长'}] as any;
 await bindPublishingTopic(fake as unknown as PublishingPage,'职场成长');assert.equal(clicks,1);assert.equal(inserts,2);
});

test('当前正文按真实段落读取空行，保留文字变化，未知嵌入与隐藏内容明确拒绝',()=>{
 const text=(v:string)=>({nodeType:3,nodeValue:v});
 const first={nodeType:1,tagName:'P',textContent:'正文',innerText:'正文',childNodes:[text('正文')]};
 const empty={nodeType:1,tagName:'P',textContent:'',innerText:'\n',childNodes:[{nodeType:1,tagName:'BR'}]};
 const last={nodeType:1,tagName:'P',textContent:'#话题',innerText:'#话题',childNodes:[text('#话题')]};
 const editor={classList:{contains:()=>true},childNodes:[first,empty,last],innerText:'正文\n\n\n\n\n#话题'};
 const read=()=>runInNewContext(publishingContentText,{document:{querySelector:()=>editor},getComputedStyle:(n:any)=>({display:n.hidden?'none':'block',visibility:'visible',opacity:'1'})});
 assert.equal(read(),'正文\n\n#话题');
 last.childNodes=[text('不同正文')];assert.equal(read(),'正文\n\n不同正文');
 last.tagName='DIV';assert.throws(read,/段落结构/);last.tagName='P';
 last.childNodes=[{nodeType:1,tagName:'IMG',nodeValue:''} as any];assert.throws(read,/嵌入结构/);
 last.childNodes=[{nodeType:1,tagName:'SPAN',hidden:true,childNodes:[text('隐藏文字')]} as any];assert.throws(read,/隐藏内容/);
});

test('普通编辑引导只选可见关闭按钮，不点隐藏占位或协议同意按钮',()=>{
 const panel={tagName:'DIV',className:'feature-guide',innerText:'图片可以编辑啦，快来试试吧 支持裁剪图片大小、选择模版或滤镜、添加贴纸和文字 关闭提示',parentElement:null};
 const make=(text:string,parent=panel)=>({textContent:text,parentElement:parent,getBoundingClientRect:()=>({x:10,y:10,width:80,height:30}),contains:()=>true});
 const hidden=make('我知道了',{...panel,innerText:panel.innerText.replace('关闭提示','我知道了')}),agreement=make('我知道了',{...panel,innerText:'请阅读协议并确认'}),close=make('关闭提示');
 const actual=runInNewContext(publishingImageGuideButton,{document:{querySelectorAll:()=>[hidden,agreement,close],elementFromPoint:()=>close},getComputedStyle:(e:unknown)=>({visibility:'visible',display:'block',opacity:e===hidden?'0':'1'})});
 assert.equal(actual,close);
 assert.equal(runInNewContext(publishingImageGuideButton,{document:{querySelectorAll:()=>[agreement]}}),undefined);
 const currentPanel={...panel,innerText:'图片可以编辑啦，快来试试吧 你可以通过AI修改图片、裁剪图片大小、选择模版或滤镜、添加贴纸和文字 我知道了'};
 const current=make('我知道了',currentPanel);
 assert.equal(runInNewContext(publishingImageGuideButton,{document:{querySelectorAll:()=>[current],elementFromPoint:()=>current},getComputedStyle:()=>({visibility:'visible',display:'block',opacity:'1'})}),current);
 const unknown=make('我知道了',{...panel,innerText:'图片可以编辑啦，快来试试吧 请同意数据共享协议'});
 assert.equal(runInNewContext(publishingImageGuideButton,{document:{querySelectorAll:()=>[unknown]}}),undefined);
 const extraTerms=make('我知道了',{...currentPanel,innerText:currentPanel.innerText+' 同意数据共享协议'});
 assert.equal(runInNewContext(publishingImageGuideButton,{document:{querySelectorAll:()=>[extraTerms]}}),undefined);
});

test('话题联想遮住标题时正常按Esc收起；非正文焦点或安全停止不发送按键',async()=>{
 for(const focused of [true,false]){
  let visible=true;const events:string[]=[];const editor={contains:()=>false};
  const menu={getBoundingClientRect:()=>({width:200,height:visible?300:0})};
  const context={document:{activeElement:focused?editor:null,querySelector:(selector:string)=>selector==='#creator-editor-topic-container'?menu:editor},getComputedStyle:()=>({display:'block',visibility:'visible'})};
  const page={evaluate:async(expression:string)=>runInNewContext(expression,context),assertSafe:async()=>{events.push('safe');},send:async(method:string,args:any)=>{assert.equal(method,'Input.dispatchKeyEvent');assert.equal(args.key,'Escape');events.push(args.type);if(args.type==='keyUp')visible=false;},wait:async(expression:string)=>{assert.equal(runInNewContext(expression,context),true);},click:async()=>{events.push('click');if(visible)throw Error('covered');}} as unknown as PublishingPage;
  if(focused){await focusPublishingTitle(page);assert.deepEqual(events,['safe','keyDown','keyUp','click']);}
  else {await assert.rejects(focusPublishingTitle(page),/covered/);assert.deepEqual(events,['click']);}
 }
 let sent=0;const unsafe={evaluate:async()=>true,assertSafe:async()=>{throw new PublishingSafetyStop('login');},send:async()=>{sent++;},click:async()=>{sent++;}} as unknown as PublishingPage;
 await assert.rejects(focusPublishingTitle(unsafe),/登录/);assert.equal(sent,0);
});

test('上传入口跳过透明占位标签，并识别当前扩展名形式的图片输入',()=>{
 const placeholder={textContent:'上传图文',parentElement:null,getBoundingClientRect:()=>({x:10,y:10,width:96,height:40}),contains:()=>false};
 const real={...placeholder,contains:()=>true};const hit={};
 const context={document:{querySelectorAll:()=>[placeholder,real],elementFromPoint:()=>hit},getComputedStyle:(e:unknown)=>({visibility:'visible',display:'flex',opacity:e===placeholder?'0.00001':'1'})};
 assert.equal(runInNewContext(publishingImageTab,context),real);
 const video={accept:'.mp4,.mov'},wrong={accept:'.jpg.exe'},images={accept:'.jpg,.jpeg,.png,.webp'};
 assert.equal(runInNewContext(publishingImageInput,{document:{querySelectorAll:()=>[video,wrong,images]}}),images);
});

test('上传后中断只读复核原页面无需解除账号暂停，内容或提交状态不符仍拒绝',async()=>{
 const f=await fixture();let prepares=0;
 f.adapter.prepare=async()=>{prepares++;throw Error('上传后提示遮挡');};
 await assert.rejects(f.service.prepare(f.task),/提示遮挡/);
 const record=await f.service.read('sample');
 const page=await f.adapter.inspect(f.task,{} as any);
 const resumed=await f.service.retryPreparation('sample',record.digest,page);
 assert.equal(resumed.status,'prepared');assert.equal(prepares,1);assert.equal(f.clicks(),0);
 f.edit();
 await assert.rejects(f.service.retryPreparation('sample',record.digest,page),/预览/);
 const g=await fixture(),ready=await g.service.prepare(g.task);g.fail();await g.service.submit('sample',ready.digest);
 await assert.rejects(g.service.retryPreparation('sample',ready.digest,ready.preview),/提交|结果未明/);
});

test('创作者站点读取当前 Vue 账号 UID，来源冲突或缺少身份时停止',()=>{
 const uid='a'.repeat(24),other='b'.repeat(24);
 const read=(old:unknown,current:unknown)=>runInNewContext(creatorAccount,{
   location:{origin:'https://creator.xiaohongshu.com'},window:{__INITIAL_STATE__:{user:{userInfo:old}}},
   document:{querySelectorAll:(s:string)=>s.includes('[data-v-app]')?[{__vue_app__:{config:{globalProperties:{$store:{state:{Auth:{userInfo:current}}}}}}}]:[]},URL
 });
 assert.equal(read(undefined,{userId:uid}),uid);
 assert.equal(read({userId:uid},{userId:uid}),uid);
 assert.equal(read({userId:other},{userId:uid}),'');
 assert.equal(read(undefined,{userId:'nickname-only'}),'');
 assert.equal(read(undefined,undefined),'');
});

test('新建发布页使用独立最小化窗口，复用页面不改变原窗口状态',async()=>{
 for(const targetId of [undefined,'existing']){
  const calls:{method:string;params:unknown}[]=[];
  const fake={send:async(method:string,params:unknown)=>{
   calls.push({method,params});
   if(method==='Target.createTarget')return {targetId:'created'};
   if(method==='Target.attachToTarget')return {sessionId:'s'};
   throw Error(`不应发送的命令：${method}`);
  }};
  const page=await PublishingCdp.prototype.page.call(fake as unknown as PublishingCdp,targetId);
  assert.equal(page.targetId,targetId??'created');
  assert.deepEqual(calls,[
   ...(!targetId?[{method:'Target.createTarget',params:{url:'about:blank',background:true,newWindow:true,windowState:'minimized'}}]:[]),
   {method:'Target.attachToTarget',params:{targetId:targetId??'created',flatten:true}}
  ]);
 }
});

test('已打开的比特窗口通过官方端口接口复用，连接异常不另开窗口',async()=>{
 const calls:{url:string,options?:RequestInit}[]=[];
 let endpoint='ws://127.0.0.1:12345/devtools/browser/test';
 const client=new BitBrowserClient({apiKey:'fixture-only',fetch:async(input,options)=>{
   const url=String(input);calls.push({url,options});
   if(url.endsWith('/browser/ports'))return Response.json({success:true,data:{profile:12345}});
   if(url==='http://127.0.0.1:12345/json/version')return Response.json({webSocketDebuggerUrl:endpoint});
   throw Error('不应调用启动或其他接口');
 }});
 assert.equal(await client.open('profile'),endpoint);
 assert.equal(calls.some(c=>c.url.endsWith('/browser/open')),false);
 assert.equal(calls[1]?.options?.headers,undefined);
 endpoint='ws://127.0.0.1:54321/devtools/browser/other';
 await assert.rejects(client.open('profile'),/端口不一致/);
 endpoint='ws://external.example:12345/devtools/browser/other';
 await assert.rejects(client.open('profile'),/本机/);
 assert.equal(calls.some(c=>c.url.endsWith('/browser/open')),false);
});

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'browser-publishing-'));
  const image = path.join(root, 'cover.png');
  await writeFile(image, Buffer.from('89504e470d0a1a0a', 'hex'));
  const task: PublishingTask = { schemaVersion: 1, taskId: 'sample', platform: 'xiaohongshu', channel: 'bitbrowser',
    profileId: 'profile-test', accountId: 'author-test', title: '测试标题', content: '测试正文', images: [image],
    review: { rightsConfirmed: true, factsConfirmed: true, platformRulesConfirmed: true, aiGenerated: false, commercial: false } };
  let clicks = 0;
  let failClick = false;
  let title = task.title;
  const preview = () => ({ accountId: task.accountId, title, content: task.content, imageCount: 1, targetId: 'tab-test', imageKeys: [imageHash] });
  const adapter: PublishingAdapter = {
    prepare: async () => preview(), inspect: async () => preview(),
    submit: async () => { clicks++; if (failClick) throw new Error('lost connection'); return {postId:'a'.repeat(24),requestId:'request-test',source:'observed-create-response'}; },
    verify: async () => ({ status: 'unknown', reason: '尚未取得作品编号' }),
  };
  const ledger = new PublishingLedger(path.join(root, 'ledger'));
  return { root, task, adapter, ledger, service: new BrowserPublishingService(root, adapter, ledger), clicks: () => clicks,
    fail: () => { failClick = true; }, edit: () => { title = '手动更改'; } };
}

test('后台候选与手机证据独立保存，不调用旧网页读取、不补造回执或解锁重发',async()=>{
  for(const wrongImage of [false,true]){
    const f=await fixture();let clicks=0,observations=0;
    f.adapter.submit=async(_t,_p,progress,diagnose)=>{clicks++;await progress?.({stage:'validated',code:'validation-passed'});await progress?.({stage:'pointer-intent',code:'pointer-dispatch-intent'});await diagnose?.('request-content-mismatch');};
    f.adapter.observeCreatorPublication=async(t)=>{observations++;return {status:'published',source:'creator-published-list',checkedAt:new Date().toISOString(),accountId:t.accountId,postId:'b'.repeat(24),title:t.title,publishedAt:new Date().toISOString()};};
    f.adapter.observePublicPublication=async(t,id)=>({status:'published',source:'public-note',postId:id,url:`https://www.xiaohongshu.com/explore/${id}`,accountId:t.accountId,title:t.title,content:t.content,imageCount:1,imageHashes:[wrongImage?'0'.repeat(64):imageHash]});
    f.adapter.observeMobilePublication=async(_t,id)=>({source:'native-xhs',requestedPostId:id,status:wrongImage?'blocked':'visible',observedAt:new Date().toISOString(),visibleTexts:[],screens:[],directory:f.root});
    const ready=await f.service.prepare(f.task),submitted=await f.service.submit(f.task.taskId,ready.digest);
    assert.equal(observations,0);assert.equal(submitted.status,'unknown');
    assert.deepEqual(submitted.submissionDiagnostics?.map(d=>d.code),['request-content-mismatch']);
    const result=await f.service.verify(f.task.taskId);
    assert.equal(result.creatorVerification?.status,'published');assert.equal(result.mobileVerification?.status,wrongImage?'blocked':'visible');assert.equal(result.publicVerification,undefined);
    assert.equal(result.status,'unknown');assert.equal(result.submissionReceipt,undefined);assert.equal(result.manualPublication,undefined);
    await assert.rejects(f.service.submit(f.task.taskId,ready.digest),/不可再次提交/);
    await assert.rejects(f.service.retryPreparation(f.task.taskId,ready.digest),/已进入提交/);assert.equal(clicks,1);
    assert.equal((await f.service.read(f.task.taskId)).mobileVerification?.status,result.mobileVerification?.status);
    await f.service.verify(f.task.taskId);assert.equal(observations,1);
  }
});

test('手机观察归属不符拒绝保存，不回退旧网页查看或重发',async()=>{
 const f=await fixture();let reads=0;
 f.adapter.submit=async(_t,_p,progress)=>{await progress?.({stage:'validated',code:'validation-passed'});await progress?.({stage:'pointer-intent',code:'pointer-dispatch-intent'});};
 f.adapter.observeCreatorPublication=async t=>({status:'published',source:'creator-published-list',checkedAt:new Date().toISOString(),accountId:t.accountId,postId:'b'.repeat(24),title:t.title});
 f.adapter.observePublicPublication=async()=>{reads++;throw Error('不应回退网页');};
 f.adapter.observeMobilePublication=async(_t,id)=>({source:'native-xhs',requestedPostId:id,status:'blocked',observedAt:new Date().toISOString(),visibleTexts:[],screens:[],reason:'登录界面无关闭入口',directory:f.root});
 const ready=await f.service.prepare(f.task);await f.service.submit(f.task.taskId,ready.digest);
 const result=await f.service.verify(f.task.taskId);
 assert.equal(reads,0);assert.equal(result.mobileVerification?.status,'blocked');assert.equal(result.creatorVerification?.status,'published');assert.equal(result.status,'unknown');assert.equal(result.submissionReceipt,undefined);
 assert.equal((await f.service.read(f.task.taskId)).mobileVerification?.status,'blocked');
 await assert.rejects(f.service.submit(f.task.taskId,ready.digest),/不可再次提交/);
 f.adapter.observeMobilePublication=async()=>({source:'native-xhs',requestedPostId:'f'.repeat(24),status:'visible',observedAt:new Date().toISOString(),visibleTexts:[],screens:[],directory:f.root});
 await assert.rejects(f.service.verify(f.task.taskId),/归属无效/);
 assert.equal((await f.service.read(f.task.taskId)).mobileVerification?.status,'blocked');
});

test('已有真实创建回执时只核验原回执作品，不再通过后台补核重复打开公开页',async()=>{
 const f=await fixture();let verify=0,creator=0;
 f.adapter.verify=async()=>{verify++;return {status:'unknown',reason:'公开详情未取得'};};
 f.adapter.observeCreatorPublication=async()=>{creator++;throw Error('不应进入补核');};
 const ready=await f.service.prepare(f.task);await f.service.submit(f.task.taskId,ready.digest);verify=0;
 await f.service.verify(f.task.taskId);assert.equal(verify,1);assert.equal(creator,0);
});

test('请求诊断只返回固定码，不放宽匹配、不记录参数和正文',async()=>{
  const f=await fixture(),request={url:'https://edith.xiaohongshu.com/web_api/sns/v2/note',method:'POST',postData:JSON.stringify({common:{note_id:'',title:f.task.title,desc:f.task.content}})};
  assert.equal(publishingCreateRequestDiagnostic(request,f.task),undefined);
  const cases:[object,string][]=[[{url:request.url+'?token=private'},'request-query-present'],[{postData:'private'},'request-json-invalid'],[{postData:undefined},'request-body-unavailable'],[{postData:'{}'},'request-content-mismatch'],[{url:'https://edith.xiaohongshu.com/web_api/sns/v9/note'},'request-shape-unrecognized']];
  for(const [change,code] of cases){const r={...request,...change};assert.equal(publishingCreateRequestDiagnostic(r,f.task),code);assert.equal(matchesPublishingCreateRequest(r,f.task),false);}
  assert.equal(publishingCreateRequestDiagnostic({...request,url:'https://other.example/note?token=private'},f.task),undefined);
});
test('比特适配器仅保留后台发布，内容查看只调用手机读取器，不打开社区页',async()=>{
 const f=await fixture();let mobile=0;
 const adapter=new XiaohongshuPublishingAdapter({} as BitBrowserClient,undefined,async id=>{mobile++;return {source:'native-xhs',requestedPostId:id,status:'blocked',observedAt:new Date().toISOString(),visibleTexts:[],screens:[],reason:'设备未就绪',directory:f.root};});
 (adapter as any).connect=async()=>{throw Error('不可打开比特社区页');};
 const receipt={source:'observed-create-response' as const,requestId:'test',postId:'b'.repeat(24)};
 assert.equal((await adapter.verify(f.task,await f.adapter.prepare(f.task),receipt)).status,'pending');
 assert.equal((await adapter.observeManualPublication(f.task,receipt.postId)).status,'pending');
 assert.equal((await adapter.observeMobilePublication(f.task,receipt.postId)).status,'blocked');assert.equal(mobile,1);
 await assert.rejects(new XiaohongshuPublishingAdapter({} as BitBrowserClient).observeMobilePublication(f.task,receipt.postId),/未改用比特/);
});

test('填写后持久保存待确认记录，重开不重复填写，确认摘要固定内容与图片字节', async () => {
  const f = await fixture();
  const record = await f.service.prepare(f.task);
  assert.equal(record.status, 'prepared');
  assert.match(record.digest, /^[a-f0-9]{64}$/);
  assert.equal(f.clicks(), 0);
  await assert.rejects(f.service.prepare(f.task), /已存在/);
  const reopened = new BrowserPublishingService(f.root, f.adapter, f.ledger);
  assert.equal((await reopened.read(f.task.taskId)).digest, record.digest);
  await writeFile(f.task.images[0]!, 'changed');
  await assert.rejects(reopened.submit(f.task.taskId, record.digest), /素材.*变化/);
  assert.equal(f.clicks(), 0);
});

test('确认不匹配或浏览器中手动修改内容时，不点击发布', async () => {
  const f = await fixture();
  const record = await f.service.prepare(f.task);
  await assert.rejects(f.service.submit('sample', 'wrong'), /确认摘要/);
  f.edit();
  await assert.rejects(f.service.submit('sample', record.digest), /预览.*不一致/);
  assert.equal(f.clicks(), 0);
});

test('提交超时按结果未知保存，重启后不再点击；核验独立执行', async () => {
  const f = await fixture(); f.fail();
  const record = await f.service.prepare(f.task);
  const result = await f.service.submit('sample', record.digest);
  assert.equal(result.status, 'unknown');
  const reopened = new BrowserPublishingService(f.root, f.adapter, f.ledger);
  await assert.rejects(reopened.submit('sample', record.digest), /不可再次提交/);
  assert.equal((await reopened.verify('sample')).status, 'unknown');
  assert.equal(f.clicks(), 1);
});

test('两个执行者提交同一任务只点击一次', async () => {
  const f = await fixture();
  const record = await f.service.prepare(f.task);
  const other = new BrowserPublishingService(f.root, f.adapter, f.ledger);
  await Promise.allSettled([f.service.submit('sample', record.digest), other.submit('sample', record.digest)]);
  assert.equal(f.clicks(), 1);
});

test('账号不一致、未知渠道、额外参数及非法任务编号在浏览器操作前被拒绝', async () => {
  const f = await fixture();
  let prepared = 0;
  const service = new BrowserPublishingService(f.root, { ...f.adapter, prepare: async () => {
    prepared++; return { accountId: 'other-author', title: f.task.title, content: f.task.content, imageCount: 1, targetId: 'tab', imageKeys: ['0'.repeat(64)] };
  } }, f.ledger);
  await assert.rejects(service.prepare({ ...f.task, channel: 'unknown' }), /尚未接入/);
  await assert.rejects(service.prepare({ ...f.task, taskId: '../escape' }), /任务编号/);
  await assert.rejects(service.prepare({ ...f.task, scheduleAt: 'tomorrow' } as PublishingTask), /未知字段/);
  assert.equal(prepared, 0);
  await assert.rejects(service.prepare(f.task), /预览.*不一致/);
});

test('核验只有取得匹配账号的作品证据才标为已发布', async () => {
  const f = await fixture();
  const evidence = { status: 'published' as const, postId: 'a'.repeat(24), url: 'https://www.xiaohongshu.com/explore/' + 'a'.repeat(24), title: f.task.title, content: f.task.content, imageCount: 1, imageHashes: [imageHash], source: 'public-note' as const };
  f.adapter.verify = async () => ({ ...evidence, accountId: 'wrong' });
  const r = await f.service.prepare(f.task);
  assert.equal((await f.service.submit('sample', r.digest)).status, 'unknown');
  assert.equal(f.clicks(), 1);
  f.adapter.verify = async () => ({ ...evidence, accountId: f.task.accountId });
  assert.equal((await f.service.verify('sample')).status, 'published');
});

test('比特接口只接受本机地址，凭据及上游错误正文不进入异常', async () => {
  assert.throws(() => new BitBrowserClient({ address: 'https://external.example' }), /本机/);
  const client = new BitBrowserClient({ fetch: async () => new Response(JSON.stringify({ success: false, msg: 'private-key' })) });
  await assert.rejects(client.health(), error => error instanceof Error && !error.message.includes('private-key'));
  class IsolatedClient extends BitBrowserClient { protected async existingWindow() { return undefined; } }
  const bad = new IsolatedClient({ fetch: async () => Response.json({ success: true, data: { ws: 'ws://external.example/devtools/browser/test' } }) });
  await assert.rejects(bad.open('test'), /本机/);
});

test('窗口列表仅返回必要字段，分页不会把密码和登录态带出接口', async () => {
  const client = new BitBrowserClient({ fetch: async () => Response.json({ success: true, data: {
    totalNum: 1, list: [{ id: 'test', name: '测试环境', seq: 1, password: 'private-value', cookie: 'private-value' }],
  } }) });
  const profiles = await client.profiles();
  assert.deepEqual(profiles, [{ id: 'test', name: '测试环境', seq: 1 }]);
  assert.equal(JSON.stringify(profiles).includes('private-value'), false);
});

test('普通点击走 CDP 鼠标事件，不向网页派发内部发布事件；遮挡时不点击', async () => {
  const commands: string[] = [];
  let visible = true;
  const cdp = { send: async (method: string, params: { expression?: string }) => {
    commands.push(method);
    if (params?.expression?.includes('const visible')) return { result: { value: null } };
    return method === 'Runtime.evaluate' ? { result: { value: visible ? { x: 10, y: 20 } : null } } : {};
  } } as unknown as PublishingCdp;
  const page = new PublishingPage(cdp, 'tab', 'session');
  await page.click('document.querySelector("button")');
  assert.deepEqual(commands, ['Runtime.evaluate', 'Runtime.evaluate', 'Input.dispatchMouseEvent', 'Input.dispatchMouseEvent', 'Input.dispatchMouseEvent']);
  visible = false; commands.length = 0;
  await assert.rejects(page.click('document.querySelector("button")'), /遮挡/);
  assert.deepEqual(commands, ['Runtime.evaluate', 'Runtime.evaluate']);
});

test('图片通过浏览器文件入口上传，释放页面对象且保留原始顺序', async () => {
  const commands: { method: string; params: unknown }[] = [];
  const cdp = { send: async (method: string, params: { expression?: string }) => {
    commands.push({ method, params });
    if (params?.expression?.includes('const visible')) return { result: { value: null } };
    return method === 'Runtime.evaluate' ? { result: { objectId: 'input-object' } } : {};
  } } as unknown as PublishingCdp;
  const page = new PublishingPage(cdp, 'tab', 'session');
  await page.files('document.querySelector("input")', ['/mock/a.png', '/mock/b.png']);
  assert.deepEqual(commands[2], { method: 'DOM.setFileInputFiles', params: { files: ['/mock/a.png', '/mock/b.png'], objectId: 'input-object' } });
  assert.equal(commands[3]!.method, 'Runtime.releaseObject');
});

test('小红书适配器完整填写路径使用新页面，填写阶段零次发布，账号错配在上传前停止', async t => {
  const f = await fixture();
  const {createCanvas}=await import('@napi-rs/canvas');const imageBytes=createCanvas(1,1).toBuffer('image/png');await writeFile(f.task.images[0]!,imageBytes);
  const events: string[] = [];
  let accountId = f.task.accountId;
  const page = {
    targetId: 'new-owned-tab',
    withInputWindow: async <T>(action:()=>Promise<T>) => action(),
    assertSafe: async () => {},
    navigate: async (url: string) => { const u=new URL(url);events.push(u.pathname);if(u.pathname==='/publish/publish')assert.equal(u.searchParams.get('target'),'image'); },
    closeOwnTab: async () => { events.push('close-account-probe'); },
    wait: async (expression: string) => expression.includes('return {id,name:') ? { id: accountId, name: '测试账号' } : expression.includes('const ids=new Set') ? accountId : true,
    click: async (expression: string) => { events.push(expression.includes('上传图文') ? 'image-tab' : expression.includes('发布') ? 'publish' : 'focus-title'); },
    files: async (_expression:string,files:string[]) => {assert.notEqual(files[0],f.task.images[0]);const actual=await readFile(files[0]!);assert.deepEqual(actual,imageBytes);assert.doesNotThrow(()=>assertStaticPublishingImage(actual));events.push('upload'); },
    type: async () => { events.push('input'); },
    evaluate: async (expression: string) => expression===publishingPageState?safePageSettings:expression.includes('creator:') ? { accountId, title: f.task.title, content: f.task.content, topics:[], imageCount: 1, imageKeys: ['0'.repeat(64)], creator: true } : 0,
  };
  t.mock.method(PublishingCdp, 'connect', async () => ({ page: async () => page, close: () => {} }));
  const browser = new BitBrowserClient();
  t.mock.method(browser, 'open', async () => {await writeFile(f.task.images[0]!,Buffer.from('GIF89a'));return 'ws://127.0.0.1:12345/devtools/browser/fixture';});
  const adapter = new XiaohongshuPublishingAdapter(browser);
  const ready=await adapter.prepare(f.task);assert.equal(ready.targetId,'new-owned-tab');
  assert.ok(ready.uploadSnapshot);
  if(process.platform!=='win32'){assert.equal((await stat(ready.uploadSnapshot.directory)).mode&0o777,0o500);assert.equal((await stat(ready.uploadSnapshot.files[0]!)).mode&0o777,0o400);}
  assert.equal(events.includes('upload'), true);
  assert.equal(events.includes('publish'), false);
  assert.equal(events.filter(e => e === 'input').length, 2);
  assert.equal(events.includes('focus-title'),true);
  assert.equal(events.includes('/'),false,'直达发布页，避免首页冷启动与第二次导航交错');
  accountId = 'other'; events.length = 0;await writeFile(f.task.images[0]!,imageBytes);
  await assert.rejects(adapter.prepare(f.task), /账号.*不一致/);
  assert.equal(events.includes('upload'), false);
  adapter.close();
});
test('伪装扩展名的非静态图片在打开浏览器之前拒绝',async()=>{
 const f=await fixture();await writeFile(f.task.images[0]!,Buffer.from('GIF89a'));
 let opens=0;const browser=new BitBrowserClient();browser.open=async()=>{opens++;throw Error('不应打开');};
 const adapter=new XiaohongshuPublishingAdapter(browser);
 await assert.rejects(adapter.prepare(f.task),/静态|格式|未知/);assert.equal(opens,0);
});

test('原页逐图匹配时只补空字段，完整匹配文字保留，错页错图或不同文字均停止',async t=>{
 const f=await fixture();const {createCanvas}=await import('@napi-rs/canvas');const bytes=createCanvas(1,1).toBuffer('image/png');await writeFile(f.task.images[0]!,bytes);
 const hash=createHash('sha256').update(bytes).digest('hex'),target='A'.repeat(32);
 let uploads=0,inputs=0,attached=false;
 let existing={creator:true,accountId:f.task.accountId,title:'',content:'\n',imageKeys:[hash]};
 const page={targetId:target,withInputWindow:async <T>(action:()=>Promise<T>)=>action(),assertSafe:async()=>{},navigate:async(url:string)=>{assert.equal(new URL(url).pathname,'/new/note-manager');},closeOwnTab:async()=>{},
  wait:async(e:string)=>e.includes('return {id,name:')?{id:f.task.accountId,name:''}:e.includes('const ids=new Set')?f.task.accountId:true,
  evaluate:async(e:string)=>e===publishingPageState?safePageSettings:e.includes('resume:true')?existing:e.includes('creator:')?{accountId:f.task.accountId,title:f.task.title,content:f.task.content,topics:[],imageCount:1,imageKeys:[hash],creator:true}:0,
  click:async()=>{},files:async()=>{uploads++;},type:async()=>{inputs++;},
 };
 t.mock.method(PublishingCdp,'connect',async()=>({page:async(id?:string)=>{if(id===target)attached=true;return page;},close:()=>{}}));
 const browser=new BitBrowserClient();t.mock.method(browser,'open',async()=> 'ws://127.0.0.1:12345/devtools/browser/fixture');
 const adapter=new XiaohongshuPublishingAdapter(browser,target);
 await adapter.prepare(f.task,[hash]);assert.equal(attached,true);assert.equal(uploads,0);assert.equal(inputs,2);
 const original={...existing};
 existing={...original,title:f.task.title,content:f.task.content};await adapter.prepare(f.task,[hash]);assert.equal(uploads,0);assert.equal(inputs,2);
 for(const patch of [{creator:false},{accountId:'wrong'},{title:'用户原文'},{content:'用户原文'},{imageKeys:[]},{imageKeys:['1'.repeat(64)]}]){
  existing={...original,...patch};await assert.rejects(adapter.prepare(f.task,[hash]));assert.equal(uploads,0);assert.equal(inputs,2);
 }
 adapter.close();
});

test('读回预览先核对站点和实际账号，再允许为平台计数聚焦标题',async()=>{
 const f=await fixture();let clicks=0;
 let form={creator:false,accountId:f.task.accountId,title:f.task.title,content:f.task.content,topics:[],imageCount:1,imageKeys:['0'.repeat(64)],imageIdentities:[]};
 const page={targetId:'target',withInputWindow:async <T>(action:()=>Promise<T>)=>action(),assertSafe:async()=>{},evaluate:async(e:string)=>e===publishingPageState?safePageSettings:form,wait:async()=>true,click:async()=>{clicks++;}};
 const adapter=new XiaohongshuPublishingAdapter({} as any);Object.assign(adapter,{requireAccount:async()=>{},connect:async()=>({page:async()=>page})});
 const preview={targetId:'target'} as any;
 await assert.rejects(adapter.inspect(f.task,preview),PublishingSafetyStop);assert.equal(clicks,0);
 form={...form,creator:true,accountId:'wrong'};await assert.rejects(adapter.inspect(f.task,preview),PublishingSafetyStop);assert.equal(clicks,0);
 form={...form,accountId:f.task.accountId};await adapter.inspect(f.task,preview);assert.equal(clicks,1);
});
test('源图在核心预检后被替换时，即使仍为静态图也在打开账号前拒绝',async()=>{
 const f=await fixture(),{createCanvas}=await import('@napi-rs/canvas');
 const canvas=createCanvas(1,1),context=canvas.getContext('2d');context.fillStyle='red';context.fillRect(0,0,1,1);const first=canvas.toBuffer('image/png');
 context.fillStyle='blue';context.fillRect(0,0,1,1);await writeFile(f.task.images[0]!,canvas.toBuffer('image/png'));
 let opens=0;const browser=new BitBrowserClient();browser.open=async()=>{opens++;throw Error('不应打开');};
 await assert.rejects(new XiaohongshuPublishingAdapter(browser).prepare(f.task,[createHash('sha256').update(first).digest('hex')]),/准备期间发生变化/);assert.equal(opens,0);
});

test('填写失败保留 preparing，重启后同一任务不重新上传', async () => {
  const f = await fixture();
  f.adapter.prepare = async () => { throw new Error('editor changed'); };
  await assert.rejects(f.service.prepare(f.task), /editor changed/);
  assert.equal((await f.service.read('sample')).status, 'preparing');
  await assert.rejects(f.service.prepare(f.task), /已存在/);
});

test('本地预检检查真实文件并生成摘要，不写发布记录或调用浏览器', async () => {
  const f = await fixture();
  const result = await inspectPublishingTask(f.task);
  assert.equal(result.images[0]!.bytes, 8);
  assert.equal(result.task.images[0], f.task.images[0]);
  assert.match(result.digest, /^[a-f0-9]{64}$/);
  assert.equal(result.images[0]!.sha256.length, 64);
  await assert.rejects(f.service.read('sample'), /ENOENT/);
  await assert.rejects(inspectPublishingTask({ ...f.task, images: [path.join(f.root, 'absent.png')] }), /图片文件无法读取/);
  await writeFile(f.task.images[0]!, '');
  await assert.rejects(inspectPublishingTask(f.task), /非空文件/);
});

test('等待上传时调用方修改原图片数组，不改变已经确认的任务快照', async () => {
  const f = await fixture();
  const original = f.task.images[0];
  const pending = f.service.prepare(f.task);
  f.task.images[0] = path.join(f.root, 'other.png');
  const record = await pending;
  assert.equal(record.task.images[0], original);
});

test('同域导航等待本次文档加载，不读取旧页就绪状态', async () => {
  let frameReads = 0;
  let documentReads = 0;
  const cdp = { send: async (method: string, params: { expression?: string }) => {
    if (method === 'Page.navigate') return { frameId: 'main', loaderId: 'new-document' };
    if (method === 'Page.getFrameTree') {
      frameReads++;
      return { frameTree: { frame: { id: 'main', loaderId: frameReads === 1 ? 'old-document' : 'new-document', url: 'https://creator.xiaohongshu.com/publish/publish' } } };
    }
    if (method === 'Runtime.evaluate') {
      if (params?.expression?.includes('const visible')) return { result: { value: null } };
      documentReads++;
      assert.equal(frameReads >= 2, true, '新文档加载前不得读取旧页并判为完成');
      assert.ok(params.expression?.includes("document.readyState === 'complete'"));
      return { result: { value: true } };
    }
    throw new Error(`unexpected ${method}`);
  } } as unknown as PublishingCdp;
  await new PublishingPage(cdp, 'tab', 'session').navigate('https://creator.xiaohongshu.com/publish/publish');
  assert.equal(frameReads, 2);
  assert.equal(documentReads, 1);
});

test('Codex 命令入口完成本地预检，并以非零退出码报告素材缺失', async () => {
  const f = await fixture();
  const taskFile = path.join(f.root, 'task.json');
  await writeFile(taskFile, JSON.stringify(f.task));
  const cwd = fileURLToPath(new URL('../../../', import.meta.url));
  const args = ['--import', 'tsx', 'scripts/browser-publish.ts', 'validate', '--task', taskFile];
  const valid = spawnSync(process.execPath, args, { cwd, encoding: 'utf8', timeout: 10_000 });
  assert.equal(valid.status, 0, valid.stderr);
  const result = JSON.parse(valid.stdout);
  assert.equal(result.status, 'valid-local-input');
  assert.equal(result.browserConnected, false);
  assert.equal(result.filesUploaded, false);
  assert.equal(result.images[0].bytes, 8);
  f.task.images[0] = path.join(f.root, 'absent.png');
  await writeFile(taskFile, JSON.stringify(f.task));
  const missing = spawnSync(process.execPath, args, { cwd, encoding: 'utf8', timeout: 10_000 });
  assert.equal(missing.status, 1);
  assert.equal(JSON.parse(missing.stderr).message, '图片文件无法读取，请核对本地路径和访问权限');
  await assert.rejects(f.service.read('sample'), /ENOENT/);
});

test('浏览器连接按编号分发乱序响应，错误与断线不泄漏远端正文', async t => {
  let socket: FakeSocket;
  const sent: { id: number; sessionId?: string }[] = [];
  class FakeSocket extends EventTarget {
    static OPEN = 1;
    readyState = 0;
    constructor() {
      super(); socket = this;
      queueMicrotask(() => { this.readyState = 1; this.dispatchEvent(new Event('open')); });
    }
    send(text: string) { sent.push(JSON.parse(text)); }
    close() { this.readyState = 3; this.dispatchEvent(new Event('close')); }
    respond(value: unknown) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(value) })); }
  }
  const originalWebSocket = globalThis.WebSocket;
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
  t.after(() => { globalThis.WebSocket = originalWebSocket; });
  const cdp = await PublishingCdp.connect('ws://127.0.0.1:12345/devtools/browser/offline');
  const first = cdp.send('Runtime.evaluate', {}, 'session-one');
  const second = cdp.send('Page.getFrameTree', {}, 'session-two');
  assert.deepEqual(sent.map(item => item.sessionId), ['session-one', 'session-two']);
  socket!.respond({ id: sent[1]!.id, result: { value: 'second' } });
  socket!.respond({ id: sent[0]!.id, result: { value: 'first' } });
  assert.deepEqual(await Promise.all([first, second]), [{ value: 'first' }, { value: 'second' }]);
  const rejected = cdp.send('Runtime.evaluate');
  socket!.respond({ id: sent[2]!.id, error: { message: 'private-response' } });
  await assert.rejects(rejected, error => error instanceof Error && !error.message.includes('private-response'));
  const disconnected = cdp.send('Runtime.evaluate');
  socket!.close();
  await assert.rejects(disconnected, /连接中断/);
  cdp.close();
});

test('换任务编号和记录目录不能绕过统一内容登记，修改图片顺序会阻止提交', async () => {
  const f = await fixture();
  const record = await f.service.prepare(f.task);
  const another = new BrowserPublishingService(path.join(f.root, 'other-state'), f.adapter, f.ledger);
  await assert.rejects(another.prepare({ ...f.task, taskId: 'another', profileId: 'other-profile' }), /相同内容/);
  f.adapter.inspect = async () => ({ ...record.preview!, imageKeys: ['1'.repeat(64)] });
  await assert.rejects(f.service.submit('sample', record.digest), /图片顺序不一致/);
  assert.equal(f.clicks(), 0);
  assert.ok((await f.ledger.status(f.task.platform, f.task.accountId)).stop);
});
test('缺少明确的发布前确认时，准备不会调用浏览器', async () => {
  const f = await fixture(); let calls = 0;
  f.adapter.prepare = async () => { calls++; throw new Error('unexpected'); };
  await assert.rejects(f.service.prepare({ ...f.task, review: undefined }), /发布前检查/);
  assert.equal(calls, 0);
});
test('账号出现安全验证后，不换内容或环境继续尝试', async () => {
  const f = await fixture(); let calls = 0;
  f.adapter.prepare = async () => { calls++; throw new PublishingSafetyStop('challenge'); };
  await assert.rejects(f.service.prepare(f.task), /安全验证/);
  await assert.rejects(f.service.prepare({ ...f.task, taskId: 'next', content: '不同内容', profileId: 'different' }), /暂停/);
  assert.equal(calls, 1);
});
test('复制已准备记录到另一目录也不能提交，旧记录缺少账本归属时拒绝', async () => {
  const f = await fixture();
  const record = await f.service.prepare(f.task), other = path.join(f.root, 'copy');
  await mkdir(other);
  await writeFile(path.join(other, 'sample.json'), await readFile(path.join(f.root, 'sample.json')));
  await assert.rejects(new BrowserPublishingService(other, f.adapter, f.ledger).submit('sample', record.digest), /归属不符/);
  const legacy = { ...record, attemptId: undefined, contentKey: undefined };
  await writeFile(path.join(f.root, 'sample.json'), JSON.stringify(legacy));
  await assert.rejects(f.service.submit('sample', record.digest), /未登记/);
  assert.equal(f.clicks(), 0);
});
test('提交账本已登记而本地落盘失败时，重开不能再次点击', async t => {
  const f = await fixture();
  const record = await f.service.prepare(f.task);
  const internal = f.service as unknown as { save(value: {status:string}): Promise<void> };
  const save = internal.save.bind(f.service);
  t.mock.method(internal, 'save', async (value: {status:string}) => { if (value.status === 'submitting') throw new Error('disk unavailable'); return save(value); });
  await assert.rejects(f.service.submit('sample', record.digest), /disk unavailable/);
  const reopened = new BrowserPublishingService(f.root, f.adapter, f.ledger);
  await assert.rejects(reopened.submit('sample', record.digest), /统一账本/);
  assert.equal((await reopened.verify('sample')).status, 'unknown');
  assert.equal(f.clicks(), 0);
});
test('同账号旧作品的标题或正文不符，也不能当作本次发布成功', async () => {
  const f = await fixture();
  const record = await f.service.prepare(f.task);
  f.adapter.verify = async () => ({ status: 'published', source: 'public-note', postId: 'b'.repeat(24), url: 'https://www.xiaohongshu.com/explore/' + 'b'.repeat(24), accountId: f.task.accountId, title: '旧作品', content: f.task.content, imageCount: 1, imageHashes: [imageHash] });
  assert.equal((await f.service.submit('sample', record.digest)).status, 'unknown');
});

test('预览即使有正确数量和合法摘要，字节不符也不能完成准备', async () => {
  const f=await fixture(), original=f.adapter.prepare;
  f.adapter.prepare=async task=>({...await original(task),imageKeys:['f'.repeat(64)]});
  await assert.rejects(f.service.prepare(f.task),/图片顺序不一致/);
  assert.equal(f.clicks(),0);
});
test('文字和数量一致的旧作品、错误图片及缺失创建回执均不能报成功', async () => {
  for(const scenario of ['old-id','wrong-bytes','no-receipt'] as const) {
    const f=await fixture();
    if(scenario==='no-receipt')f.adapter.submit=async()=>{};
    const id=(scenario==='old-id'?'b':'a').repeat(24);
    f.adapter.verify=async()=>({status:'published',source:'public-note',postId:id,url:`https://www.xiaohongshu.com/explore/${id}`,accountId:f.task.accountId,title:f.task.title,content:f.task.content,imageCount:1,imageHashes:[scenario==='wrong-bytes'?'f'.repeat(64):imageHash]});
    const record=await f.service.prepare(f.task);
    assert.equal((await f.service.submit('sample',record.digest)).status,'unknown',scenario);
    await assert.rejects(f.service.submit('sample',record.digest),/不可再次提交/);
  }
});
test('创建响应观察只识别当前正文的新建请求，编辑和未知协议不取回执', async () => {
  const f=await fixture();
  const request={url:'https://edith.xiaohongshu.com/web_api/sns/v2/note',method:'POST',postData:JSON.stringify({common:{note_id:'',title:f.task.title,desc:f.task.content}})};
  assert.equal(matchesPublishingCreateRequest(request,f.task),true);
  assert.equal(matchesPublishingCreateRequest({...request,postData:JSON.stringify({common:{note_id:'old',title:f.task.title,desc:f.task.content}})},f.task),false);
  assert.equal(matchesPublishingCreateRequest({...request,url:'https://unknown.example/web_api/sns/v2/note'},f.task),false);
  assert.equal(matchesPublishingCreateRequest(request,{...f.task,content:'不同内容'}),false);
  assert.equal(publishingCreateReceipt(JSON.stringify({success:false,code:0,data:{note_id:'a'.repeat(24)}}),'request'),undefined);
  assert.deepEqual(publishingCreateReceipt(JSON.stringify({success:true,code:0,data:{note_id:'a'.repeat(24)}}),'request'),{source:'observed-create-response',postId:'a'.repeat(24),requestId:'request'});
});

test('创建回执接受标准响应、单个成功标记缺省和 Base64 编码响应', () => {
  const id='a'.repeat(24), expected={source:'observed-create-response',postId:id,requestId:'request'};
  for(const envelope of [{success:true,code:0},{code:0},{success:true}]) {
    for(const key of ['id','noteId','note_id']) {
      const body=JSON.stringify({...envelope,data:{[key]:id}});
      assert.deepEqual(publishingCreateReceipt(body,'request'),expected);
      assert.deepEqual(publishingCreateReceipt(Buffer.from(body).toString('base64'),'request',true),expected);
    }
  }
});

test('创建回执拒绝业务失败、未知编码、无成功依据和不唯一编号，并仅报告固定原因', () => {
  const id='a'.repeat(24), secret='DO_NOT_RECORD_RESPONSE_VALUE';
  const cases:[unknown,unknown,string][]=[
    ['%%%%',true,'response-encoding-invalid'],
    ['e30=', 'true','response-encoding-invalid'],
    [Buffer.from([0xff]).toString('base64'),true,'response-encoding-invalid'],
    [undefined,false,'response-body-unavailable'],
    ['{'+secret,false,'response-json-invalid'],
    [JSON.stringify([]),false,'response-json-invalid'],
    [JSON.stringify({success:false,code:0,data:{id},secret}),false,'response-business-failed'],
    [JSON.stringify({success:true,code:1,data:{id},secret}),false,'response-business-failed'],
    [JSON.stringify({success:'true',data:{id},secret}),false,'response-business-failed'],
    [JSON.stringify({code:'0',data:{id},secret}),false,'response-business-failed'],
    [JSON.stringify({data:{id},secret}),false,'response-success-unconfirmed'],
    [JSON.stringify({success:true,data:{},secret}),false,'response-note-id-missing'],
    [JSON.stringify({success:true,data:{id:'invalid'},secret}),false,'response-note-id-invalid'],
    [JSON.stringify({success:true,data:{id:null,note_id:id},secret}),false,'response-note-id-invalid'],
    [JSON.stringify({success:true,data:{id:null},secret}),false,'response-note-id-invalid'],
    [JSON.stringify({success:true,data:{id,note_id:'b'.repeat(24)},secret}),false,'response-note-id-conflict'],
    ['中'.repeat(400_000),false,'response-body-too-large'],
    [Buffer.alloc(1024*1024+1).toString('base64'),true,'response-body-too-large'],
  ];
  for(const [body,encoded,reason] of cases) {
    const codes:string[]=[];
    assert.equal(publishingCreateReceipt(body,'request',encoded,code=>codes.push(code)),undefined,reason);
    assert.deepEqual(codes,[reason]);
    assert.doesNotMatch(JSON.stringify(codes),new RegExp(secret));
  }
  const codes:string[]=[];
  assert.equal(publishingCreateReceipt(JSON.stringify({success:true,data:{id}}),'',false,code=>codes.push(code)),undefined);
  assert.deepEqual(codes,['response-request-id-invalid']);
});

test('实际适配器将编码成功回执或具体失败原因落盘，且原任务只提交一次', async () => {
  const id='a'.repeat(24), secret='DO_NOT_RECORD_RESPONSE_VALUE';
  for(const scenario of ['encoded-success','missing-flag','conflicting-id','null-id','invalid-json','http-error']) {
    const f=await fixture();let listener:(method:string,params:any)=>void=()=>{},clicks=0;
    const body=scenario==='invalid-json'?'{'+secret:JSON.stringify({code:0,...(scenario==='missing-flag'?{}:{success:true}),data:scenario==='null-id'?{id:null,note_id:id}:{id,...(scenario==='conflicting-id'?{note_id:'b'.repeat(24)}:{})},secret});
    const page={targetId:'tab-test',withInputWindow:async<T>(action:()=>Promise<T>)=>action(),assertSafe:async()=>{},wait:async()=>true,
      evaluate:async(expression:string)=>expression===creatorAccount?f.task.accountId:expression===publishingPageState?safePageSettings:({accountId:f.task.accountId,title:f.task.title,content:f.task.content,topics:[],imageCount:1,imageKeys:[imageHash],creator:true}),
      send:async(method:string)=>method==='Network.getResponseBody'?{body:scenario==='encoded-success'?Buffer.from(body).toString('base64'):body,base64Encoded:scenario==='encoded-success'}:{},
      observe:(value:typeof listener)=>{listener=value;return()=>{};},
      click:async(_expression:string,before?:()=>Promise<void>)=>{
        if(!before)return;
        await before();clicks++;
        listener('Network.requestWillBeSent',{requestId:'create-1',request:{url:'https://edith.xiaohongshu.com/web_api/sns/v2/note',method:'POST',postData:JSON.stringify({common:{note_id:'',title:f.task.title,desc:f.task.content}})}});
        listener('Network.responseReceived',{requestId:'create-1',response:{status:scenario==='http-error'?500:200}});
        listener('Network.loadingFinished',{requestId:'create-1'});
      }};
    const adapter=new XiaohongshuPublishingAdapter({} as BitBrowserClient);
    (adapter as any).connect=async()=>({page:async()=>page});
    adapter.account=async()=>({id:f.task.accountId,name:'fixture'});
    adapter.prepare=async()=>({...await f.adapter.prepare(f.task),topics:[],pageSettings:safePageSettings});
    const service=new BrowserPublishingService(path.join(f.root,'wire-state'),adapter,f.ledger);
    const ready=await service.prepare(f.task),result=await service.submit(f.task.taskId,ready.digest);
    const success=['encoded-success','missing-flag'].includes(scenario);
    assert.equal(result.status,success?'submitting':'unknown',scenario);
    if(success) {
      assert.deepEqual(result.submissionReceipt,{source:'observed-create-response',postId:id,requestId:'create-1'});
      assert.ok(result.submissionLog?.some(e=>e.stage==='create-receipt-observed'));
    } else {
      const code=scenario==='conflicting-id'?'response-note-id-conflict':scenario==='null-id'?'response-note-id-invalid':scenario==='invalid-json'?'response-json-invalid':'response-http-unexpected';
      assert.equal(result.submissionReceipt,undefined);
      assert.deepEqual(result.submissionDiagnostics?.map(d=>d.code),[code]);
    }
    const saved=await service.read(f.task.taskId);
    assert.deepEqual(saved.submissionReceipt,result.submissionReceipt);
    assert.deepEqual(saved.submissionDiagnostics,result.submissionDiagnostics);
    assert.doesNotMatch(JSON.stringify(saved),new RegExp(secret));
    await assert.rejects(service.submit(f.task.taskId,ready.digest),/不可再次提交/);
    assert.equal(clicks,1);
  }
});
test('实际适配器只在点击后读取匹配请求的完成响应，不构造平台发布请求', async () => {
  const f=await fixture();let listener:(method:string,params:any)=>void=()=>{}, removed=false;
  const methods:string[]=[];
  const page={
    targetId:'tab-test',withInputWindow:async <T>(action:()=>Promise<T>)=>action(),assertSafe:async()=>{},wait:async()=>true,
    evaluate:async(expression:string)=>expression===creatorAccount?f.task.accountId:expression===publishingPageState?safePageSettings:({accountId:f.task.accountId,title:f.task.title,content:f.task.content,topics:[],imageCount:1,imageKeys:[imageHash],creator:true}),
    send:async(method:string)=>{methods.push(method);return method==='Network.getResponseBody'?{body:JSON.stringify({success:true,code:0,data:{note_id:'a'.repeat(24)}}),base64Encoded:false}:{};},
    observe:(value:typeof listener)=>{listener=value;return()=>{removed=true;};},
    click:async()=>{
      listener('Network.requestWillBeSent',{requestId:'create-1',request:{url:'https://edith.xiaohongshu.com/web_api/sns/v2/note',method:'POST',postData:JSON.stringify({common:{note_id:'',title:f.task.title,desc:f.task.content}})}});
      listener('Network.responseReceived',{requestId:'unrelated',response:{status:200}});
      listener('Network.loadingFinished',{requestId:'unrelated'});
      listener('Network.responseReceived',{requestId:'create-1',response:{status:200}});
      listener('Network.loadingFinished',{requestId:'create-1'});
    }
  };
  const adapter=new XiaohongshuPublishingAdapter({} as BitBrowserClient);
  (adapter as any).connect=async()=>({page:async()=>page});
  const receipt=await adapter.submit(f.task,{...await f.adapter.prepare(f.task),topics:[],pageSettings:safePageSettings});
  assert.equal(receipt?.source === 'observed-create-response' && receipt.requestId,'create-1');
  assert.deepEqual(methods,['Network.enable','Network.getResponseBody']);
  assert.equal(removed,true);
});

test('普通准备失败可重填原任务，无需解除账号暂停；提交后仍不能借此重发', async () => {
  const f = await fixture(), original = f.adapter.prepare;
  f.adapter.prepare = async () => { throw new Error('准备阶段断线'); };
  await assert.rejects(f.service.prepare(f.task), /准备阶段/);
  const record = await f.service.read(f.task.taskId);
  f.adapter.prepare = original;
  assert.equal((await f.service.retryPreparation(f.task.taskId, record.digest)).status, 'prepared');
  await f.service.submit(f.task.taskId, record.digest);
  await assert.rejects(f.service.retryPreparation(f.task.taskId, record.digest), /已进入提交/);
  assert.equal(f.clicks(), 1);
});
