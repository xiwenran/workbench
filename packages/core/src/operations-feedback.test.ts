import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, symlink, rename, writeFile, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { OperationsFeedbackService } from './operations-feedback.js';
import { parseFeedbackImport, inspectFeedbackTable } from './operations-feedback-import.js';

const input = (text: string, observedAt = '2026-10-23T12:00:00+08:00') => ({
  fileName: '反馈.csv', format: 'csv' as const, text, observedAt, basis: 'lifetime' as const,
  mapping: { postId: '作品编号', title: '标题', likes: '点赞', saves: '收藏' }
});
test('后台等待组件而不下载，实际反馈读取先准备且失败不写记录', async () => {
  const { projectPath } = await setup();
  let prepares = 0, listed = 0;
  const service = new OperationsFeedbackService({ projectPath, projectIds: async () => { listed++; return ['owned']; }, canRunScheduled: () => false,
    prepareStorage: async () => { prepares++; throw new Error('fixture runtime absent'); } });
  try {
    assert.deepEqual(await service.runDue(), { state: 'waiting-runtime' });
    assert.equal(prepares, 0); assert.equal(listed, 0);
    await assert.rejects(service.view('owned'), /fixture runtime absent/);
    assert.equal(prepares, 1);
  } finally { service.dispose(); }
});
test('反馈存储接受受信任的显式解释器并可重开回读', { skip: process.platform === 'win32' }, async () => {
  const { projectPath } = await setup();
  const python = '/usr/bin/python3';
  const service = new OperationsFeedbackService({projectPath,storagePython:python});
  try {
    await service.addAccount('owned',{platform:'xhs',name:'显式运行资源',platformAccountId:'runtime-account'});
    const reopened = new OperationsFeedbackService({projectPath,storagePython:python});
    try { assert.equal((await reopened.view('owned')).accounts[0]!.platformAccountId,'runtime-account'); }
    finally { reopened.dispose(); }
  } finally { service.dispose(); }
});

test('真实随包解释器读写反馈后运行资源仍保持完整', { skip: !process.env.FEEDBACK_BUNDLED_RUNTIME_ROOT || process.platform === 'win32' }, async () => {
  const { resolveEchoRuntimeBundle } = await import('./echo-runtime-bundle.js');
  const resourceRoot = process.env.FEEDBACK_BUNDLED_RUNTIME_ROOT!;
  const before = await resolveEchoRuntimeBundle(resourceRoot);
  const { projectPath } = await setup();
  const service = new OperationsFeedbackService({ projectPath, storagePython: before.pythonCandidates[0] });
  try {
    await service.addAccount('owned', { platform: 'xhs', name: '资源完整性验收', platformAccountId: 'immutable-runtime' });
    assert.equal((await service.view('owned')).accounts[0]!.platformAccountId, 'immutable-runtime');
  } finally { service.dispose(); }
  const after = await resolveEchoRuntimeBundle(resourceRoot);
  assert.equal(after.manifestSha256, before.manifestSha256);
});

test('正式运行资源缺失或不可执行时明确失败，不回退系统解释器', { skip: process.platform === 'win32' }, async () => {
  const { root, projectPath } = await setup();
  for(const storagePython of [null,'relative-python',path.join(root,'missing-python')]){
    const service = new OperationsFeedbackService({projectPath,storagePython});
    try {
      await assert.rejects(service.view('owned'),/运行资源|读写环境/);
      await assert.rejects(service.addAccount('owned',{platform:'xhs',name:'不得回退',platformAccountId:'blocked'}),/运行资源|读写环境/);
    } finally { service.dispose(); }
  }
  await assert.rejects(readFile(path.join(root,'operations-feedback/state.json')),{code:'ENOENT'});
});

