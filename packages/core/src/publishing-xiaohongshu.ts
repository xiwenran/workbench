import type { PublishingAdapter, PublishingTask, PublishingPreview, PublicationEvidence, PublishingSubmissionReceipt } from './browser-publishing.js';
import { BitBrowserClient } from './publishing-bitbrowser.js';
import { PublishingCdp, type PublishingPage } from './publishing-cdp.js';
import { PublishingSafetyStop } from './publishing-safety.js';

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
const publishButton = `Array.from(document.querySelectorAll('button')).find(e => e.textContent.trim() === '发布')`;
/** 新版发布按钮在封闭组件内；通过浏览器实际可访问节点定位，仍发送普通鼠标事件。 */
export async function clickPublishingButton(page: PublishingPage) {
  await page.assertSafe();
  if(await page.evaluate(`Boolean(document.querySelector('xhs-publish-btn'))`)!==true)return page.click(publishButton);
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
  await page.send('Input.dispatchMouseEvent',{type:'mouseMoved',...point});
  await page.send('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,...point});
  await page.send('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,...point});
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
    if(typeof n.className==='string'&&n.className.split(' ').some(c=>c==='feature-guide'||c.startsWith('feature-guide__'))&&n.innerText.includes('图片可以编辑啦，快来试试吧')&&n.innerText.includes('支持裁剪图片大小、选择模版或滤镜、添加贴纸和文字')){known=true;break;}
  }
  if(!known)return false;
  const r=e.getBoundingClientRect();if(r.width<=0||r.height<=0)return false;
  for(let n=e;n;n=n.parentElement){const s=getComputedStyle(n);if(s.visibility!=='visible'||s.display==='none'||Number(s.opacity)<0.1)return false;}
  const hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);return hit&&(hit===e||e.contains(hit));
})`;
// 读取实际显示图片的字节，URL 的稳定性或图片数量不能作为素材一致的证据。
const hashImages = `async sources => {
  const hashes=[];
  for(const source of sources) {
    const u=new URL(source,location.href);
    if(!((u.protocol==='blob:' && u.origin===location.origin) || (u.protocol==='data:' && source.startsWith('data:image/')) || (u.protocol==='https:' && /(^|\\.)xhscdn\\.com$/.test(u.hostname)))) throw Error('图片来源无法核对');
    const response=await fetch(u.href,{signal:AbortSignal.timeout(15000)});
    if(!response.ok) throw Error('图片不可读取');
    const reader=response.body.getReader(), chunks=[]; let size=0;
    try { while(true) {const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>50*1024*1024)throw Error('图片过大');chunks.push(value);} }
    finally {await reader.cancel();}
    if(!size)throw Error('图片为空');
    const bytes=new Uint8Array(size);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.length;}
    hashes.push(Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))).map(b=>b.toString(16).padStart(2,'0')).join(''));
  }
  return hashes;
}`;
/** 只识别有公开源码依据的创建请求；未知协议、编辑旧笔记均保留未知。 */
export function matchesPublishingCreateRequest(request: { url?: string; method?: string; postData?: string }, task: PublishingTask) {
  try {
    const u=new URL(request.url || '');
    if(u.origin!=='https://edith.xiaohongshu.com' || u.pathname!=='/web_api/sns/v2/note' || u.search || request.method!=='POST' || !request.postData || request.postData.length>1024*1024)return false;
    const data=JSON.parse(request.postData);
    return data.common?.note_id==='' && data.common?.title===task.title && data.common?.desc===task.content;
  } catch {return false;}
}
export function publishingCreateReceipt(body: string, requestId: string): PublishingSubmissionReceipt | undefined {
  try {
    if(body.length>1024*1024 || !requestId)return;
    const data=JSON.parse(body), id=data.data?.note_id;
    if(data.success===true && data.code===0 && typeof id==='string' && /^[a-f0-9]{24}$/.test(id))return {postId:id,requestId,source:'observed-create-response'};
  } catch { /* 未知格式不能成为成功证据。 */ }
}
const currentAccount = `(() => {
  const user = window.__INITIAL_STATE__?.user;
  const raw = user?.userInfo;
  const info = raw?.value === undefined ? raw : raw.value;
  if (!info || info.guest || !(info.userId || info.user_id)) return null;
  return {id: String(info.userId || info.user_id), name: String(info.nickname || '')};
})()`;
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
  constructor(private browser: BitBrowserClient) {}
  private async connect(profileId: string) {
    if (this.cdp && this.profileId === profileId) return this.cdp;
    this.close();
    this.cdp = await PublishingCdp.connect(await this.browser.open(profileId));
    this.profileId = profileId;
    return this.cdp;
  }
  close() { this.cdp?.close(); this.cdp = undefined; this.profileId = undefined; }
  async account(profileId: string) {
    const cdp = await this.connect(profileId);
    const page = await cdp.page();
    await page.navigate('https://www.xiaohongshu.com/explore');
    const account = await page.wait<{ id: string; name: string }>(currentAccount, 15_000);
    await page.closeOwnTab();
    return account; // 出现验证或登录异常时保留页面供人工检查。
  }
  private async requireAccount(task: PublishingTask) {
    const account = await this.account(task.profileId);
    if (account.id !== task.accountId) throw new PublishingSafetyStop('identity');
    return account;
  }
  private async readForm(page: PublishingPage, task: PublishingTask) {
    await page.assertSafe();
    const form = await page.evaluate<{ accountId: string; title: string; content: string; topics: {id:string;name:string}[]; imageCount: number; imageKeys: string[]; creator: boolean }>(`(async () => {
      const items = Array.from(document.querySelectorAll('.img-preview-area .pr, .image-item'));
      const sources = items.map(e=>e.querySelector('img')?.currentSrc || e.querySelector('img')?.src || '');
      const imageKeys = sources.every(Boolean) ? await (${hashImages})(sources) : [];
      return { accountId: (${creatorAccount}), title: (${titleInput})?.value || '', content: (${publishingContentText}), topics: (${publishingTopics}),
      imageCount: items.length, imageKeys, creator: location.origin === 'https://creator.xiaohongshu.com' && location.pathname === '/publish/publish' };
    })()`);
    if (!form.creator) throw new PublishingSafetyStop('page-changed');
    if (form.accountId !== task.accountId) throw new PublishingSafetyStop('identity');
    if(JSON.stringify(form.topics.map(t=>t.name))!==JSON.stringify(publishingTopicNames(task.content)))throw new Error('话题未完整绑定或与任务不一致，保留页面并停止');
    return { accountId: form.accountId, title: form.title, content: form.content, topics:form.topics, imageCount: form.imageCount, targetId: page.targetId, imageKeys: form.imageKeys };
  }
  async prepare(task: PublishingTask): Promise<PublishingPreview> {
    await this.requireAccount(task);
    const cdp = await this.connect(task.profileId);
    const page = await cdp.page(); // 新开独立页面，不挪用用户正在编辑的标签页。
    await page.navigate('https://creator.xiaohongshu.com/publish/publish?source=official');
    if (await page.wait<string>(creatorAccount) !== task.accountId) throw new PublishingSafetyStop('identity');
    const tab = publishingImageTab;
    await page.wait(`Boolean(${tab})`);
    await page.click(tab);
    await page.wait(`Boolean(${publishingImageInput})`);
    const existing = await page.evaluate<number>(imageCount);
    if (existing) throw new Error('发布页已有图片，保留页面并停止');
    // 参考维护较新的上游，逐张提交并等预览出现，避免并行上传改变图片顺序。
    for (let index = 0; index < task.images.length; index++) {
      await page.wait(`Boolean(${publishingImageInput})`);
      await page.files(publishingImageInput, [task.images[index]!]);
      await page.wait(`(${imageCount}) === ${index + 1}`, 120_000);
    }
    await page.wait(`Boolean(${titleInput}) && Boolean(${contentInput})`);
    for (let i=0;i<2 && await page.evaluate(`Boolean(${publishingImageGuideButton})`);i++) await page.click(publishingImageGuideButton);
    await page.type(titleInput, task.title);
    await page.type(contentInput, task.content);
    for(const name of publishingTopicNames(task.content))await bindPublishingTopic(page,name);
    await page.click(titleInput); // 正常切换焦点，收起正文话题联想等输入区外浮层。
    return this.readForm(page, task);
  }
  async inspect(task: PublishingTask, preview: PublishingPreview) {
    await this.requireAccount(task);
    const cdp = await this.connect(task.profileId);
    return this.readForm(await cdp.page(preview.targetId), task);
  }
  async submit(task: PublishingTask, preview: PublishingPreview) {
    const cdp = await this.connect(task.profileId);
    const page = await cdp.page(preview.targetId);
    const final = await this.readForm(page, task);
    if (final.title !== preview.title || final.content.trim() !== preview.content.trim() || JSON.stringify(final.imageKeys) !== JSON.stringify(preview.imageKeys) || JSON.stringify(final.topics)!==JSON.stringify(preview.topics)) throw new PublishingSafetyStop('page-changed');
    // 只读监听本次普通点击产生的创建响应，不构造发布请求，也不保存请求头、正文或令牌。
    await page.send('Network.enable', { maxResourceBufferSize: 1024 * 1024, maxTotalBufferSize: 2 * 1024 * 1024 });
    let armed=false, requestId='', responseOK=false;
    let resolve!: (value: PublishingSubmissionReceipt | undefined) => void;
    const result=new Promise<PublishingSubmissionReceipt | undefined>(r=>{resolve=r;});
    const timeout=setTimeout(()=>resolve(undefined),30_000);
    const off=page.observe((method,params)=>{
      if(!armed)return;
      if(method==='Network.requestWillBeSent' && matchesPublishingCreateRequest(params.request,task)) {
        if(requestId) {requestId='ambiguous';resolve(undefined);} else requestId=params.requestId;
      }
      if(params.requestId!==requestId || requestId==='ambiguous')return;
      if(method==='Network.responseReceived') responseOK=params.response?.status===200;
      if(method==='Network.loadingFinished' && responseOK) {
        const id=requestId;
        void page.send('Network.getResponseBody',{requestId:id}).then(value=>resolve(!value.base64Encoded && typeof value.body==='string' ? publishingCreateReceipt(value.body,id) : undefined),()=>resolve(undefined));
      }
      if(method==='Network.loadingFailed')resolve(undefined);
    });
    try {armed=true;await clickPublishingButton(page);return await result;}
    finally {off();clearTimeout(timeout);}
  }
  async verify(task: PublishingTask, preview: PublishingPreview, receipt?: PublishingSubmissionReceipt): Promise<PublicationEvidence> {
    if(!receipt || receipt.source!=='observed-create-response' || !/^[a-f0-9]{24}$/.test(receipt.postId))return {status:'unknown',reason:'缺少本次创建响应，不能用旧作品链接补报成功'};
    await this.requireAccount(task);
    const cdp = await this.connect(task.profileId);
    const page = await cdp.page(preview.targetId);
    await page.assertSafe();
    // 提示与链接只提供候选编号，公开作品详情核对后才返回已发布。
    const result = await page.evaluate<{ postId?: string }>(`(() => {
      if (location.origin !== 'https://creator.xiaohongshu.com') return {};
      if (!/发布成功/.test(document.body.innerText)) return {};
      const ids = new Set(Array.from(document.querySelectorAll('a[href]')).map(a => {
        try { const u=new URL(a.href); return u.hostname === 'www.xiaohongshu.com' && u.protocol === 'https:' ? u.pathname.match(/^\\/(?:explore|discovery\\/item)\\/([a-f0-9]{24})$/)?.[1] : null; } catch { return null; }
      }).filter(Boolean));
      return ids.size === 1 ? {postId: Array.from(ids)[0]} : {};
    })()`);
    if (!result.postId || result.postId!==receipt.postId) return { status: 'unknown', reason: '页面作品链接与本次创建响应不符，请人工核对创作者中心，勿重复发布' };
    const postId = result.postId, url = `https://www.xiaohongshu.com/explore/${postId}`;
    const detail = await cdp.page();
    await detail.navigate(url);
    const evidence = await detail.wait<{ postId: string; accountId: string; title: string; content: string; imageCount: number; imageHashes: string[] }>(`(async () => {
      const note = window.__INITIAL_STATE__?.note?.noteDetailMap?.[${JSON.stringify(postId)}]?.note;
      if(!note || (note.noteId || note.note_id) !== ${JSON.stringify(postId)} || !note.user || !Array.isArray(note.imageList)) return null;
      if(typeof note.title !== 'string' || typeof note.desc !== 'string') return null;
      const sources=note.imageList.map(image=>image.urlDefault || image.url || '');
      if(!sources.every(Boolean))return null;
      const imageHashes=await (${hashImages})(sources);
      return {postId: String(note.noteId || note.note_id), accountId: String(note.user.userId || note.user.user_id || ''), title: note.title, content: note.desc, imageCount: note.imageList.length,imageHashes};
    })()`, 15_000);
    await detail.closeOwnTab();
    return { status: 'published', ...evidence, url, source: 'public-note' };
  }
}
