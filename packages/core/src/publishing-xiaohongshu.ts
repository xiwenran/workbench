import type { PublishingAdapter, PublishingTask, PublishingPreview, PublicationEvidence, PublishingSubmissionReceipt } from './browser-publishing.js';
import {open,mkdtemp,writeFile,chmod} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import { BitBrowserClient } from './publishing-bitbrowser.js';
import { PublishingCdp, type PublishingPage } from './publishing-cdp.js';
import { PublishingSafetyStop } from './publishing-safety.js';
import { PublishingBeforeClickError, submissionFailureCode, type PublishingSubmissionProgress } from './publishing-submission.js';
import {publishingPageState,publishingPageStateReady,assertPublishingPageState,configurePublishingDeclarations,type PublishingPageState} from './publishing-page-state.js';
import {publishingImageEvidence,assertStaticPublishingImage,type PublishingImageIdentity} from './publishing-image-evidence.js';
import {publishingContentsEqual} from './publishing-text-evidence.js';
import {normalizeManualPublicationReference,type ManualPublicationObservation} from './publishing-manual.js';
import {observeCreatorPublication} from './publishing-creator-verification.js';
import type {MobilePublicationReader} from './publishing-mobile-verification.js';
import type {PublishingDiagnosticCode} from './publishing-submission.js';

