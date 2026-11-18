import fs, { constants } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { PublishingWorkspaceService, WorkspacePublication } from './publishing-workspace.js';
import type { ZhifaImportInput, ZhifaSchedulerStatus } from './zhifa-integration-types.js';
import { inspectPublishingTask } from './browser-publishing.js';

type Fields = Record<string, unknown>;
export class FeishuPublicationMismatch extends Error {}
export interface FeishuPublicationLink { recordId: string; fingerprint: string; bindingId: string; expected: string; sourceId?: string }
export interface FeishuScheduleUpdate { scheduledAt: string; expected: string }
export interface FeishuPublishingImport { input: ZhifaImportInput; recordId: string; fields: Fields; images: string[]; reference?: {sourceId: string; imageHashes: string[]} }
export interface FeishuPublishingImportHandler {
  start?(projectId: string): Promise<void>;
  stop?(projectId: string): void;
  status?(projectId: string): Promise<Pick<ZhifaSchedulerStatus, 'running' | 'scheduledTasks'>>;
  validateImport(projectId: string, input: ZhifaImportInput, images?: string[]): Promise<void>;
  attach(projectId: string, input: FeishuPublishingImport): Promise<string>;
}
export interface FeishuPublishingBridgeOptions {
  rows(projectId: string): Promise<Fields[]>;
  updateStatus(projectId: string, recordId: string, status: '发布中' | '已发布' | '发布失败'): Promise<void>;
  download?(projectId: string, fileToken: string, directory: string): Promise<string>;
  now?(): number;
}
const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
function text(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.every(v => v && typeof v === 'object' && typeof v.text === 'string')) return value.map(v => v.text).join('');
  throw Error('飞书记录字段缺失或格式不符');
}
/** 比较内容、账号、渠道、排期及附件顺序，状态单独作为人工放行条件。 */
export function feishuPublicationIdentity(fields: Fields): string {
  const names = ['导入指纹', '标题', '正文', '标签', '小红书账号', '小红书发布渠道'];
  // 飞书查询省略空单元格，标签可留空。
  const values = names.map(name => text(name === '标签' ? fields[name] ?? '' : fields[name]));
  if (typeof fields['发布时间'] !== 'number' || !Number.isFinite(fields['发布时间'])) throw Error('飞书排期格式不符');
  const media = fields['素材'];
  if (!Array.isArray(media) || !media.length || media.some(v => !v || typeof v.file_token !== 'string' || !v.file_token)) throw Error('飞书素材缺失');
  return sha(JSON.stringify([values, fields['发布时间'], media.map(v => v.file_token)]));
}
export class FeishuPublishingBridge implements FeishuPublishingImportHandler {
  private readonly scanRows = new WeakMap<object, Promise<Fields[]>>();
  async start(projectId:string) {
    if((await this.publishing.view(projectId)).schedulerRunning)return;
    await this.publishing.start(projectId,true);
  }
  stop(projectId:string) {
    this.publishing.stop(projectId);
  }
  async status(projectId: string): Promise<Pick<ZhifaSchedulerStatus, 'running' | 'scheduledTasks'>> {
    const state = await this.publishing.view(projectId), now = this.options.now?.() ?? Date.now();
    const scheduledTasks = state.tasks.filter(item => item.task.channel === 'bitbrowser' && item.status === 'queued' && item.feishu && !item.feishuReviewRequired).map(item => {
      const publishTime = Date.parse(item.scheduledAt);
      if (!Number.isFinite(publishTime)) throw Error('比特原任务排期无效，请核对原记录');
      return { recordId: item.feishu!.recordId, title: item.task.title, publishTime, remainingMs: Math.max(0, publishTime - now) };
    }).sort((a,b) => a.publishTime - b.publishTime);
    return { running: state.schedulerRunning, scheduledTasks };
  }
  constructor(private publishing: PublishingWorkspaceService, private options: FeishuPublishingBridgeOptions) {}
  async validateImport(projectId: string, input: ZhifaImportInput, images?: string[]) {
    if (input.platform !== 'xiaohongshu' || input.channel !== 'bitbrowser' || !input.bitbrowser?.bindingId || !input.bitbrowser.review) throw Error('比特建档需要明确账号绑定与内容声明');
    if (!Number.isFinite(Date.parse(input.scheduledAt)) || Date.parse(input.scheduledAt) <= (this.options.now?.() ?? Date.now())) throw Error('请将比特笔记顺延到未来排期');
    const state = await this.publishing.view(projectId);
    const binding = state.bindings.find(b => b.id === input.bitbrowser!.bindingId);
    if (!binding || binding.channel !== 'bitbrowser' || binding.name !== input.accountName || !binding.enabled) throw Error('请登记并启用目标账号的比特绑定');
    if(images){
      const inspected=await inspectPublishingTask({schemaVersion:1,taskId:'feishu-import-preflight',platform:'xiaohongshu',channel:'bitbrowser',accountId:binding.accountId,profileId:binding.connectionId,title:input.title,content:[input.body,...(input.tags||[])].join('\n'),images,review:input.bitbrowser.review});
      if(inspected.reviewReport.issues.length)throw Error(inspected.reviewReport.issues.join('；'));
    }
    const review=input.bitbrowser.review;
    if (review.rightsConfirmed!==true || review.factsConfirmed!==true || review.platformRulesConfirmed!==true || typeof review.aiGenerated!=='boolean' || typeof review.commercial!=='boolean') throw Error('请明确核对内容声明');
  }
  private async row(projectId: string, recordId: string, scan?: object) {
    // 仅同一轮扫描共用快照。真正提交前始终重新读飞书。
    let snapshot = scan && this.scanRows.get(scan);
    if (!snapshot) {
      snapshot = this.options.rows(projectId);
      if (scan) this.scanRows.set(scan, snapshot);
    }
    const rows = (await snapshot).filter(r => r.record_id === recordId);
    if (rows.length !== 1 || !rows[0]!.fields || typeof rows[0]!.fields !== 'object') throw new FeishuPublicationMismatch('飞书记录不存在或身份不唯一');
    return rows[0]!.fields as Fields;
  }
  async attach(projectId: string, entry: FeishuPublishingImport) {
    await this.validateImport(projectId, entry.input, entry.images);
    if (!/^[A-Za-z0-9_-]{1,200}$/.test(entry.recordId)) throw Error('飞书记录编号无效');
    const expected=feishuPublicationIdentity(entry.fields), current=await this.row(projectId,entry.recordId);
    if(feishuPublicationIdentity(current)!==expected)throw Error('飞书记录与已建档内容不符，未创建发布任务');
    const declared={...entry.fields,'标题':entry.input.title,'正文':entry.input.body,'标签':(entry.input.tags||[]).join('\n'),'小红书账号':entry.input.accountName,'小红书发布渠道':'比特浏览器','发布时间':Date.parse(entry.input.scheduledAt)};
    if(feishuPublicationIdentity(declared)!==expected)throw Error('本次文案与原飞书记录不符，未复用旧确认');
    const state=await this.publishing.view(projectId);
    const link:FeishuPublicationLink={recordId:entry.recordId,fingerprint:text(entry.fields['导入指纹']),bindingId:entry.input.bitbrowser!.bindingId,expected};
    if(entry.reference || this.options.download) {
      if(entry.reference && entry.reference.sourceId!==entry.input.sourceId)throw Error('原笔记目录与本次建档来源不一致');
      return this.publishing.importFeishuTask(projectId,{
        bindingId:link.bindingId,title:entry.input.title,content:[entry.input.body,...(entry.input.tags||[])].join('\n'),
        images:entry.images,scheduledAt:entry.input.scheduledAt,review:entry.input.bitbrowser!.review
      },entry.reference ? {...link,sourceId:entry.reference.sourceId} : link,entry.reference?.imageHashes);
    }
    // 导入的冻结层收尾会释放，发布任务单独保留本项目内的实际图片。
    const directory=path.join(state.projectRoot,'.publishing','feishu-materials',entry.recordId);
    for(const dir of [path.dirname(directory),directory]){
      await fs.mkdir(dir,{recursive:true,mode:0o700});
      if(await fs.realpath(dir)!==dir || (await fs.lstat(dir)).isSymbolicLink())throw Error('发布素材目录包含异常链接');
    }
    const images:string[]=[];
    for(const [index,file] of entry.images.entries()){
      const real=await fs.realpath(file),relative=path.relative(state.projectRoot,real);
      if(relative==='..'||relative.startsWith('..'+path.sep)||path.isAbsolute(relative))throw Error('发布素材超出当前项目');
      const before=sha(await fs.readFile(real)),target=path.join(directory,`${index}${path.extname(file)}`);
      try{await fs.copyFile(real,target,constants.COPYFILE_EXCL);}catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;}
      if((await fs.lstat(target)).isSymbolicLink() || sha(await fs.readFile(target))!==before || sha(await fs.readFile(real))!==before)throw Error('发布素材已变化，保留原文件待核对');
      await fs.chmod(target,0o400);images.push(target);
    }
    return this.publishing.importFeishuTask(projectId,{bindingId:link.bindingId,title:entry.input.title,content:[entry.input.body,...(entry.input.tags||[])].join('\n'),images,scheduledAt:entry.input.scheduledAt,review:entry.input.bitbrowser!.review},link);
  }
  async downloadForPublication(projectId: string, item: WorkspacePublication) {
    const download = this.options.download;
    if (!download || !item.feishu || item.task.channel !== 'bitbrowser') throw new Error('飞书取图入口不可用');
    const fields = await this.row(projectId, item.feishu.recordId);
    if (feishuPublicationIdentity(fields) !== item.feishu.expected
        || text(fields['小红书发布状态']) !== '待发布') throw new FeishuPublicationMismatch('飞书记录已变化，等待核对');
    const attachments = fields['素材'] as { file_token: string }[];
    if (attachments.length !== item.task.images.length) throw new FeishuPublicationMismatch('飞书附件张数已变化');
    const directory = await fs.mkdtemp(path.join(await fs.realpath(tmpdir()), 'workbench-feishu-publish-'));
    const release = () => fs.rm(directory, { recursive: true, force: true });
    try {
      const images: string[] = [];
      for (const [index, attachment] of attachments.entries()) {
        if (!/^[A-Za-z0-9_-]{1,200}$/.test(attachment.file_token)) throw new Error('飞书附件编号无效');
        const file = await download(projectId, attachment.file_token, directory);
        if (path.dirname(file) !== directory || await fs.realpath(file) !== file || !(await fs.lstat(file)).isFile()) {
          throw new Error('飞书下载文件不在本次临时目录');
        }
        const output = path.join(directory, `${index}${path.extname(item.task.images[index]!)}`);
        await fs.rename(file, output);
        images.push(output);
      }
      return { images, release };
    } catch (error) {
      await release();
      throw error;
    }
  }
  async beforeSubmit(projectId: string, item: WorkspacePublication & { scheduleScan?: object }): Promise<boolean | FeishuScheduleUpdate> {
    if(!item.feishu)return true;
    if(item.task.channel!=='bitbrowser'||item.bindingId!==item.feishu.bindingId)throw new FeishuPublicationMismatch('飞书发布任务的渠道或绑定不符');
    const fields = await this.row(projectId, item.feishu.recordId, item.scheduleScan);
    try {
      const expected = feishuPublicationIdentity(fields);
      const previousTime = Date.parse(item.scheduledAt);
      const pending = text(fields['小红书发布状态']) === '待发布';
      if (expected === item.feishu.expected && previousTime === fields['发布时间']) return pending;
      if (item.scheduleScan && feishuPublicationIdentity({ ...fields, '发布时间': previousTime }) === item.feishu.expected) {
        const scheduledAt = new Date(fields['发布时间'] as number).toISOString();
        return pending ? { scheduledAt, expected } : false;
      }
      throw Error('changed');
    } catch {throw new FeishuPublicationMismatch('飞书内容、账号、渠道或排期已变化，需重新确认');}
  }
  async afterOutcome(projectId:string,item:WorkspacePublication){
    if(!item.feishu)return;
    const loginBeforeSubmit=item.requiredAction==='login'&&item.status==='prepared'&&item.record?.submissionFailure?.code==='safety-login'&&item.record.submissionFailure.noPointerInput&&!item.record.submissionReceipt;
    const status=item.status==='published'&&item.record?.evidence?.status==='published'?'已发布':item.status==='submitting'&&item.record?.evidence?.status==='pending'?'发布中':item.status==='failed'||loginBeforeSubmit?'发布失败':null;
    if(!status)return; // 未知保留本地防重复与原任务，只核验，不冒写成功。
    const fields=await this.row(projectId,item.feishu.recordId);
    if(feishuPublicationIdentity(fields)!==item.feishu.expected)throw Error('飞书记录已变化，保留平台结果待人工核对');
    const current=text(fields['小红书发布状态']);
    if(current===status)return;
    if(!['待发布','发布中'].includes(current))throw Error('飞书状态已人工变化，未覆盖');
    await this.options.updateStatus(projectId,item.feishu.recordId,status);
  }
}
