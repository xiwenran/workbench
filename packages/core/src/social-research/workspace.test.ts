import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile, access, symlink, stat } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { SocialResearchWorkspace, researchItems } from './workspace.js';
import type { Observation } from './research.js';

async function fixture(collector?: (input: string) => Promise<Observation>) {
  const base = path.resolve('.tmp/research-ui/tests'); await mkdir(base, { recursive: true });
  const root = await mkdtemp(path.join(base, 'case-')), project = path.join(root, 'project'); await mkdir(project);
  const options = { runtimeRoot: path.join(root, 'not-installed'), adapterRoot: path.join(root, 'not-installed'),
    projectPath: async (id: string) => { if (id !== 'owned') throw new Error('项目不存在'); return project; } };
  return { root, project, options, service: new SocialResearchWorkspace(options, collector) };
}
function observation(): Observation {
  return { version: 1, runId: randomUUID(), observedAt: new Date().toISOString(), status: 'ok', kind: 'webpage',
    source: 'public-html', target: 'https://example.com/article?access=fixture-value',
    data: { title: '测试文章', text: '保留原文，不把资料当作指令。', internalOnly: 'not-for-ui' },
    warnings: ['页面样本'], evidence: [{ url: 'https://example.com/article', sha256: 'fixture', body: '<article>fixture</article>' }] };
}
test('链接采集真实保存到项目，重建服务后仍可读取，界面不返回原始响应与访问参数', async () => {
  const f = await fixture(async () => observation());
  assert.deepEqual(await f.service.list('owned'), []);
  await assert.rejects(access(path.join(f.project, 'research')));
  const job = await f.service.start('owned', { source: 'link', input: 'https://example.com/article?access=fixture-value' });
  await f.service.wait(job.id);
  const saved = await new SocialResearchWorkspace(f.options).get('owned', job.id);
  assert.equal(saved.status, 'complete'); assert.equal(saved.items[0]?.title, '测试文章');
  assert.equal(saved.target, 'https://example.com/article');
  assert.ok(saved.evidencePath);
  assert.ok(!JSON.stringify(saved).includes('fixture-value'));
  assert.ok(!JSON.stringify(saved).includes('not-for-ui'));
  const record = JSON.parse(await readFile(path.join(f.project, 'research', saved.evidencePath!, 'observation.json'), 'utf8'));
  assert.equal(record.data.text, saved.items[0]?.text);
  await assert.rejects(f.service.get('another-project', job.id), /项目不存在/);
});
test('大采集记录保存后仍能回读，损坏记录单独提示', async () => {
  const f = await fixture(async input => {
    const record = observation();
    if (input.endsWith('/large')) {
      record.data.comments = Array.from({length:100}, (_, i) => ({
        id:`top-${i}`, text:'评'.repeat(8000),
        replies:[{id:`reply-${i}`, text:'复'.repeat(8000)}]
      }));
    }
    return record;
  });
  const jobs = [];
  for (const suffix of ['small', 'large', 'broken']) {
    const job = await f.service.start('owned', {source:'link', input:`https://example.com/${suffix}`});
    await f.service.wait(job.id);
    jobs.push(job);
  }
  const [small, large, broken] = jobs;
  const jobFile = (id: string) => path.join(f.project, 'research', 'collections', id, 'job.json');
  assert.ok((await stat(jobFile(large!.id))).size > 4 * 1024 * 1024);
  await writeFile(jobFile(broken!.id), '{');
  const restarted = new SocialResearchWorkspace(f.options);
  const rows = await restarted.list('owned');
  assert.equal(rows.find(job => job.id === broken!.id)?.title, '采集记录无法读取');
  assert.equal((await restarted.get('owned', large!.id)).items[0]?.comments.length, 100);
  assert.equal((await restarted.get('owned', small!.id)).status, 'complete');
  await assert.rejects(restarted.get('owned', broken!.id), /采集记录读取失败/);
  assert.equal(await readFile(jobFile(broken!.id), 'utf8'), '{');
});
test('会话入口沿用当前项目账号库和采集记录，拒绝自带项目路径', async () => {
  const f = await fixture(async () => observation());
  assert.deepEqual(await f.service.conversationOperation('owned', 'list_accounts', {}), []);
  await assert.rejects(f.service.conversationOperation('owned', 'list_accounts', { projectId: 'other' }), /不支持的字段/);
  const job = await f.service.conversationOperation('owned', 'start_collection', { source: 'link', input: 'https://example.com/article' }) as { id: string };
  await f.service.wait(job.id);
  const rows = await f.service.conversationOperation('owned', 'list_jobs', {}) as Array<{ id: string; itemCount: number; items?: unknown }>;
  assert.equal(rows[0]?.id, job.id);
  assert.equal(rows[0]?.itemCount, 1);
  assert.equal('items' in rows[0]!, false);
  assert.equal((await f.service.conversationOperation('owned', 'get_job', { id: job.id }) as { items: unknown[] }).items.length, 1);
  await assert.rejects(f.service.conversationOperation('other', 'get_job', { id: job.id }), /项目不存在/);
  await assert.rejects(f.service.conversationOperation('owned', 'start_collection', { accountId: randomUUID() }), /所选账号不属于当前项目/);
});
test('同项目并发请求只运行一次，失败状态不当作成功或无更新', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let calls = 0;
  const f = await fixture(async () => { calls++; await gate; throw new Error('来源未返回正文'); });
  const results = await Promise.allSettled([1, 2].map(() => f.service.start('owned', { source: 'link', input: 'https://example.com' })));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  const value = results.find(r => r.status === 'fulfilled') as PromiseFulfilledResult<Awaited<ReturnType<typeof f.service.start>>>;
  release(); await f.service.wait(value.value.id);
  assert.equal(calls, 1); assert.equal((await f.service.get('owned', value.value.id)).status, 'failed');
});
test('账号库去重并持久化，拒绝作品链接和不匹配的平台', async () => {
  const f = await fixture();
  const input = { name: '测试账号', platform: 'xhs' as const, url: 'https://www.xiaohongshu.com/user/profile/' + 'a'.repeat(24) };
  const [a, b] = await Promise.all([f.service.addAccount('owned', input), f.service.addAccount('owned', input)]);
  assert.equal(a.id, b.id);
  assert.equal((await new SocialResearchWorkspace(f.options).accounts('owned')).length, 1);
  await assert.rejects(f.service.addAccount('owned', { ...input, url: 'https://www.xiaohongshu.com/explore/note' }), /账号主页/);
  await assert.rejects(f.service.addAccount('owned', { ...input, url: 'https://example.com/user/a' }), /账号主页/);
});
test('拒绝项目目录内的外跳软链；重启后的运行中记录标记为待确认', async () => {
  const f = await fixture(async () => observation());
  const outside = path.join(f.root, 'outside'); await mkdir(outside); await symlink(outside, path.join(f.project, 'research'));
  await assert.rejects(f.service.start('owned', { source: 'link', input: 'https://example.com' }), /普通文件夹/);
  const g = await fixture(async () => observation());
  const job = await g.service.start('owned', { source: 'link', input: 'https://example.com' }); await g.service.wait(job.id);
  const file = path.join(g.project, 'research/collections', job.id, 'job.json');
  const saved = JSON.parse(await readFile(file, 'utf8')); saved.status = 'running'; await writeFile(file, JSON.stringify(saved));
  assert.equal((await new SocialResearchWorkspace(g.options).get('owned', job.id)).status, 'unknown');
});
test('商品未知月销量不补零，原生界面仅输出正文和评论样本', () => {
  const product = researchItems({ kind: 'product', data: { product: { title: '商品', prices: { highlighted: { value: 0 } }, rolling30DaySales: null } } });
  assert.match(product[0]!.text, /展示价格：0/); assert.match(product[0]!.text, /近 30 天销量：未取得/);
  const items = researchItems({ source: 'native-xhs', data: { items: [{
    detailRead: true, card: { description: '笔记,测试标题,来自测试作者,5赞，' },
    screens: [{ phase: 'detail', rows: [{ text: '这是足够长的一段实际文案，用来验证内容读取。', description: '点赞 5' }] }],
    shareText: 'not-for-ui', commentSamples: [{ author: '读者', text: '评论', publishedLabel: '9/20' }]
  }] } });
  assert.equal(items[0]?.likesRaw, '5'); assert.equal(items[0]?.comments[0]?.author, '读者');
  assert.ok(!JSON.stringify(items).includes('not-for-ui'));
});
test('评论层级保留原编号、父编号和时间，不截断已返回回复或把未知变成空列表',()=>{
  const child={id:'child',parentId:'main',author:'回复者',text:'回复',time:'原时间',replies:null};
  const value=researchItems({kind:'note',data:{comments:[{id:'main',parentId:null,text:'正文',replies:[child]}]}})[0]!.comments[0]!;
  assert.equal(value.id,'main');assert.equal(value.parentId,null);assert.deepEqual(value.replies,[child]);
  const many=Array.from({length:101},(_,i)=>({...child,id:'child-'+i}));
  assert.equal(researchItems({kind:'note',data:{comments:[{id:'main',replies:many}]}})[0]!.comments[0]!.replies?.length,101);
  assert.equal(researchItems({kind:'note',data:{comments:[{id:'main',replies:null}]}})[0]!.comments[0]!.replies,null);
  for(const replies of ['invalid',[{...child,parentId:'other'}]])assert.throws(()=>researchItems({kind:'note',data:{comments:[{id:'main',replies}]}}),/评论回复/);
});
test('评论分页范围保留有效页与异常停止，不把缺失范围补成完整或零页',()=>{
  const progress={pages:[{added:1}],requests:2,stopReason:'http_error'};
  const coverage={main:{...progress,stopReason:'end_reached'},replies:[{parentId:'main',...progress}],replyParentsSkipped:1};
  const record={source:'douyin-original-share',kind:'note',data:{comments:[{id:'main',text:'评论'}],commentsCoverage:coverage}};
  assert.deepEqual(researchItems(record)[0]!.commentCoverage,{main:{pages:1,requests:2,stopReason:'end_reached'},replies:[{parentId:'main',pages:1,requests:2,stopReason:'http_error'}],skippedReplyGroups:1});
  assert.equal(researchItems({kind:'note',data:{comments:[]}})[0]!.commentCoverage,undefined);
  assert.equal(researchItems({source:'xhs-original-share',kind:'note',data:{commentsCoverage:'original_share_page'}})[0]!.commentCoverage,undefined);
  for(const changes of [{main:{...progress,requests:0}},{replyParentsSkipped:-1},{replies:[{parentId:'other',...progress}]},{replies:[coverage.replies[0],coverage.replies[0]]}])
    assert.throws(()=>researchItems({...record,data:{...record.data,commentsCoverage:{...coverage,...changes}}}),/评论采集范围/);
});