const titleInput = `document.querySelector('input[placeholder*="标题"]')`;
const contentInput = `document.querySelector('[contenteditable="true"][role="textbox"], .tiptap[contenteditable="true"], .ql-editor[contenteditable="true"]')`;
export const publishingTopics = `(() => Array.from((${contentInput})?.querySelectorAll('a.tiptap-topic')||[]).map(e=>{
  const topic=JSON.parse(e.getAttribute('data-topic')||'null');
  if(!topic||!/^[a-f0-9]{24}$/.test(topic.id)||typeof topic.name!=='string'||!topic.name||e.getAttribute('contenteditable')!=='false'||e.firstChild?.nodeValue!=='#'+topic.name)throw Error('话题绑定无法核对');
  return {id:topic.id,name:topic.name};
}))()`;
export function publishingTopicNames(content: string) {
  return Array.from(content.matchAll(/(?:^|\s)#([\p{L}\p{N}_-]+)/gu),m=>m[1]!);
}
export function publishingTopicOption(name: string) {
  return `Array.from(document.querySelectorAll('#creator-editor-topic-container .item')).find(e=>e.querySelector('.name')?.textContent===${JSON.stringify('#'+name)})`;
}
/** 正文话题联想可能盖住标题；先用正常键盘收起，再按可见性检查聚焦。 */
export async function focusPublishingTitle(page: PublishingPage) {
  const menuVisible = `(() => {const menu=document.querySelector('#creator-editor-topic-container');if(!menu)return false;const r=menu.getBoundingClientRect(),s=getComputedStyle(menu);return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility==='visible';})()`;
  const editorFocused = `(() => {const editor=(${contentInput});return Boolean(editor&&(document.activeElement===editor||editor.contains(document.activeElement)));})()`;
  if(await page.evaluate<boolean>(`(${menuVisible}) && (${editorFocused})`) === true) {
    await page.assertSafe();
    await page.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
    await page.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
    await page.wait(`!(${menuVisible})`,3000);
  }
  await page.click(titleInput);
}
/** 使用联想列表绑定现有普通标签，绝不把普通文字或近似名称当作成功。 */
export async function bindPublishingTopic(page: PublishingPage, name: string) {
  const bound=await page.evaluate<{id:string;name:string}[]>(publishingTopics);
  if(bound.some(t=>t.name===name))return;
  await page.click(contentInput);
  const selected=await page.evaluate<boolean>(`(()=>{
    const editor=(${contentInput}),walker=document.createTreeWalker(editor,NodeFilter.SHOW_TEXT),matches=[];let n;
    const tag=${JSON.stringify('#'+name)};
    while(n=walker.nextNode()){if(n.parentElement.closest('a.tiptap-topic'))continue;let start=0,i;while((i=n.nodeValue.indexOf(tag,start))>=0){
      const before=n.nodeValue.slice(0,i),after=n.nodeValue.slice(i+tag.length);
      if((!before||/\\s$/.test(before))&&(!after||/^\\s/.test(after)))matches.push({n,i});start=i+tag.length;
    }}
    if(matches.length!==1)return false;const {n:node,i}=matches[0],r=document.createRange();r.setStart(node,i);r.setEnd(node,i+tag.length);
    const s=getSelection();s.removeAllRanges();s.addRange(r);return s.toString()===tag;
  })()`);
  if(!selected)throw new Error(`话题「${name}」缺失或重复，保留页面并停止`);
  await page.assertSafe();await page.send('Input.insertText',{text:'#'});
  await page.send('Input.insertText',{text:name});
  try {await page.wait(`Boolean(${publishingTopicOption(name)})`,8000);}
  catch(error){await page.assertSafe();throw new Error(`未找到精确话题「${name}」，保留页面供核对`,{cause:error});}
  await page.click(publishingTopicOption(name));
  await page.wait(`(${publishingTopics}).some(t=>t.name===${JSON.stringify(name)})`);
  // 平台选中后自动补一个不换行空格；保留原任务已有的分隔符。
  const autoSpace=await page.evaluate<boolean>(`(()=>{const s=getSelection();return s?.isCollapsed&&s.anchorNode?.nodeType===3&&s.anchorOffset>0&&s.anchorNode.nodeValue[s.anchorOffset-1]==='\\u00a0';})()`);
  if(autoSpace){await page.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Backspace',code:'Backspace',windowsVirtualKeyCode:8});await page.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Backspace',code:'Backspace',windowsVirtualKeyCode:8});}
}
export const publishingContentText = `(() => {
  const editor=(${contentInput});if(!editor)return '';
  const nodes=Array.from(editor.childNodes);
  if(editor.classList.contains('tiptap')) {
    const visible=n=>{const s=getComputedStyle(n);if(s.display==='none'||s.visibility!=='visible'||Number(s.opacity)<0.1)throw Error('正文含不可核对的隐藏内容');};
    const inline=n=>{
      if(n.nodeType===3)return n.nodeValue||'';
      if(n.nodeType===1&&n.tagName==='A'&&n.classList.contains('tiptap-topic')){
        const t=JSON.parse(n.getAttribute('data-topic')||'null');visible(n);
        if(!t||!/^[a-f0-9]{24}$/.test(t.id)||typeof t.name!=='string'||n.getAttribute('contenteditable')!=='false'||n.firstChild?.nodeValue!=='#'+t.name)throw Error('话题绑定无法核对');
        const children=Array.from(n.childNodes);if(children.length!==2||children[1].nodeType!==1||children[1].tagName!=='SPAN'||children[1].className!=='content-hide'||children[1].textContent!=='[话题]#')throw Error('话题结构无法核对');
        return '#'+t.name;
      }
      if(n.nodeType!==1||!['SPAN','STRONG','B','EM','I','U','S','BR'].includes(n.tagName))throw Error('正文含未支持的嵌入结构');
      visible(n);return n.tagName==='BR'?'\\n':Array.from(n.childNodes).map(inline).join('');
    };
    if(!nodes.every(n=>n.nodeType===1&&n.tagName==='P'))throw Error('正文段落结构无法核对');
    return nodes.map(p=>{
      visible(p);let children=Array.from(p.childNodes);
      const last=children.at(-1),separator=children.at(-2);
      // 草稿恢复后的 ProseMirror 光标占位，不是用户插入的图片或正文换行。
      if(last?.nodeType===1&&last.tagName==='BR'&&last.className==='ProseMirror-trailingBreak'&&separator?.nodeType===1&&separator.tagName==='IMG'&&separator.className==='ProseMirror-separator'&&separator.getAttribute('alt')===''&&separator.attributes.length===2&&Array.from(separator.attributes).every(a=>a.name==='class'||a.name==='alt'))children=children.slice(0,-2);
      return p.textContent===''&&children.every(n=>n.nodeType===1&&n.tagName==='BR')?'':children.map(inline).join('');
    }).join('\\n');
  }
  return editor.innerText||'';
})()`;
const imageCount = `document.querySelectorAll('.img-preview-area .pr, .image-item').length`;
const publishButton = `(() => {const buttons=Array.from(document.querySelectorAll('.publish-page-publish-btn button.bg-red')).filter(e=>e.textContent.trim()==='发布');return buttons.length===1?buttons[0]:null;})()`;
/** 新版发布按钮在封闭组件内；通过浏览器实际可访问节点定位，仍发送普通鼠标事件。 */
export async function clickPublishingButton(page: PublishingPage, onProgress?: (event: PublishingSubmissionProgress) => Promise<void>) {
  let inputStarted=false;
  const intent=async()=>{await onProgress?.({stage:'pointer-intent',code:'pointer-dispatch-intent'});inputStarted=true;};
  try {
  await page.assertSafe();
  if(await page.evaluate(`Boolean(document.querySelector('xhs-publish-btn'))`)!==true){await page.click(publishButton,intent);await onProgress?.({stage:'pointer-released',code:'pointer-release-completed'});return;}
  const tree=await page.send('Accessibility.getFullAXTree');
  const buttons=(tree.nodes||[]).filter((n:any)=>!n.ignored&&n.role?.value==='button'&&n.name?.value==='发布'&&n.backendDOMNodeId);
  if(buttons.length!==1)throw new Error('发布按钮不唯一或不可访问，未点击');
  const {object}=await page.send('DOM.resolveNode',{backendNodeId:buttons[0].backendDOMNodeId});
  if(!object?.objectId)throw new Error('发布按钮无法核对，未点击');
  let point;
  try{
    const result=await page.send('Runtime.callFunctionOn',{objectId:object.objectId,returnByValue:true,functionDeclaration:`function(){
      const host=this.getRootNode().host,root=this.getRootNode();
      if(location.origin!=='https://creator.xiaohongshu.com'||location.pathname!=='/publish/publish'||this.tagName!=='BUTTON'||this.textContent.trim()!=='发布'||this.disabled||this.getAttribute('aria-disabled')==='true'||host?.tagName!=='XHS-PUBLISH-BTN'||host.getAttribute('is-publish')==='false'||host.getAttribute('submit-disabled')==='true'||host.getAttribute('submit-loading')==='true')return null;
      for(let n=this;n;n=n.parentElement||n.getRootNode().host){const s=getComputedStyle(n);if(s.display==='none'||s.visibility!=='visible'||Number(s.opacity)<0.1)return null;}
      const r=this.getBoundingClientRect();if(r.width<=0||r.height<=0)return null;const x=r.x+r.width/2,y=r.y+r.height/2;
      const hit=root.elementFromPoint(x,y);return document.elementFromPoint(x,y)===host&&hit&&(hit===this||this.contains(hit))?{x,y}:null;
    }`});
    if(!result.exceptionDetails)point=result.result?.value;
  }finally{await page.send('Runtime.releaseObject',{objectId:object.objectId});}
  if(!point||!Number.isFinite(point.x)||!Number.isFinite(point.y))throw new Error('发布按钮被遮挡或不可点击，未点击');
  await page.assertSafe();
  await intent();
  await page.send('Input.dispatchMouseEvent',{type:'mouseMoved',...point});
  await page.send('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,...point});
  await page.send('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,...point});
  await onProgress?.({stage:'pointer-released',code:'pointer-release-completed'});
  } catch(error) {
    if(!inputStarted)throw new PublishingBeforeClickError(error instanceof PublishingSafetyStop?submissionFailureCode(error):'target-unavailable');
    throw error;
  }
}
export const publishingImageInput = `Array.from(document.querySelectorAll('input[type="file"]')).find(e => /(?:^|,)(?:image\\/[^,]*|\\.(?:png|jpe?g|webp))(?:,|$)/i.test(e.accept.replace(/\\s/g,'')))`;
export const publishingImageTab = `Array.from(document.querySelectorAll('div.creator-tab')).find(e => {
  const r=e.getBoundingClientRect();if(e.textContent.trim()!=='上传图文'||r.x<0||r.y<0||r.width<=0||r.height<=0)return false;
  for(let n=e;n;n=n.parentElement){const s=getComputedStyle(n);if(s.visibility!=='visible'||s.display==='none'||Number(s.opacity)<0.1)return false;}
  const hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);return hit&&(hit===e||e.contains(hit));
})`;
export const publishingImageGuideButton = `Array.from(document.querySelectorAll('button.feature-guide__btn')).find(e=>{
  if(!/^(?:我知道了|知道了|关闭提示|完成引导|跳过引导)$/.test(e.textContent.trim()))return false;
  let known=false,n=e.parentElement;
  for(let i=0;n&&i<6&&n.tagName!=='BODY'&&n.tagName!=='HTML';i++,n=n.parentElement){
    if(typeof n.className==='string'&&n.className.split(/\\s+/).includes('feature-guide')&&['支持裁剪图片大小、选择模版或滤镜、添加贴纸和文字','你可以通过AI修改图片、裁剪图片大小、选择模版或滤镜、添加贴纸和文字'].some(text=>n.innerText.replace(/\\s+/g,'')===('图片可以编辑啦，快来试试吧'+text+e.textContent.trim()).replace(/\\s+/g,''))){known=true;break;}
  }
  if(!known)return false;
  const r=e.getBoundingClientRect();if(r.width<=0||r.height<=0)return false;
  for(let n=e;n;n=n.parentElement){const s=getComputedStyle(n);if(s.visibility!=='visible'||s.display==='none'||Number(s.opacity)<0.1)return false;}
  const hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);return hit&&(hit===e||e.contains(hit));
})`;
/** 只识别有公开源码依据的创建请求；未知协议、编辑旧笔记均保留未知。 */
export function matchesPublishingCreateRequest(request: { url?: string; method?: string; postData?: string }, task: PublishingTask) {
  try {
    const u=new URL(request.url || '');
    if(u.origin!=='https://edith.xiaohongshu.com' || u.pathname!=='/web_api/sns/v2/note' || u.search || request.method!=='POST' || !request.postData || request.postData.length>1024*1024)return false;
    const data=JSON.parse(request.postData);
    // 当前官方 customParser 将空 <p></p> 序列化成制表符加换行；其他空白仍精确比较。
    const platformParagraphs=task.content.replace(/\r\n/g,'\n').replace(/\n(?=\n)/g,'\n\t');
    return data.common?.note_id==='' && data.common?.title===task.title &&
      (publishingContentsEqual(task.content,data.common?.desc)||publishingContentsEqual(platformParagraphs,data.common?.desc));
  } catch {return false;}
}
export function publishingCreateRequestDiagnostic(request:{url?:string;method?:string;postData?:string},task:PublishingTask):PublishingDiagnosticCode|undefined {
  let u:URL;try{u=new URL(request.url||'');}catch{return;}
  if(u.origin!=='https://edith.xiaohongshu.com'||request.method!=='POST'||!u.pathname.includes('/note'))return;
  if(u.pathname!=='/web_api/sns/v2/note')return 'request-shape-unrecognized';
  if(u.search)return 'request-query-present';
  if(!request.postData||request.postData.length>1024*1024)return 'request-body-unavailable';
  try{JSON.parse(request.postData);}catch{return 'request-json-invalid';}
  if(!matchesPublishingCreateRequest(request,task))return 'request-content-mismatch';
}
export function publishingCreateReceipt(body: unknown, requestId: string, base64Encoded: unknown = false, onFailure?: (code: PublishingDiagnosticCode) => void): PublishingSubmissionReceipt | undefined {
  const fail=(code:PublishingDiagnosticCode)=>{onFailure?.(code);return undefined;};
  const maxBytes=1024*1024;
  if(!requestId)return fail('response-request-id-invalid');
  if(typeof body!=='string')return fail('response-body-unavailable');
  if(typeof base64Encoded!=='boolean')return fail('response-encoding-invalid');
  let text=body;
  if(base64Encoded){
    if(body.length>4*Math.ceil(maxBytes/3))return fail('response-body-too-large');
    const bytes=Buffer.from(body,'base64');
    if(bytes.toString('base64')!==body)return fail('response-encoding-invalid');
    if(bytes.byteLength>maxBytes)return fail('response-body-too-large');
    try{text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);}
    catch{return fail('response-encoding-invalid');}
  }
  if(Buffer.byteLength(text,'utf8')>maxBytes)return fail('response-body-too-large');
  let data:Record<string,unknown>;
  try{data=JSON.parse(text);}catch{return fail('response-json-invalid');}
  if(!data||typeof data!=='object'||Array.isArray(data))return fail('response-json-invalid');
  // 官方客户端允许 success 缺省；出现的标记须一致，且至少保留一个明确成功信号。
  if(data.success!==undefined&&data.success!==true||data.code!==undefined&&data.code!==0)return fail('response-business-failed');
  if(data.success!==true&&data.code!==0)return fail('response-success-unconfirmed');
  if(!data.data||typeof data.data!=='object'||Array.isArray(data.data))return fail('response-note-id-missing');
  const payload=data.data as Record<string,unknown>;
  const ids=[payload.id,payload.noteId,payload.note_id].filter(v=>v!==undefined);
  if(!ids.length)return fail('response-note-id-missing');
  const id=ids[0];
  if(typeof id!=='string'||ids.some(value=>typeof value!=='string'||!/^[a-f0-9]{24}$/.test(value)))return fail('response-note-id-invalid');
  if(ids.some(value=>value!==id))return fail('response-note-id-conflict');
  return {postId:id,requestId,source:'observed-create-response'};
}
export const creatorAccount = `(() => {
  if(location.origin !== 'https://creator.xiaohongshu.com') return '';
  const raw=window.__INITIAL_STATE__?.user?.userInfo, info=raw?.value===undefined?raw:raw.value;
  const ids=new Set();
  const add=user=>{const id=user&&!user.guest&&(user.userId||user.user_id);if(typeof id==='string'&&/^[a-f0-9]{24}$/.test(id))ids.add(id);};
  add(info);
  // 当前创作者站点的已登录账号公开信息；只读取 UID，不读取登录凭据。
  for(const root of document.querySelectorAll('#app,#root,[data-v-app]')) add(root.__vue_app__?.config?.globalProperties?.$store?.state?.Auth?.userInfo);
  for(const a of document.querySelectorAll('header a[href*="/user/profile/"], .user-info a[href*="/user/profile/"], .creator-header a[href*="/user/profile/"]')) {
    try {const u=new URL(a.href), match=u.pathname.match(/^\\/user\\/profile\\/([a-f0-9]{24})$/);if(u.protocol==='https:'&&u.hostname==='www.xiaohongshu.com'&&match)ids.add(match[1]);} catch {}
  }
  return ids.size===1 ? Array.from(ids)[0] : '';
})()`;

/** 全新适配器，不引入知发旧发布模块、指纹规避或平台私有发布 API。 */
export class XiaohongshuPublishingAdapter implements PublishingAdapter {
  private cdp?: PublishingCdp;
  private profileId?: string;
  private ownPages = new Map<string, { profileId: string; cdp: PublishingCdp; page?: PublishingPage; close?: Promise<void> }>();
  constructor(private browser: BitBrowserClient, private existingPreparationTarget?: string,private mobileReader?:MobilePublicationReader) {
    if(existingPreparationTarget&&!/^[A-Fa-f0-9]{32}$/.test(existingPreparationTarget))throw new Error('原准备页编号无效');
  }
  private async connect(profileId: string) {
    if (this.cdp && this.profileId === profileId) return this.cdp;
    this.close();
    this.cdp = await PublishingCdp.connect(await this.browser.open(profileId));
    this.profileId = profileId;
    return this.cdp;
  }
  close() { this.cdp?.close(); this.cdp = undefined; this.profileId = undefined; }
  private async trackedCommands<T>(profileId: string, cdp: PublishingCdp, action: () => Promise<T>) {
    const send = cdp.send;
    // 本实例串行操作期间局部记录原 helper 的结果，保留 page()/closeOwnTab() 契约。
    cdp.send = async (...args: Parameters<PublishingCdp['send']>) => {
      const result = await send.call(cdp, ...args);
      if (args[0] === 'Target.createTarget') {
        if (typeof result.targetId !== 'string' || !result.targetId) throw new Error('浏览器未返回页面编号，无法记录临时页归属');
        this.ownPages.set(result.targetId, { profileId, cdp }); // attach 失败前已登记。
      }
      if (args[0] === 'Target.closeTarget' && result.success !== true) throw new Error('本次临时页未确认关闭，请检查保留的页面');
      return result;
    };
    try { return await action(); }
    finally { cdp.send = send; }
  }
  private async createPage(profileId: string, cdp: PublishingCdp) {
    const page = await this.trackedCommands(profileId, cdp, () => cdp.page());
    const owned = this.ownPages.get(page.targetId);
    if (owned) owned.page = page;
    return page;
  }
  private closeTrackedPage(targetId: string) {
    const owned = this.ownPages.get(targetId);
    if (!owned) return Promise.resolve();
    // 标准 CDP 只关闭已记录的目标；attach 失败时仍可直接释放目标。
    owned.close ??= this.trackedCommands(owned.profileId, owned.cdp, async () => {
      if (owned.page) await owned.page.closeOwnTab();
      else await owned.cdp.send('Target.closeTarget', { targetId });
    });
    return owned.close;
  }
  async release(task: PublishingTask, _preview?: PublishingPreview) {
    let failed = false;
    for (const [targetId, owned] of this.ownPages) {
      if (owned.profileId !== task.profileId) continue;
      try { await this.closeTrackedPage(targetId); }
      catch { failed = true; }
    }
    if (failed) throw new Error('本次临时页关闭结果未知，未重复关闭，请检查页面状态');
    await this.browser.release(task.profileId);
  }
  async account(profileId: string) {
    const cdp = await this.connect(profileId);
    const page = await this.createPage(profileId, cdp);
    await page.navigate('https://creator.xiaohongshu.com/new/note-manager');
    const account = await page.wait<{ id: string; name: string }>(`(() => {
      const auth=Array.from(document.querySelectorAll('#app,#root,[data-v-app]')).map(root=>root.__vue_app__?.config?.globalProperties?.$store?.state?.Auth?.userInfo);
      if(auth.some(user=>user?.guest===true))return null;
      const id=(${creatorAccount});
      if(!id)return null;
      const raw=window.__INITIAL_STATE__?.user?.userInfo;
      const candidates=[raw?.value===undefined?raw:raw.value,...auth];
      const named=candidates.find(user=>user&&!user.guest&&(user.userId||user.user_id)===id&&typeof user.nickname==='string');
      return {id,name:named?.nickname||''};
    })()`, 15_000);
    if (this.ownPages.has(page.targetId)) await this.closeTrackedPage(page.targetId);
    else await page.closeOwnTab();
    return account;
  }
  private async requireAccount(task: PublishingTask) {
    const account = await this.account(task.profileId);
    if (account.id !== task.accountId) throw new PublishingSafetyStop('identity');
    return account;
  }
  private async readForm(page: PublishingPage, task: PublishingTask) {
    await page.assertSafe();
    const form = await page.evaluate<{ accountId: string; title: string; content: string; topics: {id:string;name:string}[]; imageCount: number; imageKeys: string[]; imageIdentities:PublishingImageIdentity[]; creator: boolean }>(`(async () => {
      const accountId=(${creatorAccount}),creator=location.origin==='https://creator.xiaohongshu.com'&&location.pathname==='/publish/publish';
      if(!creator||accountId!==${JSON.stringify(task.accountId)})return {accountId,creator:creator,title:'',content:'',topics:[],imageCount:0,imageKeys:[],imageIdentities:[]};
      const items = Array.from(document.querySelectorAll('.img-preview-area .pr, .image-item'));
      const sources = items.map(e=>e.querySelector('img')?.currentSrc || e.querySelector('img')?.src || '');
      const imageIdentities = sources.every(Boolean) ? await (${publishingImageEvidence})(sources) : [];
      const imageKeys=imageIdentities.map(i=>i.sha256);
      return { accountId, title: (${titleInput})?.value || '', content: (${publishingContentText}), topics: (${publishingTopics}),
      imageCount: items.length, imageKeys, imageIdentities, creator:creator };
    })()`);
    if (!form.creator) throw new PublishingSafetyStop('page-changed');
    if (form.accountId !== task.accountId) throw new PublishingSafetyStop('identity');
    if(JSON.stringify(form.topics.map(t=>t.name))!==JSON.stringify(publishingTopicNames(task.content)))throw new Error('话题未完整绑定或与任务不一致，保留页面并停止');
    const pageSettings=await page.withInputWindow(async()=>{
      await focusPublishingTitle(page); // 身份核对后聚焦，平台标题计数仅在标题聚焦时显示。
      await page.wait(publishingPageStateReady,3000);
      const state=await page.evaluate<PublishingPageState>(publishingPageState);assertPublishingPageState(task,state);return state;
    },true);
    return { accountId: form.accountId, title: form.title, content: form.content, topics:form.topics, pageSettings, imageCount: form.imageCount, targetId: page.targetId, imageKeys: form.imageKeys,imageIdentities:form.imageIdentities };
  }
  async prepare(task: PublishingTask, imageHashes?:readonly string[]): Promise<PublishingPreview> {
    if(task.review?.aiGenerated&&task.review?.commercial)throw new Error('AI 与商业同时为是时，平台单项声明尚需人工核对，未上传或发布');
    if(imageHashes&&(imageHashes.length!==task.images.length||imageHashes.some(h=>!/^[a-f0-9]{64}$/.test(h))))throw new Error('原图摘要不完整，未连接账号或上传');
    // 逐张、限额读取；不让伪装扩展名或多帧素材先上传后才被核验拒绝。
    let snapshotDirectory='';const uploadFiles:string[]=[];
    for(const source of task.images){
      const file=await open(source,'r');
      try{
        const info=await file.stat();if(!info.isFile()||info.size<1||info.size>50*1024*1024)throw new Error('图片须为非空文件且不超过 50 MiB');
        let size=0;const chunks:Buffer[]=[];
        for await(const chunk of file.createReadStream({autoClose:false})){size+=chunk.length;if(size>50*1024*1024)throw new Error('素材读取时超过 50 MiB，未连接账号或上传');chunks.push(chunk);}
        const bytes=Buffer.concat(chunks,size);assertStaticPublishingImage(bytes);
        if(imageHashes&&createHash('sha256').update(bytes).digest('hex')!==imageHashes[uploadFiles.length])throw new Error('素材在准备期间发生变化，未连接账号或上传');
        if(!snapshotDirectory)snapshotDirectory=await mkdtemp(path.join(tmpdir(),'publishing-upload-'));
        const destination=path.join(snapshotDirectory,`${uploadFiles.length+1}${path.extname(source).toLowerCase()}`);
        await writeFile(destination,bytes,{flag:'wx',mode:0o400});uploadFiles.push(destination);
      }finally{await file.close();}
    }
    await writeFile(path.join(snapshotDirectory,'manifest.json'),JSON.stringify({taskId:task.taskId,files:uploadFiles.map(f=>path.basename(f)),purpose:'validated-upload-source'},null,2),{flag:'wx',mode:0o400});
    await chmod(snapshotDirectory,0o500);
    await this.requireAccount(task);
    const cdp = await this.connect(task.profileId);
    const page = this.existingPreparationTarget ? await cdp.page(this.existingPreparationTarget) : await this.createPage(task.profileId, cdp); // 原准备页不归本适配器创建，不纳入关闭清单。
    if(!this.existingPreparationTarget)await page.navigate('https://creator.xiaohongshu.com/publish/publish?source=official&target=image');
    if (await page.wait<string>(creatorAccount) !== task.accountId) throw new PublishingSafetyStop('identity');
    let existingText:{title:string;content:string}|undefined;
    if(this.existingPreparationTarget){
      if(!imageHashes)throw new Error('恢复原页需要完整图片摘要');
      await page.assertSafe();
      const existing=await page.evaluate<{creator:boolean;accountId:string;title:string;content:string;imageKeys:string[]}>(`(async()=>({resume:true,
        creator:location.origin==='https://creator.xiaohongshu.com'&&location.pathname==='/publish/publish',accountId:(${creatorAccount}),
        title:(${titleInput})?.value||'',content:(${publishingContentText}),
        imageKeys:(await (${publishingImageEvidence})(Array.from(document.querySelectorAll('.img-preview-area .pr,.image-item')).map(e=>e.querySelector('img')?.currentSrc||e.querySelector('img')?.src||''))).map(i=>i.sha256)
      }))()`);
      if(!existing.creator||existing.accountId!==task.accountId)throw new PublishingSafetyStop('identity');
      if(existing.title.trim()&&existing.title!==task.title||existing.content.trim()&&!publishingContentsEqual(task.content,existing.content))throw new Error('原准备页已有不匹配文字，保留原页并停止');
      if(JSON.stringify(existing.imageKeys)!==JSON.stringify(imageHashes))throw new Error('原准备页图片与原任务不一致，停止恢复');
      existingText=existing;
    }
    return page.withInputWindow(async()=>{
    if(!this.existingPreparationTarget){
      const tab = publishingImageTab;
      await page.wait(`Boolean(${tab})`);
      await page.click(tab);
      await page.wait(`Boolean(${publishingImageInput})`);
      const existing = await page.evaluate<number>(imageCount);
      if (existing) throw new Error('发布页已有图片，保留页面并停止');
      // 逐张提交并等预览出现，避免并行上传改变图片顺序。
      for (let index = 0; index < task.images.length; index++) {
        await page.wait(`Boolean(${publishingImageInput})`);
        await page.files(publishingImageInput, [uploadFiles[index]!]);
        await page.wait(`(${imageCount}) === ${index + 1}`, 120_000);
      }
    }
    await page.wait(`Boolean(${titleInput}) && Boolean(${contentInput})`);
    for (let i=0;i<2 && await page.evaluate(`Boolean(${publishingImageGuideButton})`);i++) {await page.click(publishingImageGuideButton);await page.wait(`!Boolean(${publishingImageGuideButton})`,5000);}
    if(!existingText?.title.trim())await page.type(titleInput, task.title);
    if(!existingText?.content.trim())await page.type(contentInput, task.content, publishingContentText);
    await focusPublishingTitle(page); // 先收起输入触发的话题联想，再逐项绑定。
    for(const name of publishingTopicNames(task.content))await bindPublishingTopic(page,name);
    await configurePublishingDeclarations(page,task);
    await focusPublishingTitle(page); // 正常切换焦点，收起正文话题联想等输入区外浮层。
    return {...await this.readForm(page, task),uploadSnapshot:{directory:snapshotDirectory,files:uploadFiles}};
    },true);
  }
  async inspect(task: PublishingTask, preview: PublishingPreview) {
    await this.requireAccount(task);
    const cdp = await this.connect(task.profileId);
    return this.readForm(await cdp.page(preview.targetId), task);
  }
  async submit(task: PublishingTask, preview: PublishingPreview, onProgress?: (event: PublishingSubmissionProgress)=>Promise<void>,onDiagnostic?:(code:PublishingDiagnosticCode)=>Promise<void>) {
    let pointerIntent=false;
    const progress=async(event:PublishingSubmissionProgress)=>{await onProgress?.(event);if(event.stage==='pointer-intent')pointerIntent=true;};
    try {
    const cdp = await this.connect(task.profileId);
    const page = await cdp.page(preview.targetId);
    await page.assertSafe();
    if(await page.evaluate<string>(creatorAccount)!==task.accountId)throw new PublishingSafetyStop('identity');
    return await page.withInputWindow(async()=>{
    const final = await this.readForm(page, task);
    if (final.title !== preview.title || final.content !== preview.content || JSON.stringify(final.imageKeys) !== JSON.stringify(preview.imageKeys) || JSON.stringify(final.topics)!==JSON.stringify(preview.topics)||JSON.stringify(final.pageSettings)!==JSON.stringify(preview.pageSettings)||JSON.stringify(final.imageIdentities)!==JSON.stringify(preview.imageIdentities)) throw new PublishingSafetyStop('page-changed');
    await progress({stage:'validated',code:'validation-passed'});
    // 只读监听本次普通点击产生的创建响应，不构造发布请求，也不保存请求头、正文或令牌。
    await page.send('Network.enable', { maxResourceBufferSize: 1024 * 1024, maxTotalBufferSize: 2 * 1024 * 1024 });
    let armed=false, requestId='', responseOK=false,receiptRead=false;
    let observations=Promise.resolve();
    let resolve!: (value: PublishingSubmissionReceipt | undefined) => void;
    const result=new Promise<PublishingSubmissionReceipt | undefined>(r=>{resolve=r;});
    const diagnostics=new Set<PublishingDiagnosticCode>();
    const diagnose=(code:PublishingDiagnosticCode)=>{if(diagnostics.has(code))return;diagnostics.add(code);observations=observations.then(()=>onDiagnostic?.(code));void observations.catch(()=>resolve(undefined));};
    const timeout=setTimeout(()=>{diagnose('receipt-timeout');void observations.then(()=>resolve(undefined),()=>resolve(undefined));},30_000);
    const off=page.observe((method,params)=>{
      if(!armed)return;
      if(method==='Network.requestWillBeSent'){const code=publishingCreateRequestDiagnostic(params.request||{},task);if(code)diagnose(code);}
      if(method==='Network.requestWillBeSent' && matchesPublishingCreateRequest(params.request,task)) {
        if(requestId) {requestId='ambiguous';resolve(undefined);} else {
          requestId=params.requestId;
          observations=observations.then(()=>progress({stage:'create-request-observed',code:'create-request-seen'}));
          void observations.catch(()=>resolve(undefined));
        }
      }
      if(params.requestId!==requestId || requestId==='ambiguous')return;
      if(method==='Network.responseReceived'){
        responseOK=params.response?.status===200;
        if(!responseOK){diagnose('response-http-unexpected');void observations.then(()=>resolve(undefined),()=>resolve(undefined));}
      }
      if(method==='Network.loadingFinished' && responseOK&&!receiptRead) {
        receiptRead=true;
        const id=requestId;
        observations=observations.then(async()=>{
          let value;try{value=await page.send('Network.getResponseBody',{requestId:id});}catch{await onDiagnostic?.('response-read-failed');resolve(undefined);return;}
          let reason:PublishingDiagnosticCode|undefined;
          const receipt=publishingCreateReceipt(value.body,id,typeof value.base64Encoded==='boolean'?value.base64Encoded:null,code=>{reason=code;});
          if(receipt)await progress({stage:'create-receipt-observed',code:'create-receipt-seen'});
          else await onDiagnostic?.(reason??'response-shape-unrecognized');
          resolve(receipt);
        });void observations.catch(()=>resolve(undefined));
      }
      if(method==='Network.loadingFailed'){diagnose('request-loading-failed');void observations.then(()=>resolve(undefined),()=>resolve(undefined));}
    });
    try {armed=true;await clickPublishingButton(page,progress);const receipt=await result;await observations;return receipt;}
    finally {off();clearTimeout(timeout);}
    },true);
    }catch(error){
      if(!pointerIntent)throw new PublishingBeforeClickError(error instanceof PublishingSafetyStop?submissionFailureCode(error):error instanceof PublishingBeforeClickError?error.code:'preflight-failed');
      throw error;
    }
  }
  async verify(task: PublishingTask, preview: PublishingPreview, receipt?: PublishingSubmissionReceipt): Promise<PublicationEvidence> {
    if(!receipt || receipt.source!=='observed-create-response' || !/^[a-f0-9]{24}$/.test(receipt.postId))return {status:'unknown',reason:'缺少本次创建响应，不能用旧作品链接补报成功'};
    return {status:'pending',taskId:receipt.postId,accountId:task.accountId,source:'xiaohongshu-create-response',providerStatus:'accepted'};
  }
  async observeManualPublication(task:PublishingTask,reference:string):Promise<ManualPublicationObservation> {
    const postId=normalizeManualPublicationReference(reference);
    return {status:'pending',postId};
  }
  async observeCreatorPublication(task:PublishingTask,submittedAt:string,expectedPostId?:string){
    return observeCreatorPublication(await this.connect(task.profileId),task,creatorAccount,submittedAt,expectedPostId);
  }
  async observeMobilePublication(_task:PublishingTask,postId:string){
    if(!/^[a-f0-9]{24}$/.test(postId))throw new Error('作品编号无效');
    if(!this.mobileReader)throw new Error('虚拟手机查看入口尚未接入，未改用比特浏览器');
    return this.mobileReader(postId);
  }
}
