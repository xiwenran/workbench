import type { PublishingAdapter, PublishingTask, PublishingPreview, PublicationEvidence } from './browser-publishing.js';
import { BitBrowserClient } from './publishing-bitbrowser.js';
import { PublishingCdp, type PublishingPage } from './publishing-cdp.js';

const titleInput = `document.querySelector('input[placeholder*="标题"]')`;
const contentInput = `document.querySelector('[contenteditable="true"][role="textbox"], .tiptap[contenteditable="true"], .ql-editor[contenteditable="true"]')`;
const imageCount = `document.querySelectorAll('.img-preview-area .pr, .image-item').length`;
const publishButton = `Array.from(document.querySelectorAll('button')).find(e => e.textContent.trim() === '发布')`;
const currentAccount = `(() => {
  const user = window.__INITIAL_STATE__?.user;
  const raw = user?.userInfo;
  const info = raw?.value === undefined ? raw : raw.value;
  if (!info || info.guest || !(info.userId || info.user_id)) return null;
  return {id: String(info.userId || info.user_id), name: String(info.nickname || '')};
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
    try {
      await page.navigate('https://www.xiaohongshu.com/explore');
      return await page.wait<{ id: string; name: string }>(currentAccount, 15_000);
    } finally { await page.closeOwnTab(); }
  }
  private async requireAccount(task: PublishingTask) {
    const account = await this.account(task.profileId);
    if (account.id !== task.accountId) throw new Error('小红书登录账号与任务不一致，已停止');
    return account;
  }
  private async readForm(page: PublishingPage, task: PublishingTask) {
    const form = await page.evaluate<{ title: string; content: string; imageCount: number; creator: boolean }>(`(() => ({
      title: (${titleInput})?.value || '', content: (${contentInput})?.innerText || '',
      imageCount: ${imageCount}, creator: location.origin === 'https://creator.xiaohongshu.com' && location.pathname === '/publish/publish'
    }))()`);
    if (!form.creator) throw new Error('原发布页已导航离开，不能继续提交');
    return { accountId: task.accountId, title: form.title, content: form.content, imageCount: form.imageCount, targetId: page.targetId };
  }
  async prepare(task: PublishingTask): Promise<PublishingPreview> {
    await this.requireAccount(task);
    const cdp = await this.connect(task.profileId);
    const page = await cdp.page(); // 新开独立页面，不挪用用户正在编辑的标签页。
    await page.navigate('https://creator.xiaohongshu.com/');
    await page.navigate('https://creator.xiaohongshu.com/publish/publish?source=official');
    const tab = `Array.from(document.querySelectorAll('div.creator-tab')).find(e => {
      const r=e.getBoundingClientRect(); return e.textContent.trim()==='上传图文' && r.x>=0 && r.y>=0 && r.width>0 && r.height>0;
    })`;
    await page.wait(`Boolean(${tab})`);
    await page.click(tab);
    await page.wait(`Boolean(document.querySelector('input[type="file"][accept*="image"]'))`);
    const existing = await page.evaluate<number>(imageCount);
    if (existing) throw new Error('发布页已有图片，保留页面并停止');
    await page.files(`document.querySelector('input[type="file"][accept*="image"]')`, task.images);
    await page.wait(`(${imageCount}) === ${task.images.length}`, 120_000);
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
    // 这里只执行一次普通按钮点击，调用前由业务核心核对确认摘要及完整预览。
    await page.click(publishButton);
  }
  async verify(task: PublishingTask, preview: PublishingPreview): Promise<PublicationEvidence> {
    await this.requireAccount(task);
    const cdp = await this.connect(task.profileId);
    const page = await cdp.page(preview.targetId);
    // 成功提示本身不够。须在本任务页面取得明确的作品链接，缺失就保留未知。
    const result = await page.evaluate<{ postId?: string }>(`(() => {
      if (location.origin !== 'https://creator.xiaohongshu.com') return {};
      if (!/发布成功/.test(document.body.innerText)) return {};
      const ids = new Set(Array.from(document.querySelectorAll('a[href]')).map(a => {
        try { const u=new URL(a.href); return u.hostname === 'www.xiaohongshu.com' && u.protocol === 'https:' ? u.pathname.match(/^\\/(?:explore|discovery\\/item)\\/([a-f0-9]{24})$/)?.[1] : null; } catch { return null; }
      }).filter(Boolean));
      return ids.size === 1 ? {postId: Array.from(ids)[0]} : {};
    })()`);
    if (!result.postId) return { status: 'unknown', reason: '尚未在本任务页取得唯一作品链接，请人工核对创作者中心，勿重复发布' };
    return { status: 'published', accountId: task.accountId, postId: result.postId, url: `https://www.xiaohongshu.com/explore/${result.postId}` };
  }
}