test('蚁小二真实字段路径可识别，含糊播放字段与无时区日期仍需确认', () => {
  const text = JSON.stringify([{ 'contentData.id':'post-1', 'contentData.title':'测试作品', 'contentData.pageUrl':'https://www.xiaohongshu.com/explore/post-1', 'contentData.read':'95', 'contentData.great':'11', 'contentData.collect':'7', 'contentData.comment':'0', 'contentData.share':'1', 'contentData.date':'2026-10-23 14:23:00' }]);
  const table=inspectFeedbackTable({text,format:'json'});
  const parsed=parseFeedbackImport({fileName:'反馈.json',text,format:'json',mapping:table.suggestedMapping,observedAt:'2026-10-24T12:00:00+08:00',basis:'lifetime'});
  assert.equal(parsed.rows[0]!.platformPostId,'post-1');assert.equal(parsed.rows[0]!.metrics.views.value,95);assert.equal(parsed.rows[0]!.metrics.likes.value,11);assert.equal(parsed.rows[0]!.metrics.comments.value,0);
  assert.equal(table.suggestedMapping.publishedAt,undefined);
  const ambiguous=inspectFeedbackTable({text:JSON.stringify([{'contentData.id':'post-2','contentData.read':'2','contentData.play':'3'}]),format:'json'});
  assert.equal(ambiguous.suggestedMapping.views,undefined);
});
async function setup() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ops-feedback-'));
  const projectPath = async (id: string) => { if (id !== 'owned') throw new Error('项目不存在'); return root; };
  return { root, projectPath, service: new OperationsFeedbackService({ projectPath }) };
}
test('CSV 支持引号和换行，零与缺失分开，缩写保留精度', () => {
  const data = parseFeedbackImport(input('作品编号,标题,点赞,收藏\r\n100,"第一行\n第二行",0,1.2万\r\n101,另一篇,,--'));
  assert.equal(data.rows[0]!.title, '第一行\n第二行');
  assert.equal(data.rows[0]!.metrics.likes!.value, 0);
  assert.equal(data.rows[0]!.metrics.saves!.exact, false);
  assert.equal(data.rows[1]!.metrics.likes!.value, null);
  assert.throws(() => parseFeedbackImport(input('作品编号,标题,点赞\n100,a,-1')), /非负|列/);
  assert.throws(() => parseFeedbackImport(input('作品编号,标题,点赞,收藏\n100,a,1,2\n100,b,3,4')), /重复/);
  assert.throws(() => parseFeedbackImport({ ...input('作品编号,标题,点赞,收藏\n100,a,1,2'), observedAt: '2026-10-23 12:00' }), /时区/);
});
test('先预览后确认，跨项目不能使用预览，相同文件不重复累计，重开保留历史', async () => {
  const { service, projectPath } = await setup();
  const account = await service.addAccount('owned', { platform: 'xhs', name: '测试号', platformAccountId: 'account-1' });
  const first = await service.previewImport('owned', { ...input('作品编号,标题,点赞,收藏\n100,第一篇,5,0\n101,第二篇,,2'), accountId: account.id });
  assert.equal((await service.view('owned')).publications.length, 0);
  await assert.rejects(service.confirmImport('other', first.token), /项目/);
  await service.confirmImport('owned', first.token);
  const duplicate = await service.previewImport('owned', { ...input('作品编号,标题,点赞,收藏\n100,第一篇,5,0\n101,第二篇,,2'), accountId: account.id });
  assert.equal((await service.confirmImport('owned', duplicate.token)).duplicate, true);
  const second = await service.previewImport('owned', { ...input('作品编号,标题,点赞,收藏\n100,第一篇,8,1', '2026-10-24T12:00:00+08:00'), accountId: account.id });
  await service.confirmImport('owned', second.token);
  const view = await new OperationsFeedbackService({ projectPath }).view('owned');
  assert.equal(view.snapshotCount, 3);
  assert.equal(view.summaries[0]!.metrics.likes!.value, 8);
  assert.equal(view.summaries[0]!.metrics.likes!.known, 1);
  assert.equal(view.summaries[0]!.metrics.likes!.total, 2);
  assert.equal(view.publications.find(p => p.platformPostId === '100')!.history.length, 2);
});
test('期间数据不混进最新累计，账号各自汇总，链接必须属于平台', async () => {
  const { service } = await setup();
  const a = await service.addAccount('owned', { platform: 'x', name: 'X账号', platformAccountId: 'x-1' });
  await assert.rejects(service.addPublication('owned', { accountId: a.id, platformPostId: '100', title: '测试', url: 'https://evil.example/100' }), /平台/);
  const preview = await service.previewImport('owned', { ...input('作品编号,标题,点赞,收藏\n100,第一篇,3,1'), accountId: a.id,
    basis: 'period', periodStart: '2026-10-01T00:00:00+08:00', periodEnd: '2026-10-23T00:00:00+08:00' });
  await service.confirmImport('owned', preview.token);
  const view = await service.view('owned');
  assert.equal(view.publications[0]!.history[0]!.basis, 'period');
  assert.equal(view.summaries[0]!.metrics.likes!.value, null);
});
test('反馈目录不能通过符号链接跳出当前项目', async () => {
  const { service, root } = await setup();
  const external = await mkdtemp(path.join(os.tmpdir(), 'ops-external-'));
  await symlink(external, path.join(root, 'operations-feedback'));
  await assert.rejects(service.addAccount('owned', { platform: 'xhs', name: '测试', platformAccountId: 'a' }), /目录/);
});

