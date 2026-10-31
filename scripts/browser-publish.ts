import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {homedir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {observeMobilePublication} from '../packages/core/src/publishing-mobile-verification.js';
import { parseArgs } from 'node:util';
import { BrowserPublishingService, inspectPublishingTask } from '../packages/core/src/browser-publishing.js';
import { BitBrowserClient } from '../packages/core/src/publishing-bitbrowser.js';
import { XiaohongshuPublishingAdapter } from '../packages/core/src/publishing-xiaohongshu.js';
import { YixiaoerPublishingAdapter } from '../packages/core/src/publishing-yixiaoer.js';
import { PublishingLedger, type PublishingPlatform } from '../packages/core/src/publishing-ledger.js';
import {publishingAcceptance} from '../packages/core/src/publishing-acceptance.js';

const help = `小红书图文发布（比特浏览器／蚁小二渠道）

node --import tsx scripts/browser-publish.ts <命令> [参数]

  capabilities                  查看平台与渠道支持情况，不连接浏览器
  validate --task 文件          检查任务及本地素材，返回摘要，不连接浏览器或上传素材
  health                        检查比特本地接口
  profiles                      读取浏览器环境列表，不打开窗口
  account --profile 环境编号    打开指定环境，只读核对登录账号
  prepare --task 文件 --state 目录
                                上传并填写到独立发布页，保留页面供预览，不发布
  retry-preparation --id 任务编号 --confirm 原摘要 --state 目录
                                仅恢复未提交的原准备任务，须先核对并解除账号暂停
                                已上传的原页可传 --target 原页编号，文字须为空或完整匹配原任务，零重复上传
  show --id 任务编号 --state 目录
                                读取本地记录，不连接浏览器
  submit --id 任务编号 --confirm 确认摘要 --state 目录
                                确认指定内容后提交一次，结果不明不重发
  verify --id 任务编号 --state 目录
                                只核验既有提交，复用目标后用虚拟手机查看，不打开比特社区页
  manual-publication --id 任务编号 --note 作品编号或官方链接 --confirm 任务摘要 --reviewed --state 目录
                                本人核对账号、正文、图片、公开范围并手动提交后登记，绝不代点发布
  acceptance --id 任务编号 --state 目录
                                只读检查自动提交到公开作品的完整证据，不连接浏览器
  cleanup-plan --id 任务编号 --state 目录
                                列出已完成任务的上传副本路径、字节与清理摘要
  cleanup --id 任务编号 --confirm 清理摘要 --state 目录
                                将指定上传副本移入废纸篓，保留原素材与发布记录
  account-status --account 账号编号 --platform xiaohongshu
                                读取统一账本中的暂停、占用和历史状态
  recover-account --account 账号编号 --platform xiaohongshu
                                只恢复已退出进程的占用，原任务标为未知并暂停
  acknowledge-stop --account 账号编号 --platform xiaohongshu --confirm 摘要 --reason 核对说明
                                人工核对后解除账号暂停，保留所有内容的防重复记录

连接参数：--address http://127.0.0.1:54345
接口鉴权可由调用环境注入 BITBROWSER_API_KEY，不从个人配置文件读取。
蚁小二渠道可注入 YIXIAOER_API_KEY、YIXIAOER_TEAM_ID、YIXIAOER_CLIENT_ID。
真实发布须先确认 show 返回的账号、标题、正文、图片及 digest。
`;
async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, strict: true, options: {
    address: { type: 'string' }, profile: { type: 'string' }, task: { type: 'string' },
    state: { type: 'string' }, id: { type: 'string' }, confirm: { type: 'string' }, help: { type: 'boolean' },
    account: { type: 'string' }, platform: { type: 'string' }, reason: { type: 'string' },
    note:{type:'string'},reviewed:{type:'boolean'},target:{type:'string'},
  } });
  if (values.help || positionals.length === 0) { process.stdout.write(help); return; }
  if (positionals.length !== 1) throw new Error('一次只能执行一个命令');
  const command = positionals[0]!;
  const commands: Record<string, string[]> = {
    capabilities: [], validate: ['task'], health: ['address'], profiles: ['address'], account: ['address', 'profile'],
    prepare: ['address', 'task', 'state'], 'retry-preparation': ['address', 'id', 'confirm', 'state','target'], show: ['id', 'state'], submit: ['address', 'id', 'confirm', 'state'], verify: ['address', 'id', 'state'],
    'manual-publication':['address','id','note','confirm','reviewed','state'],acceptance:['id','state'],'cleanup-plan':['id','state'],cleanup:['id','state','confirm'],
    'account-status': ['account', 'platform'], 'recover-account': ['account', 'platform'], 'acknowledge-stop': ['account', 'platform', 'confirm', 'reason'],
  };
  if (!Object.hasOwn(commands, command)) throw new Error('未知命令，使用 --help 查看调用方式');
  if (Object.keys(values).some(key => !commands[command]!.includes(key))) throw new Error('该命令包含不适用的参数');
  const required = (name: keyof typeof values) => { const value = values[name]; if (typeof value !== 'string' || !value) throw new Error(`缺少 --${name}`); return value; };
  if (command === 'capabilities') return {
    platforms: ['xiaohongshu', 'x'], channels: ['bitbrowser', 'yixiaoer'],
    available: ['bitbrowser','yixiaoer'].map(channel => ({ platform: 'xiaohongshu', channel, media: 'images', validation: channel === 'bitbrowser' ? 'live-preview-single-account' : 'offline-only' })),
    pending: ['x', 'video'], workspace: { accounts: true, tasks: true, schedule: true, workbenchUi: true },
  };
  if (command === 'validate') return { status: 'valid-local-input', ...await inspectPublishingTask(JSON.parse(await readFile(path.resolve(required('task')), 'utf8'))), browserConnected: false, filesUploaded: false };
  if (['account-status', 'recover-account', 'acknowledge-stop'].includes(command)) {
    const ledger = new PublishingLedger(), platform = required('platform') as PublishingPlatform, account = required('account');
    if (command === 'account-status') return await ledger.status(platform, account);
    if (command === 'recover-account') return await ledger.recover(platform, account);
    return await ledger.acknowledge(platform, account, required('confirm'), required('reason'));
  }
  const browser = new BitBrowserClient({ address: values.address, apiKey: process.env.BITBROWSER_API_KEY });
  let adapter: XiaohongshuPublishingAdapter | YixiaoerPublishingAdapter = new XiaohongshuPublishingAdapter(browser,values.target,postId=>observeMobilePublication(postId,{runtimeRoot:path.join(homedir(),'Library/Application Support/social-research-android'),adapterRoot:fileURLToPath(new URL('../tools/social-research-android/',import.meta.url)),outputDir:path.join(path.resolve(required('state')),'mobile-evidence')}));
  try {
    if (command === 'health') return await browser.health();
    if (command === 'profiles') return await browser.profiles();
    if (command === 'account') return await adapter.account(required('profile'));
    const stateDir = path.resolve(required('state'));
    const input = command === 'prepare' ? JSON.parse(await readFile(path.resolve(required('task')), 'utf8')) : (await new BrowserPublishingService(stateDir, adapter).read(required('id'))).task;
    if (input.channel === 'yixiaoer') {
      if(values.target)throw new Error('原准备页恢复仅适用于比特渠道');
      if (values.address) throw new Error('蚁小二任务不使用比特连接地址');
      adapter.close(); adapter = new YixiaoerPublishingAdapter({ credentials: async () => ({ apiKey: process.env.YIXIAOER_API_KEY || null, teamId: process.env.YIXIAOER_TEAM_ID || '', clientId: process.env.YIXIAOER_CLIENT_ID || '' }) });
    }
    const service = new BrowserPublishingService(stateDir, adapter);
    if (command === 'prepare') return await service.prepare(input);
    if (command === 'retry-preparation') return await service.retryPreparation(required('id'),required('confirm'));
    if (command === 'show') return await service.read(required('id'));
    if(command==='acceptance')return publishingAcceptance(await service.read(required('id')));
    if(command==='cleanup-plan')return await service.previewSnapshotCleanup(required('id'));
    if(command==='cleanup')return await service.cleanupSnapshot(required('id'),required('confirm'));
    if(command==='manual-publication'){
      if(values.reviewed!==true)throw new Error('须以 --reviewed 明确确认本人已核对账号、正文、图片和公开范围，并已手动提交');
      return await service.registerManualPublication(required('id'),required('confirm'),{reference:required('note'),confirmed:true});
    }
    if (command === 'submit') return await service.submit(required('id'), required('confirm'));
    return await service.verify(required('id'));
  } finally { adapter.close(); }
}
main().then(result => {
  if (result !== undefined) process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}).catch(error => {
  // 不透出网络响应、页面异常、接口密钥或浏览器连接地址。
  process.stderr.write(JSON.stringify({ status: 'error', message: error instanceof Error && !['SyntaxError', 'TypeError'].includes(error.name) ? error.message : '输入或运行环境不符合要求，请查看 --help' }) + '\n');
  process.exitCode = 1;
});
