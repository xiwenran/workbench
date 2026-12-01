import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { SocialResearchWorkspace } from './workspace.js';
import { OpenSourceResearchCollector, ResearchRuntimeError, type ResearchCollector } from './open-source.js';
import type { Observation } from './research.js';

const user = 'MS4wLjABsynthetic';
test('主页能力未实现时拒绝新任务，保留账号且不调用采集器', async () => {
  let calls = 0;
  const collector: ResearchCollector = {
    environment: async platform => ({ available: true, platform, state: 'ready', busy: false,
      capabilities: { detail: 'verified_samples', profile: 'unimplemented', comments: 'deferred', replies: 'deferred', pagination: 'deferred', monitoring: 'deferred' } }),
    collect: async () => { calls++; throw new Error('不应访问平台'); }
  };
  const f = await fixture(collector);
  const account = await f.service.addAccount('owned', { name: '保留账号', platform: 'douyin', url: `https://www.douyin.com/user/${user}` });
  await assert.rejects(f.service.start('owned', { source: 'douyin', input: account.url, accountId: account.id }), /主页进入笔记暂未实现/);
  assert.equal(calls, 0);
  assert.equal((await f.service.accounts('owned')).length, 1);
  assert.equal((await f.service.list('owned')).length, 0);
});
test('单篇与批量下载按所选页数调用采集器，失败项重试保留范围',async()=>{
  const calls:number[]=[];
  const collector:ResearchCollector={environment,collect:async(_p,_o,url,maxPages)=>{
    calls.push(maxPages);
    return {version:1,runId:randomUUID(),observedAt:new Date().toISOString(),status:'partial',kind:'note',source:'douyin-original-share',target:url,data:{id:new URL(url).pathname.split('/').at(-1),title:'合成参数测试',images:[],comments:[]},warnings:['合成记录，无媒体请求'],evidence:[]};
  }};
  const f=await fixture(collector),url='https://www.douyin.com/video/'+'0'.repeat(19);
  const single=await f.service.start('owned',{source:'link',input:url,maxPages:2});await f.service.wait(single.id);
  const batch=await f.service.start('owned',{source:'downloads',input:url,maxPages:3});await f.service.wait(batch.id);
  assert.equal((await f.service.get('owned',batch.id)).downloads?.[0]?.status,'failed');
  const retry=await f.service.retry('owned',batch.id);await f.service.wait(retry.id);
  const defaults=await f.service.start('owned',{source:'downloads',input:url});await f.service.wait(defaults.id);
  assert.deepEqual(calls,[2,3,3,1]);
  await assert.rejects(f.service.start('owned',{source:'downloads',input:url,maxPages:4}),/读取范围/);
  assert.deepEqual(calls,[2,3,3,1]);
});
test('旧 YouTube 下载记录缺少评论字段时可原样回读', async t => {
  const f = await fixture({ environment, collect: async () => { throw new Error('不应访问平台'); } });
  t.after(() => rm(f.project, { recursive: true }));
  const id = randomUUID();
  const directory = path.join(f.project, 'research', 'collections', id);
  await mkdir(directory, { recursive: true });
  const file = path.join(directory, 'job.json');
  const url = 'https://www.youtube.com/watch?v=0123456789A';
  const item = { platform: 'youtube', noteId: '0123456789A', title: '旧下载', url };
  const job = { id, projectId: 'owned', source: 'downloads', createdAt: '2026-10-21T13:02:12Z',
    status: 'complete', title: '批量下载', message: '已保存', target: url, warnings: [], items: [item] };
  const original = JSON.stringify(job);
  await writeFile(file, original);
  const stored = await f.service.get('owned', id);
  assert.deepEqual(stored.items[0]?.comments, []);
  assert.equal(await readFile(file, 'utf8'), original);
  await writeFile(file, JSON.stringify({ ...job, items: [{ ...item, comments: null }] }));
  await assert.rejects(f.service.get('owned', id), /采集内容格式无效/);
});
test('部分评论覆盖与停止原因经任务保存和重开保留',async()=>{
  const coverage={main:{pages:[{added:1}],requests:1,stopReason:'page_limit'},replies:[{parentId:'main',pages:[{added:1}],requests:2,stopReason:'http_error'}],replyParentsSkipped:1};
  const collector:ResearchCollector={environment,collect:async(_p,_o,url)=>({version:1,runId:randomUUID(),observedAt:new Date().toISOString(),status:'partial',kind:'note',source:'douyin-original-share',target:url,data:{id:'0'.repeat(19),title:'合成覆盖任务',comments:[{id:'main',text:'正文'}],commentsCoverage:coverage},warnings:['合成数据，仅验证保存'],evidence:[]})};
  const f=await fixture(collector),job=await f.service.start('owned',{source:'link',input:'https://www.douyin.com/video/'+'0'.repeat(19)});
  await f.service.wait(job.id);const stored=await new SocialResearchWorkspace(f.options).get('owned',job.id);
  assert.equal(stored.status,'partial');assert.deepEqual(stored.items[0]?.commentCoverage,{main:{pages:1,requests:1,stopReason:'page_limit'},replies:[{parentId:'main',pages:1,requests:2,stopReason:'http_error'}],skippedReplyGroups:1});
  const evidence=JSON.parse(await readFile(path.join(f.project,'research',stored.evidencePath!,'observation.json'),'utf8'));
  assert.deepEqual(evidence.data.commentsCoverage,coverage);
});
test('采集结果中的回复经保存和历史回读保留编号、父关系及时间',async()=>{
  const collector:ResearchCollector={environment,collect:async(_platform,_operation,url)=>({version:1,runId:randomUUID(),observedAt:new Date().toISOString(),status:'partial',kind:'note',source:'xhs-original-share',target:url,data:{id:'a'.repeat(24),title:'合成评论任务',comments:[{id:'main',parentId:null,text:'主评论',replies:[{id:'child',parentId:'main',text:'回复',publishedAt:'2026-11-03T00:00:00Z',replies:null}]}]},warnings:['合成数据，仅验证字段流转'],evidence:[]})};
  const f=await fixture(collector),job=await f.service.start('owned',{source:'link',input:'https://www.xiaohongshu.com/explore/'+'a'.repeat(24)});
  await f.service.wait(job.id);const stored=await new SocialResearchWorkspace(f.options).get('owned',job.id);
  assert.equal(stored.items[0]?.comments[0]?.id,'main');
  assert.deepEqual(stored.items[0]?.comments[0]?.replies?.map(row=>({id:row.id,parentId:row.parentId,time:row.time,replies:row.replies})),[{id:'child',parentId:'main',time:'2026-11-03T00:00:00Z',replies:null}]);
});
test('平台网络限制从进程回执传到保存任务，不自动重试或产生作品',async()=>{
  await mkdir('.tmp/research-collector-tests',{recursive:true});
  const root=await mkdtemp(path.resolve('.tmp/research-collector-tests/network-'));
  const entry=path.join(root,'worker.mjs'),calls=path.join(root,'calls.txt');
  await writeFile(entry,`import {appendFileSync} from 'node:fs';
appendFileSync(${JSON.stringify(calls)},'called\\n');
process.stdin.resume();process.stdin.on('end',()=>{console.log(JSON.stringify({version:1,status:'failed',errorCode:'platform_network_restricted'}));process.exitCode=3});`);
  const collector=new OpenSourceResearchCollector({entry,upstreamRoot:root,moduleRoot:root});
  collector.environment=async platform=>({available:true,platform,state:'ready',busy:false});
  const f=await fixture(collector),job=await f.service.start('owned',{source:'link',input:'https://www.xiaohongshu.com/explore/'+'a'.repeat(24)});
  await f.service.wait(job.id);
  const stored=await new SocialResearchWorkspace(f.options).get('owned',job.id);
  assert.equal(stored.status,'failed');assert.equal(stored.diagnostic?.code,'platform_network_restricted');
  assert.match(stored.message,/研究网络存在风险/);assert.equal(stored.items.length,0);
  assert.equal(await readFile(calls,'utf8'),'called\n');
});
async function fixture(collector: ResearchCollector, collectPublic?: (input: string) => Promise<Observation>) {
  await mkdir('.tmp/research-collector-tests', { recursive: true });
  const project = await mkdtemp(path.resolve('.tmp/research-collector-tests/case-'));
  const options = { runtimeRoot: path.join(project, 'no-phone'), adapterRoot: path.join(project, 'no-phone'), collector,
    projectPath: async (id: string) => { if (id !== 'owned') throw new Error('项目不存在'); return project; } };
  return { project, options, service: new SocialResearchWorkspace(options, collectPublic ?? (async () => { throw new Error('旧采集路径不应被调用'); })) };
}
const environment: ResearchCollector['environment'] = async platform => ({ available: true, platform, state: 'ready', busy: false, mode: 'isolated-visitor' });
test('停止回执缺失或浏览器未退出时保持未知，不允许盲目重试', { timeout: 5000 }, async () => {
  for (const code of ['stop_unverified', 'browser_cleanup_incomplete']) {
    let entered!: () => void; const started = new Promise<void>(resolve => { entered = resolve; });
    const collector: ResearchCollector = { environment, collect: async (_p, _o, _u, _n, signal) => {
      entered(); return new Promise((_resolve, reject) => signal!.addEventListener('abort', () => reject(new ResearchRuntimeError(code, '停止状态未确认')), { once: true }));
    } };
    const f = await fixture(collector);
    const job = await f.service.start('owned', { source: 'link', input: 'https://www.xiaohongshu.com/explore/' + 'a'.repeat(24) }); await started;
    const value = await f.service.cancel('owned', job.id);
    assert.equal(value.status, 'unknown'); assert.equal(value.diagnostic?.code, code);
    await assert.rejects(f.service.retry('owned', job.id), /尚未确认/);
  }
});
test('批量中退出状态未知时不再启动后续作品，重开仍须先核对退出状态', async () => {
  for (const code of ['stop_unverified', 'browser_cleanup_incomplete']) {
    const calls: string[] = [];
    const collector: ResearchCollector = { environment, collect: async (_p, _o, url) => {
      calls.push(url); throw new ResearchRuntimeError(code, '退出状态尚未确认');
    } };
    const f = await fixture(collector);
    const links = ['0', '1'].map(value => 'https://www.douyin.com/video/' + value.repeat(19));
    const job = await f.service.start('owned', { source: 'downloads', input: links.join('\n') });
    await f.service.wait(job.id);
    const reopened = new SocialResearchWorkspace(f.options);
    const stored = await reopened.get('owned', job.id);
    assert.deepEqual(calls, [links[0]]);
    assert.equal(stored.status, 'unknown');
    assert.equal(stored.diagnostic?.code, code);
    assert.equal(stored.downloads?.[1]?.status, 'failed');
    assert.match(stored.downloads?.[1]?.error ?? '', /未开始/);
    await assert.rejects(reopened.retry('owned', job.id), /尚未确认/);
  }
});
test('商品长链沿用已有商品解析，不误送入作品 SDK', async () => {
  let calls = 0;
  const f = await fixture({ environment, collect: async () => { throw new Error('商品不应调用作品 SDK'); } }, async input => {
    calls++;
    return { version: 1, runId: randomUUID(), observedAt: new Date().toISOString(), status: 'partial', kind: 'product', source: 'xhs-product', target: input, data: { product: { title: '商品原路径' } }, warnings: [], evidence: [] };
  });
  const job = await f.service.start('owned', { source: 'link', input: 'https://www.xiaohongshu.com/goods-detail/public-product' }); await f.service.wait(job.id);
  assert.equal(calls, 1); assert.equal((await f.service.get('owned', job.id)).items[0]?.title, '商品原路径');
});
test('独立采集无需手机就绪，账号真实编号在持久化后可比较增量', async () => {
  let sequence = 0;
  const collector: ResearchCollector = { environment, collect: async (_platform, _operation, url) => {
    sequence++;
    return { version: 1, runId: randomUUID(), observedAt: `2026-11-03T01:00:0${sequence}.000Z`, status: 'partial', kind: 'profile', source: 'opensource-douyin', target: url,
      data: { items: Array.from({ length: sequence + 1 }, (_, n) => ({ id: String(7700000000000000000n + BigInt(n)), identity: 'platform_response', title: '实际响应样本 ' + n, text: '正文', url: 'https://www.douyin.com/video/' + String(7700000000000000000n + BigInt(n)), comments: [] })) }, warnings: ['覆盖有限'], evidence: [] };
  } };
  const f = await fixture(collector);
  assert.equal((await f.service.environment('douyin')).mode, 'isolated-visitor');
  const account = await f.service.addAccount('owned', { name: '合成账号', platform: 'douyin', url: 'https://www.douyin.com/user/' + user });
  const first = await f.service.start('owned', { source: 'douyin', input: account.url, accountId: account.id }); await f.service.wait(first.id);
  const stored = await new SocialResearchWorkspace(f.options).get('owned', first.id);
  assert.equal(stored.status, 'partial'); assert.equal(stored.items.length, 2); assert.equal(stored.comparison?.status, 'baseline');
  const second = await f.service.start('owned', { source: 'douyin', input: account.url, accountId: account.id }); await f.service.wait(second.id);
  const next = await f.service.get('owned', second.id);
  assert.equal(next.comparison?.status, 'newly_observed'); assert.equal(next.comparison?.newlyObservedIds.length, 1);
});
test('停止只作用于本项目当前任务，结果落盘后可以显式重试', { timeout: 5000 }, async () => {
  let entered!: () => void; const started = new Promise<void>(resolve => { entered = resolve; });
  let calls = 0;
  const collector: ResearchCollector = { environment, collect: async (_p, _o, url, _n, signal) => {
    calls++;
    if (calls === 1) { entered(); await new Promise<void>((_resolve, reject) => { signal!.addEventListener('abort', () => reject(new Error('stopped')), { once: true }); }); }
    return { version: 1, runId: randomUUID(), observedAt: new Date().toISOString(), status: 'partial', kind: 'note', source: 'xhs-original-share', target: url,
      data: { id: 'a'.repeat(24), title: '重试结果', images: ['https://sns-img-qc.xhscdn.com/public-image'], video: null, comments: [] }, warnings: [], evidence: [] };
  } };
  const f = await fixture(collector), input = 'https://www.xiaohongshu.com/explore/' + 'a'.repeat(24) + '?xsec_token=public-test-value';
  const job = await f.service.start('owned', { source: 'link', input }); await started;
  await assert.rejects(f.service.cancel('other', job.id), /项目不存在|不属于/);
  const cancelled = await f.service.cancel('owned', job.id);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal((await new SocialResearchWorkspace(f.options).get('owned', job.id)).status, 'cancelled');
  const retry = await f.service.retry('owned', job.id); await f.service.wait(retry.id);
  assert.notEqual(retry.id, job.id); assert.equal((await f.service.get('owned', retry.id)).items[0]?.title, '重试结果');
  const records = await f.service.list('owned'); assert.equal(records.length, 2);
  const evidence = JSON.parse(await readFile(path.join(f.project, 'research', (await f.service.get('owned', retry.id)).evidencePath!, 'observation.json'), 'utf8'));
  assert.ok(!JSON.stringify(evidence).includes('sns-img-qc.xhscdn.com'));
});