test('相同采集的链接查询串、域名和行序差异不产生重复快照', async () => {
  const {service}=await setup();
  const account=await service.addAccount('owned',{platform:'xhs',name:'验证账号',platformAccountId:'a'});
  const make=(text:string)=>({...input(text),accountId:account.id,mapping:{postId:'id',url:'url',likes:'likes'}});
  const one=await service.previewImport('owned',make('id,url,likes\n100,https://xiaohongshu.com/explore/100/?a=1,5\n101,https://www.xiaohongshu.com/explore/101,0'));
  await service.confirmImport('owned',one.token);
  const two=await service.previewImport('owned',make('id,url,likes\n101,https://xiaohongshu.com/explore/101///,0\n100,https://www.xiaohongshu.com/explore/100?a=2,5'));
  assert.equal(two.duplicate,true);
  assert.equal((await service.confirmImport('owned',two.token)).duplicate,true);
  assert.equal((await service.view('owned')).snapshotCount,2);
});

test('映射键序不改变同次采集的重复判断，同值的新采集保留历史', { skip: process.platform === 'win32' }, async () => {
  const { service, projectPath } = await setup();
  const account = await service.addAccount('owned', { platform: 'xhs', name: '测试号', platformAccountId: 'account-1' });
  const original = { ...input('作品编号,标题,点赞,收藏\n100,第一篇,5,0'), accountId: account.id };
  const first = await service.previewImport('owned', original);
  assert.deepEqual(await service.confirmImport('owned', first.token), { duplicate: false, imported: 1 });
  const reorderedMapping = { saves: '收藏', likes: '点赞', title: '标题', postId: '作品编号' };
  const reordered = await service.previewImport('owned', { ...original, mapping: reorderedMapping });
  assert.equal(reordered.digest, first.digest);
  assert.equal(reordered.duplicate, true);
  assert.deepEqual(await service.confirmImport('owned', reordered.token), { duplicate: true, imported: 0 });
  assert.equal((await service.view('owned')).snapshotCount, 1);
  const later = await service.previewImport('owned', { ...original, mapping: reorderedMapping, observedAt: '2026-10-24T12:00:00+08:00' });
  assert.notEqual(later.digest, first.digest);
  assert.equal(later.duplicate, false);
  assert.deepEqual(await service.confirmImport('owned', later.token), { duplicate: false, imported: 1 });
  const view = await new OperationsFeedbackService({ projectPath }).view('owned');
  assert.equal(view.snapshotCount, 2);
  assert.equal(view.publications.length, 1);
  assert.deepEqual(view.publications[0]!.history.map(snapshot => snapshot.observedAt), ['2026-10-23T04:00:00.000Z', '2026-10-24T04:00:00.000Z']);
  assert.deepEqual(view.publications[0]!.history.map(snapshot => snapshot.metrics.likes.value), [5, 5]);
  assert.equal(view.summaries[0]!.metrics.likes.value, 5);
});

