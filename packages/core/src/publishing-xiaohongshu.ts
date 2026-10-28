import type { PublishingAdapter, PublishingTask, PublishingPreview, PublicationEvidence, PublishingSubmissionReceipt } from './browser-publishing.js';
import { BitBrowserClient } from './publishing-bitbrowser.js';
import { PublishingCdp, type PublishingPage } from './publishing-cdp.js';
import { PublishingSafetyStop } from './publishing-safety.js';

const titleInput = `document.querySelector('input[placeholder*="标题"]')`;
const contentInput = `document.querySelector('[contenteditable="true"][role="textbox"], .tiptap[contenteditable="true"], .ql-editor[contenteditable="true"]')`;
const imageCount = `document.querySelectorAll('.img-preview-area .pr, .image-item').length`;
const publishButton = `Array.from(document.querySelectorAll('button')).find(e => e.textContent.trim() === '发布')`;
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
    const form = await page.evaluate<{ accountId: string; title: string; content: string; imageCount: number; imageKeys: string[]; creator: boolean }>(`(async () => {
      const items = Array.from(document.querySelectorAll('.img-preview-area .pr, .image-item'));
      const sources = items.map(e=>e.querySelector('img')?.currentSrc || e.querySelector('img')?.src || '');
      const imageKeys = sources.every(Boolean) ? await (${hashImages})(sources) : [];
      return { accountId: (${creatorAccount}), title: (${titleInput})?.value || '', content: (${contentInput})?.innerText || '',
      imageCount: items.length, imageKeys, creator: location.origin === 'https://creator.xiaohongshu.com' && location.pathname === '/publish/publish' };
    })()`);
    if (!form.creator) throw new PublishingSafetyStop('page-changed');
    if (form.accountId !== task.accountId) throw new PublishingSafetyStop('identity');
    return { accountId: form.accountId, title: form.title, content: form.content, imageCount: form.imageCount, targetId: page.targetId, imageKeys: form.imageKeys };
  }
  async prepare(task: PublishingTask): Promise<PublishingPreview> {
    await this.requireAccount(task);
    const cdp = await this.connect(task.profileId);
    const page = await cdp.page(); // 新开独立页面，不挪用用户正在编辑的标签页。
    await page.navigate('https://creator.xiaohongshu.com/');
    await page.navigate('https://creator.xiaohongshu.com/publish/publish?source=official');
    if (await page.wait<string>(creatorAccount) !== task.accountId) throw new PublishingSafetyStop('identity');
    const tab = `Array.from(document.querySelectorAll('div.creator-tab')).find(e => {
      const r=e.getBoundingClientRect(); return e.textContent.trim()==='上传图文' && r.x>=0 && r.y>=0 && r.width>0 && r.height>0;
    })`;
    await page.wait(`Boolean(${tab})`);
    await page.click(tab);
    await page.wait(`Boolean(document.querySelector('input[type="file"][accept*="image"]'))`);
    const existing = await page.evaluate<number>(imageCount);
    if (existing) throw new Error('发布页已有图片，保留页面并停止');
    // 参考维护较新的上游，逐张提交并等预览出现，避免并行上传改变图片顺序。
    for (let index = 0; index < task.images.length; index++) {
      await page.wait(`Boolean(document.querySelector('input[type="file"][accept*="image"]'))`);
      await page.files(`document.querySelector('input[type="file"][accept*="image"]')`, [task.images[index]!]);
      await page.wait(`(${imageCount}) === ${index + 1}`, 120_000);
    }
    await page.wait(`Boolean(${titleInput}) && Boolean(${contentInput})`);
    await page.type(titleInput, task.title);
    await page.type(contentInput, task.content);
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
    if (final.title !== preview.title || final.content.trim() !== preview.content.trim() || JSON.stringify(final.imageKeys) !== JSON.stringify(preview.imageKeys)) throw new PublishingSafetyStop('page-changed');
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
    try {armed=true;await page.click(publishButton);return await result;}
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