test('验证目录后替换为外部符号链接，读取和写入阶段均拒绝且原内容不变', { skip: process.platform === 'win32' }, async context => {
  for (const stage of ['read', 'write'] as const) await context.test(stage, async () => {
    const { service, root } = await setup();
    await service.addAccount('owned', { platform: 'xhs', name: '原账号', platformAccountId: 'original' });
    const directory = path.join(root, 'operations-feedback');
    const preserved = path.join(root, 'operations-feedback-before-swap');
    const before = await readFile(path.join(directory, 'state.json'), 'utf8');
    const external = await mkdtemp(path.join(os.tmpdir(), 'ops-race-external-'));
    const externalState = '{"external":"必须保持原样"}\n';
    await writeFile(path.join(external, 'state.json'), externalState);
    let swaps = 0;
    async function swapDirectory() {
      await rename(directory, preserved);
      await symlink(external, directory);
      swaps++;
    }
    // 只包装实例现有私有方法，制造可重复的路径替换；生产无需测试钩子。
    const internal = service as unknown as {
      root(project: string, create?: boolean): Promise<string>;
      readState(directory: string): Promise<unknown>;
    };
    const originalRoot = internal.root.bind(service);
    const originalRead = internal.readState.bind(service);
    if (stage === 'read') {
      let validations = 0;
      internal.root = async (project, create) => {
        const result = await originalRoot(project, create);
        // change 内第二次验证完成后、目录句柄读取前替换。
        if (++validations === 2) await swapDirectory();
        return result;
      };
    } else {
      internal.readState = async value => {
        const loaded = await originalRead(value);
        // 状态已从真实项目读取，提交写入前替换，确保实际走到写路径。
        await swapDirectory();
        return loaded;
      };
    }
    await assert.rejects(service.addAccount('owned', { platform: 'xhs', name: '不能越界', platformAccountId: 'new' }), /目录|安全读写/);
    assert.equal(swaps, 1, '竞态替换必须实际触发');
    assert.equal(await readFile(path.join(external, 'state.json'), 'utf8'), externalState);
    assert.deepEqual(await readdir(external), ['state.json'], '外部目录不得产生写锁或临时文件');
    assert.equal(await readFile(path.join(preserved, 'state.json'), 'utf8'), before, '原项目文件也应保留');
  });
});

test('蚁小二取数先确认累计与字段，绑定后计划默认关闭，重开保留并能回收', async () => {
  const { root, projectPath } = await setup(); let calls = 0;
  const yixiaoer = { fetchContents: async () => ({ text: JSON.stringify([{ id: '100', title: '样本', likes: ++calls }]), observedAt: `2026-10-${23 + calls}T12:00:00+08:00`, fileName: '蚁小二.json', coverage: '工程样本范围' }) };
  const service = new OperationsFeedbackService({ projectPath, yixiaoer });
  const a = await service.addAccount('owned', { platform: 'xhs', name: '样本号', platformAccountId: 'remote-1' });
  await assert.rejects(service.setSchedule('owned',{ accountId:a.id,enabled:true,intervalHours:24 }),/先取得/);
  const remote = await service.fetchYixiaoer('owned',a.id);
  assert.equal((await service.view('owned')).snapshotCount,0);
  await assert.rejects(service.previewYixiaoer('owned',{ token:remote.token,mapping:{postId:'id',likes:'likes'},basis:'lifetime',confirmedCumulative:false }),/累计/);
  const preview = await service.previewYixiaoer('owned',{ token:remote.token,mapping:{postId:'id',title:'title',likes:'likes'},basis:'lifetime',confirmedCumulative:true });
  await service.confirmImport('owned',preview.token);
  const reopened = new OperationsFeedbackService({ projectPath,yixiaoer });
  const before = await reopened.view('owned');
  assert.equal(before.collectionPlans[0]!.enabled,false);
  assert.equal(before.publications[0]!.latest!.source.kind,'yixiaoer');
  assert.equal(before.publications[0]!.latest!.source.coverage,'工程样本范围');
  await reopened.setSchedule('owned',{ accountId:a.id,enabled:true,intervalHours:6 });
  await reopened.collectNow('owned',a.id);
  const after=await reopened.view('owned');
  assert.equal(after.snapshotCount,2); assert.equal(after.summaries[0]!.metrics.likes.value,2);
  assert.equal(after.collectionPlans[0]!.enabled,true); assert.equal(after.collectionPlans[0]!.state,'success');
  assert.ok(after.collectionPlans[0]!.nextRunAt);
  assert.ok((await readFile(path.join(root,'operations-feedback/state.json'),'utf8')).includes('collectionPlans'));
});

test('到期补一次，字段变化失败可见且不覆盖历史，关闭计划停止后续回收', async () => {
  const {root,projectPath}=await setup(); let calls=0, changed=false;
  const yixiaoer={fetchContents:async()=>({text:JSON.stringify([changed?{id:'100',newLikes:2}:{id:'100',likes:1}]),observedAt:new Date(Date.now()+ ++calls *1000).toISOString(),fileName:'蚁小二.json',coverage:'工程样本'})};
  const service=new OperationsFeedbackService({projectPath,projectIds:async()=>['owned'],yixiaoer});
  const a=await service.addAccount('owned',{platform:'douyin',name:'抖音样本',platformAccountId:'remote'});
  const remote=await service.fetchYixiaoer('owned',a.id);
  const preview=await service.previewYixiaoer('owned',{token:remote.token,mapping:{postId:'id',likes:'likes'},basis:'lifetime',confirmedCumulative:true});
  await service.confirmImport('owned',preview.token);
  await service.setSchedule('owned',{accountId:a.id,enabled:true,intervalHours:24});
  const file=path.join(root,'operations-feedback/state.json');
  const state=JSON.parse(await readFile(file,'utf8'));state.collectionPlans[0].nextRunAt='2020-01-01T00:00:00Z';await writeFile(file,JSON.stringify(state));
  changed=true;await service.runDue();await service.runDue();
  assert.equal(calls,2);
  const view=await service.view('owned');assert.equal(view.snapshotCount,1);assert.equal(view.collectionPlans[0]!.state,'failed');assert.match(view.collectionPlans[0]!.message,/列|字段/);
  await service.setSchedule('owned',{accountId:a.id,enabled:false,intervalHours:24});await service.runDue();assert.equal(calls,2);
  service.dispose();await service.runDue();assert.equal(calls,2);
});

test('关闭正在运行的计划会中止保存，X 与未绑定账号不发取数请求', async () => {
  const {projectPath}=await setup();let hold=false, calls=0;let release!:()=>void;
  const yixiaoer={fetchContents:async()=>{calls++;if(hold) await new Promise<void>(resolve=>{release=resolve;});return {text:'[{"id":"100","likes":1}]',observedAt:new Date().toISOString(),fileName:'蚁小二.json',coverage:'工程样本'};}};
  const service=new OperationsFeedbackService({projectPath,yixiaoer});
  const a=await service.addAccount('owned',{platform:'xhs',name:'样本',platformAccountId:'remote'});
  const x=await service.addAccount('owned',{platform:'x',name:'X',platformAccountId:'remote-x'});
  await assert.rejects(service.fetchYixiaoer('owned',x.id),/后续/);assert.equal(calls,0);
  const remote=await service.fetchYixiaoer('owned',a.id);const preview=await service.previewYixiaoer('owned',{token:remote.token,mapping:{postId:'id',likes:'likes'},basis:'lifetime',confirmedCumulative:true});await service.confirmImport('owned',preview.token);
  await service.setSchedule('owned',{accountId:a.id,enabled:true,intervalHours:6});hold=true;
  const work=service.collectNow('owned',a.id,true);const failure=assert.rejects(work,/停止|变化/);
  while(!release)await new Promise(resolve=>setTimeout(resolve,10));
  await service.setSchedule('owned',{accountId:a.id,enabled:false,intervalHours:6});release();await failure;
  const view=await service.view('owned');assert.equal(view.snapshotCount,1);assert.equal(view.collectionPlans[0]!.enabled,false);
});
