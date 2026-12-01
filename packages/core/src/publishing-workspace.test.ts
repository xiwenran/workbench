import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rename, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { PublishingWorkspaceService } from './publishing-workspace.js';
import { PublishingLedger } from './publishing-ledger.js';
import { PublishingAccountCadence } from './publishing-account-cadence.js';
import { BrowserPublishingService, type PublishingTask, type PublishingPreview } from './browser-publishing.js';
import {PublishingBeforeClickError} from './publishing-submission.js';
import { PublishingSafetyStop } from './publishing-safety.js';

test('无需设置页核对，发布准备时登录失效持久提示并可重试原任务，回写错误不盖登录原因',async()=>{
 const f=await fixture();let loggedIn=false,outcomes=0;
 const originalAdapter=f.options.adapter;
 const service=new PublishingWorkspaceService({...f.options,adapter:()=>{
  const adapter=originalAdapter();return {...adapter,prepare:async(task:PublishingTask)=>{if(!loggedIn)throw new PublishingSafetyStop('login');return adapter.prepare(task);}};
 },afterOutcome:async()=>{outcomes++;throw Error('write failed');}});
 try{
  let view=await service.createTask('p1',1,f.input),item=view.tasks[0]!;
  view=await service.prepare('p1',view.revision,item.id);
  assert.equal(view.tasks[0]!.requiredAction,'login');assert.match(view.tasks[0]!.message!,/当前要求登录/);
  assert.equal(view.tasks[0]!.status,'failed');assert.equal(f.submits(),0);
  assert.equal((await f.options.ledger.status('xiaohongshu','authorA')).stop,undefined);
  loggedIn=true;view=await service.retryPreparation('p1',view.revision,item.id,item.digest);
  assert.equal(view.tasks[0]!.status,'prepared');assert.equal(view.tasks[0]!.requiredAction,undefined);
  assert.equal(outcomes,0); // 无飞书关联不调用回写。
 }finally{await service.dispose();await f.service.dispose();}
});

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'publishing-workspace-'));
  for (const id of ['p1', 'p2']) { await mkdir(path.join(root, id)); await writeFile(path.join(root, id, 'image.png'), Buffer.from('89504e470d0a1a0a', 'hex')); }
  const hash = createHash('sha256').update(Buffer.from('89504e470d0a1a0a', 'hex')).digest('hex');
  let now = Date.parse('2026-10-27T10:00:00+08:00'), prepares = 0, submits = 0, account = 'authorA';
  const preview = (task: PublishingTask): PublishingPreview => ({ accountId: task.accountId, title: task.title, content: task.content, imageCount: 1, imageKeys: [hash], targetId: 'test-tab' });
  const options = { projectRoot: async (id: string) => { assert.ok(['p1', 'p2'].includes(id)); return path.join(root, id); }, ledger: new PublishingLedger(path.join(root, 'ledger')), now: () => now, adapter: () => ({ account: async () => ({ id: account, name: '测试账号' }), close() {}, prepare: async (task: PublishingTask) => { prepares++; return preview(task); }, inspect: async (task: PublishingTask) => preview(task), submit: async () => { submits++; }, verify: async () => ({ status: 'unknown' as const, reason: '离线测试没有真实作品' }) }) };
  const service = new PublishingWorkspaceService(options);
  let view = await service.addBinding('p1', 0, { name: '账号A', channel: 'bitbrowser', accountId: 'authorA', connectionId: 'window1' });
  const bindingId = view.bindings[0]!.id;
  const input = { bindingId, title: '测试标题', content: '测试正文', images: [path.join(root, 'p1', 'image.png')], scheduledAt: '2026-10-27T10:00:00+08:00', review: { rightsConfirmed: true, factsConfirmed: true, platformRulesConfirmed: true, aiGenerated: false, commercial: false } };
  return { root, options, service, input, bindingId, prepares: () => prepares, submits: () => submits, setAccount: (value: string) => { account = value; }, advance: (ms: number) => { now += ms; } };
}
async function prepared(f: Awaited<ReturnType<typeof fixture>>) {
  let view = await f.service.view('p1');
  view = await f.service.verifyBinding('p1', view.revision, f.bindingId);
  view = await f.service.createTask('p1', view.revision, f.input);
  return f.service.prepare('p1', view.revision, view.tasks[0]!.id);
}
test('停用比特发布后保留历史和取数绑定，旧排期不会准备或提交', async () => {
  const f = await fixture();
  const oldBinding = await f.service.addBinding('p2', 0, { name: '取数账号', channel: 'bitbrowser', accountId: '0123456789abcdef01234567', connectionId: 'window2' });
  let view = await prepared(f);
  const task = view.tasks[0]!;
  view = await f.service.approve('p1', view.revision, task.id, task.digest);
  const service = new PublishingWorkspaceService({ ...f.options, bitbrowserPublishing: false });
  try {
    const disabled = /比特浏览器发布已停用/;
    await assert.rejects(service.createTask('p1', view.revision, f.input), disabled);
    await assert.rejects(service.run('p1', view.revision, task.id), disabled);
    await service.start('p1');
    await service.tick('p1');
    assert.equal(f.prepares(), 1);
    assert.equal(f.submits(), 0);
    const saved = await service.view('p1');
    assert.deepEqual(saved.tasks, view.tasks);
    assert.equal((await service.publicationSummary('p1')).accounts[0]?.available, false);
    assert.equal((await service.feedbackBinding('p2', oldBinding.bindings[0]!.accountId)).profileId, 'window2');
  } finally { await service.dispose(); await f.service.dispose(); }
});
test('停用比特后旧准备任务不挡蚁小二，提交未明仍阻塞同账号', async () => {
  for (const legacyStatus of ['preparing', 'submitting'] as const) {
    const f = await fixture();
    let view = await prepared(f);
    const oldBitbrowser = view.tasks[0]!;
    view = await f.service.addBinding('p1', view.revision, { name: '账号A', channel: 'yixiaoer', accountId: 'authorA', connectionId: 'window2' });
    const yixiaoer = view.bindings.find(binding => binding.channel === 'yixiaoer')!;
    view = await f.service.verifyBinding('p1', view.revision, yixiaoer.id);
    view = await f.service.createTask('p1', view.revision, { ...f.input, bindingId: yixiaoer.id, title: '另一篇待发布作品' });
    const newTask = view.tasks.find(task => task.bindingId === yixiaoer.id)!;
    view = await f.service.prepare('p1', view.revision, newTask.id);
    view = await f.service.approve('p1', view.revision, newTask.id, newTask.digest);
    await f.service.dispose();

    const file = path.join(f.root, 'p1', '.publishing', 'workspace.json');
    const state = JSON.parse(await readFile(file, 'utf8')) as typeof view;
    state.tasks.find(task => task.id === oldBitbrowser.id)!.status = legacyStatus;
    await writeFile(file, JSON.stringify(state));

    const service = new PublishingWorkspaceService({ ...f.options, bitbrowserPublishing: false });
    try {
      await service.start('p1');
      await service.tick('p1');
      assert.equal(f.submits(), legacyStatus === 'preparing' ? 1 : 0, legacyStatus);
      assert.equal((await service.view('p1')).tasks.find(task => task.id === oldBitbrowser.id)?.status, legacyStatus);
    } finally { await service.dispose(); }
  }
});
test('飞书关联任务引用登记的原目录，改图或移走目录会在准备前拦住',async()=>{
 const f=await fixture();
 const original=path.join(f.root,'original.png');
 const bytes=await readFile(f.input.images[0]!);
 await writeFile(original,bytes);
 const root=await import('node:fs/promises').then(fs=>fs.realpath(f.root));
 const images=[path.join(root,'original.png')];
 const link={recordId:'recOriginal',fingerprint:'a'.repeat(64),bindingId:f.bindingId,expected:'b'.repeat(64),sourceId:'original-source'};
 const service=new PublishingWorkspaceService({...f.options,assertRegisteredReference:async(projectId,sourceId,files)=>{
  assert.equal(projectId,'p1');
  assert.equal(sourceId,'original-source');
  assert.deepEqual(files,images);
  await readFile(images[0]!).catch(()=>{throw Error('原笔记图片无法读取');});
 }});
 try{
  const id=await service.importFeishuTask('p1',{...f.input,images},link,[createHash('sha256').update(bytes).digest('hex')]);
  const view=await service.view('p1');
  assert.deepEqual(view.tasks[0]?.task.images,images);
  await writeFile(original,Buffer.concat([bytes,Buffer.from('changed')]));
  await assert.rejects(service.prepare('p1',view.revision,id),/素材已变化/);
  await rename(original,path.join(root,'moved.png'));
  await assert.rejects(service.prepare('p1',view.revision,id),/原笔记图片无法读取/);
  assert.equal(f.prepares(),0);
  assert.equal(f.submits(),0);
 }finally{await service.dispose();await f.service.dispose();}
});
test('同项目暂时占用时自动排期保持运行，释放后才提交且不虚计一次发布', async () => {
  const f = await fixture();
  const accountCadence = new PublishingAccountCadence(path.join(f.root, 'cadence.json'), f.options.now);
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  const service = new PublishingWorkspaceService({
    ...f.options, accountCadence, beforeSubmit: async () => true,
    adapter: () => ({
      ...f.options.adapter(),
      account: async () => { entered(); await held; return { id: 'authorA', name: '测试账号' }; },
    }),
  });
  let occupying: Promise<unknown> | undefined;
  try {
    const previous = await accountCadence.acquire('账号A');
    assert.ok(previous.allowed);
    await previous.finish(true);
    const id = await service.importFeishuTask('p1', f.input, {
      recordId: 'rec-busy', fingerprint: 'b'.repeat(64), bindingId: f.bindingId, expected: 'c'.repeat(64),
    });
    const view = await service.view('p1');
    const queued = await service.approve('p1', view.revision, id, view.tasks[0]!.digest);
    await service.start('p1', true);
    occupying = service.verifyBinding('p1', queued.revision, f.bindingId);
    await started;
    await service.tick('p1');
    const deferred = await service.view('p1');
    assert.equal(deferred.schedulerRunning, true);
    assert.equal(deferred.schedulerError, undefined);
    assert.equal(deferred.tasks[0]!.status, 'queued');
    assert.equal(f.submits(), 0);
    const available = await accountCadence.acquire('账号A');
    assert.ok(available.allowed);
    await available.finish(false);
    release();
    await occupying;
    await service.tick('p1');
    await service.tick('p1');
    assert.equal(f.submits(), 1);
  } finally { release(); await occupying?.catch(() => undefined); await service.dispose(); await f.service.dispose(); }
});
test('比特同步已到点的飞书排期，达到共享限频后半小时才提交原任务', async () => {
  const f = await fixture();
  const accountCadence = new PublishingAccountCadence(path.join(f.root, 'cadence.json'), f.options.now);
  const remoteTime = new Date(f.options.now() - 4 * 60 * 60_000).toISOString();
  const service = new PublishingWorkspaceService({
    ...f.options, accountCadence,
    beforeSubmit: async (_id, task) => task.scheduleScan && task.scheduledAt !== remoteTime
      ? { scheduledAt: remoteTime, expected: 'e'.repeat(64) } : task.scheduledAt === remoteTime,
  });
  try {
    for (let sent = 0; sent < 2; sent++) {
      const previous = await accountCadence.acquire('账号A');
      assert.ok(previous.allowed);
      await previous.finish(true);
    }
    const id = await service.importFeishuTask('p1', f.input, {
      recordId: 'rec-overdue', fingerprint: 'b'.repeat(64), bindingId: f.bindingId, expected: 'c'.repeat(64),
    });
    await service.start('p1', true);
    await service.tick('p1');
    const delayed = (await service.view('p1')).tasks[0]!;
    assert.equal(delayed.id, id);
    assert.equal(delayed.status, 'queued');
    assert.equal(delayed.scheduledAt, remoteTime);
    assert.match(delayed.message ?? '', /达到自动发布间隔/);
    assert.equal(f.prepares(), 0);
    f.advance(30 * 60_000 - 1);
    await service.tick('p1');
    assert.equal(f.submits(), 0);
    f.advance(1);
    await service.tick('p1');
    await service.tick('p1');
    assert.equal(f.submits(), 1);
    assert.equal((await service.view('p1')).tasks[0]!.id, id);
  } finally { await service.dispose(); await f.service.dispose(); }
});
test('到点核验新受理笔记，飞书写入失败只补写状态，原篇只提交一次', async () => {
  const f = await fixture(), postId = 'a'.repeat(24);
  let submits = 0, observations = 0, writes = 0, releases = 0;
  const service = new PublishingWorkspaceService({
    ...f.options,
    beforeSubmit: async () => true,
    afterOutcome: async (_projectId, item) => {
      if (item.status === 'published' && ++writes === 1) throw Error('飞书暂时不可用');
    },
    adapter: () => ({
      ...f.options.adapter(),
      submit: async (_task, _preview, progress) => {
        submits++;
        await progress?.({ stage: 'validated', code: 'validation-passed' });
        await progress?.({ stage: 'pointer-intent', code: 'pointer-dispatch-intent' });
        return { source: 'observed-create-response', postId, requestId: 'request-1' };
      },
      verify: async task => ({ status: 'pending', source: 'xiaohongshu-create-response', accountId: task.accountId, taskId: postId, providerStatus: 'accepted' }),
      observeCreatorPublication: async (task, submittedAt, id) => {
        assert.equal(id, postId);
        observations++;
        const evidence = { source: 'creator-published-list' as const, checkedAt: submittedAt, accountId: task.accountId };
        return observations === 1 ? { ...evidence, status: 'unresolved' }
          : { ...evidence, status: 'published', postId, title: task.title, publishedAt: submittedAt };
      },
      release: async () => { releases++; },
    }),
  });
  try {
    await service.importFeishuTask('p1', f.input, { recordId: 'rec-outcome', fingerprint: 'b'.repeat(64), bindingId: f.bindingId, expected: 'c'.repeat(64) });
    await service.start('p1');
    await service.tick('p1');
    assert.equal((await service.view('p1')).tasks[0]?.status, 'submitting');
    assert.equal(observations, 0);
    f.advance(5 * 60_000);
    await service.tick('p1');
    assert.equal((await service.view('p1')).tasks[0]?.status, 'submitting');
    assert.equal(observations, 1);
    await service.tick('p1');
    assert.equal(observations, 1);
    f.advance(30 * 60_000);
    await service.tick('p1');
    const item = (await service.view('p1')).tasks[0]!;
    assert.equal(item.status, 'published');
    assert.match(item.message ?? '', /飞书状态回写未完成/);
    f.advance(30 * 60_000);
    await service.tick('p1');
    const written = (await service.view('p1')).tasks[0]!;
    assert.equal(written.message, undefined);
    assert.equal(written.nextFeishuOutcomeCheckAt, undefined);
    assert.deepEqual({ submits, observations, writes, releases }, { submits: 1, observations: 2, writes: 2, releases: 3 });
  } finally { await service.dispose(); await f.service.dispose(); }
});
test('逐篇记录真实准备及提交次数，查询和扫描不增加次数，重启保留',async()=>{
 const f=await fixture();let fail=true;
 const service=new PublishingWorkspaceService({...f.options,adapter:()=>({...f.options.adapter(),prepare:async task=>{if(fail)throw new PublishingSafetyStop('login');return f.options.adapter().prepare(task);}})});
 try{
  let view=await service.createTask('p1',1,f.input),item=view.tasks[0]!;
  view=await service.prepare('p1',view.revision,item.id);
  let summary=await service.publicationSummary('p1');assert.equal(summary.noteCount,1);
  assert.equal(summary.tasks[0]!.attemptCounts.preparation,1);assert.equal(summary.tasks[0]!.attemptCounts.preparationFailures,1);assert.equal(summary.tasks[0]!.attemptCounts.submission,0);
  await service.publicationSummary('p1');await service.tick('p1');assert.equal((await service.publicationSummary('p1')).tasks[0]!.attemptCounts.preparation,1);
  fail=false;view=await service.retryPreparation('p1',view.revision,item.id,item.digest);
  view=await service.approve('p1',view.revision,item.id,item.digest);view=await service.run('p1',view.revision,item.id);
  summary=await service.publicationSummary('p1');assert.equal(summary.tasks[0]!.attemptCounts.preparation,3);assert.equal(summary.tasks[0]!.attemptCounts.submission,1);
  assert.equal(summary.tasks[0]!.attemptCounts.recordedSubmissionFailures,0);assert.equal(summary.tasks[0]!.attemptCounts.unconfirmedSubmissions,1);
  assert.equal(summary.tasks[0]!.status,'unknown');assert.equal(f.submits(),1);
  const reopened=new PublishingWorkspaceService(f.options);try{assert.deepEqual((await reopened.publicationSummary('p1')).tasks,summary.tasks);}finally{await reopened.dispose();}
 }finally{await service.dispose();await f.service.dispose();}
});
test('旧次数未记录就保留未知，原拦截原因与当前可用状态分开，只在真实重试时开始计数',async()=>{
 const f=await fixture();let view=await f.service.createTask('p1',1,f.input),item=view.tasks[0]!;
 const file=path.join(f.root,'p1','.publishing','workspace.json'),raw=JSON.parse(await readFile(file,'utf8'));
 delete raw.tasks[0].attemptStats;raw.tasks[0].status='failed';raw.tasks[0].message='该账号已暂停：另一篇旧任务缺失回执';
 await writeFile(file,JSON.stringify(raw));const before=await readFile(file,'utf8');
 let summary=await f.service.publicationSummary('p1'),counts=summary.tasks[0]!.attemptCounts;
 assert.equal(counts.preparation,null);assert.equal(counts.submission,0);assert.equal(counts.preparationFailures,null);
 assert.equal(summary.tasks[0]!.currentAccountAvailable,true);assert.equal(summary.tasks[0]!.reasonIsHistorical,true);assert.match(summary.tasks[0]!.description!,/误拦截/);
 assert.doesNotMatch(summary.tasks[0]!.lastFailureReason!,/账号已暂停/);assert.equal(await readFile(file,'utf8'),before);
 view=await f.service.retryPreparation('p1',view.revision,item.id,item.digest);summary=await f.service.publicationSummary('p1');counts=summary.tasks[0]!.attemptCounts;
 assert.equal(counts.preparation,null);assert.equal(counts.recordedPreparation,1);assert.equal(counts.submission,0);assert.equal(counts.coverage,'partial');
 assert.match(counts.previousOutcome!.reason!,/另一篇旧任务/);assert.equal(summary.noteCount,1);assert.equal(f.submits(),0);await f.service.dispose();
});
test('受控启动原子检查版本和授权，运行范围只含指定原任务，其他queued和飞书草稿不被接管',async()=>{
 const f=await fixture();f.input.scheduledAt='2026-10-27T11:00:00+08:00';let view=await prepared(f),first=view.tasks[0]!;
 view=await f.service.approve('p1',view.revision,first.id,first.digest);
 view=await f.service.createTask('p1',view.revision,{...f.input,title:'另一篇未在本次启动范围'});const second=view.tasks[1]!;
 view=await f.service.prepare('p1',view.revision,second.id);view=await f.service.approve('p1',view.revision,second.id,second.digest);
 const outside=await f.service.importFeishuTask('p1',{...f.input,title:'范围外飞书草稿'},{recordId:'recOutside1',fingerprint:'a'.repeat(64),expected:'b'.repeat(64),bindingId:f.bindingId});
 view=await f.service.view('p1');
 await assert.rejects(f.service.startControlled('p1',view.revision-1,[first.id]),/已变化/);
 await assert.rejects(f.service.startControlled('p1',view.revision,[first.id,first.id]),/清单/);
 await assert.rejects(f.service.startControlled('p1',view.revision,[outside]),/已批准任务/);
 assert.equal((await f.service.view('p1')).schedulerRunning,false);
 await f.service.startControlled('p1',view.revision,[first.id]);f.advance(3600_000);await f.service.tick('p1');
 view=await f.service.view('p1');assert.equal(f.submits(),1);assert.equal(f.prepares(),3);
 assert.equal(view.tasks.find(t=>t.id===first.id)!.status,'unknown');assert.equal(view.tasks.find(t=>t.id===second.id)!.status,'queued');assert.equal(view.tasks.find(t=>t.id===outside)!.status,'draft');
 await f.service.tick('p1');assert.equal(f.submits(),1);assert.equal((await f.service.view('p1')).schedulerRunning,true);await f.service.dispose();
});
test('重新准备只读检查未通过不计次数，缺失已有尝试或素材变化保留原记录',async()=>{
 const f=await fixture();let view=await prepared(f),item=view.tasks[0]!;
 const core=path.join(f.root,'p1','.publishing','attempts',item.id+'.json'),saved=core+'.preserved';
 await rename(core,saved);
 const file=path.join(f.root,'p1','.publishing','workspace.json'),raw=JSON.parse(await readFile(file,'utf8'));raw.tasks[0].status='failed';await writeFile(file,JSON.stringify(raw));
 view=await f.service.retryPreparation('p1',view.revision,item.id,item.digest);
 assert.equal(view.tasks[0]!.attemptStats!.preparationAttempts,1);assert.equal(view.tasks[0]!.attemptStats!.preparationFailures,0);assert.equal(f.prepares(),1);
 assert.match(view.tasks[0]!.message!,/记录缺失/);assert.equal(view.tasks[0]!.attemptStats!.last!.phase,'preflight');
 await rename(saved,core);await writeFile(f.input.images[0]!,Buffer.from('89504e470d0a1a0a00','hex'));
 view=await f.service.retryPreparation('p1',view.revision,item.id,item.digest);
 assert.equal(view.tasks[0]!.attemptStats!.preparationAttempts,1);assert.equal(view.tasks[0]!.attemptStats!.preparationFailures,0);assert.equal(f.prepares(),1);
 assert.match(view.tasks[0]!.message!,/素材.*变化/);await f.service.dispose();
});
test('受控启动冻结原内容与排期，同ID改期重新批准也不沿用本次启动许可',async()=>{
 const f=await fixture();f.input.scheduledAt='2026-10-27T11:00:00+08:00';let view=await prepared(f),item=view.tasks[0]!;
 view=await f.service.approve('p1',view.revision,item.id,item.digest);await f.service.startControlled('p1',view.revision,[item.id]);
 view=await f.service.reschedule('p1',view.revision,item.id,'2026-10-27T12:00:00+08:00');
 view=await f.service.approve('p1',view.revision,item.id,item.digest);
 await assert.rejects(f.service.startControlled('p1',view.revision,[item.id]),/已有其他排期/);
 f.advance(2*3600_000);await f.service.tick('p1');view=await f.service.view('p1');
 assert.equal(f.submits(),0);assert.equal(view.tasks[0]!.attemptStats!.submissionAttempts,0);assert.match(view.tasks[0]!.message!,/不在本次启动范围/);
 const revision=view.revision;await f.service.tick('p1');assert.equal((await f.service.view('p1')).revision,revision);await f.service.dispose();
});
test('原篇结果未知只冻结原篇，同账号不同笔记继续执行且调度保持运行',async()=>{
 const f=await fixture();
 let view=await prepared(f),first=view.tasks[0]!;
 view=await f.service.approve('p1',view.revision,first.id,first.digest);
 view=await f.service.createTask('p1',view.revision,{...f.input,title:'另一篇独立笔记',content:'不同内容'});
 const second=view.tasks[1]!;
 view=await f.service.prepare('p1',view.revision,second.id);
 view=await f.service.approve('p1',view.revision,second.id,second.digest);
 await f.service.start('p1');await f.service.tick('p1');view=await f.service.view('p1');
 assert.equal(view.schedulerRunning,true);assert.equal(f.submits(),2);
 assert.equal(view.tasks[0]!.status,'unknown');assert.equal(view.tasks[1]!.status,'unknown');
 await f.service.tick('p1');assert.equal(f.submits(),2);
 await assert.rejects(f.service.retryPreparation('p1',view.revision,first.id,first.digest),/仅准备失败/);
 await f.service.dispose();
});
test('reserve前被旧暂停拦住的失败任务按原编号重新准备，不新增任务或发布授权',async()=>{
 const f=await fixture();let view=await f.service.createTask('p1',1,f.input),item=view.tasks[0]!;
 await f.service.ledger.pause('xiaohongshu','authorA','测试原账号停止');
 view=await f.service.prepare('p1',view.revision,item.id);assert.equal(view.tasks[0]!.record?.attemptId,undefined);assert.equal(f.prepares(),0);
 const stopped=await f.service.ledger.status('xiaohongshu','authorA');await f.service.ledger.acknowledge('xiaohongshu','authorA',stopped.digest,'测试恢复');
 await assert.rejects(f.service.retryPreparation('p1',view.revision,item.id,'old'),/仅准备失败/);
 view=await f.service.retryPreparation('p1',view.revision,item.id,item.digest);
 assert.equal(view.tasks.length,1);assert.equal(view.tasks[0]!.id,item.id);assert.equal(view.tasks[0]!.status,'prepared');
 assert.equal(view.tasks[0]!.approvedDigest,undefined);assert.equal(f.prepares(),1);assert.equal(f.submits(),0);
 await f.service.dispose();
});
test('一个账号的安全停止只失败原任务，其他账号的排期继续',async()=>{
 const f=await fixture();let view=await prepared(f),first=view.tasks[0]!;
 view=await f.service.approve('p1',view.revision,first.id,first.digest);
 view=await f.service.addBinding('p1',view.revision,{name:'账号B',channel:'bitbrowser',accountId:'authorB',connectionId:'window2'});
 view=await f.service.createTask('p1',view.revision,{...f.input,bindingId:view.bindings[1]!.id,title:'另一个账号的笔记'});
 const second=view.tasks[1]!;
 view=await f.service.prepare('p1',view.revision,second.id);view=await f.service.approve('p1',view.revision,second.id,second.digest);
 await f.service.ledger.pause('xiaohongshu','authorA','身份不符');
 await f.service.start('p1');await f.service.tick('p1');view=await f.service.view('p1');
 assert.equal(view.tasks[0]!.status,'failed');assert.equal(view.tasks[0]!.approvedDigest,undefined);
 assert.equal(view.tasks[1]!.status,'unknown');assert.equal(f.submits(),1);assert.equal(view.schedulerRunning,true);
 await f.service.dispose();
});
test('原页续填保留失败、摘要与账本门禁，只将明确编号交给原适配器且不提交', async () => {
  const f = await fixture(), targets: (string | undefined)[] = [];
  let fail = true;
  const service = new PublishingWorkspaceService({ ...f.options, adapter: (_binding, _connection, target) => {
    targets.push(target);
    return { ...f.options.adapter(), prepare: async task => { if (fail) throw new Error('准备失败'); return f.options.adapter().prepare(task); } };
  } });
  let view = await service.verifyBinding('p1', 1, f.bindingId);
  view = await service.createTask('p1', view.revision, f.input);
  const item = view.tasks[0]!, target = 'a'.repeat(32);
  await assert.rejects(service.retryPreparation('p1', view.revision, item.id, item.digest, target), /仅准备失败/);
  view = await service.prepare('p1', view.revision, item.id);
  assert.equal(view.tasks[0]!.status, 'failed');
  const count = targets.length;
  await assert.rejects(service.retryPreparation('p1', view.revision, item.id, 'old', target), /仅准备失败/);
  await assert.rejects(service.retryPreparation('p1', view.revision, item.id, item.digest, 'invalid'), /编号无效/);
  assert.equal(targets.length, count);
  const account = await service.ledger.status('xiaohongshu', 'authorA');
  await service.ledger.acknowledge('xiaohongshu', 'authorA', account.digest, '已检查原页，未提交');
  fail = false;
  view = await service.retryPreparation('p1', view.revision, item.id, item.digest, target);
  assert.equal(targets.at(-1), target); assert.equal(view.tasks[0]!.status, 'prepared'); assert.equal(f.submits(), 0);
  await service.dispose(); await f.service.dispose();
});
test('运营取数只读复用明确比特绑定，停用与连接变化立即反映且不准备发布',async()=>{
 const f=await fixture(),uid='a'.repeat(24);let view=await f.service.view('p1');
 view=await f.service.addBinding('p1',view.revision,{name:'数据账号',channel:'bitbrowser',accountId:uid,connectionId:'feedback-window'});
 const bound=await f.service.feedbackBinding('p1',uid);assert.equal(bound.profileId,'feedback-window');assert.match(bound.bindingKey,/^[a-f0-9]{64}$/);
 await assert.rejects(f.service.feedbackBinding('p2',uid),/没有可用的既有比特取数绑定/);
 view=await f.service.setConnection('p1',view.revision,{address:'http://127.0.0.1:54346',apiKey:null});
 assert.notEqual((await f.service.feedbackBinding('p1',uid)).bindingKey,bound.bindingKey);
 await f.service.setBindingEnabled('p1',view.revision,view.bindings.find(b=>b.accountId===uid)!.id,false);
 await assert.rejects(f.service.feedbackBinding('p1',uid),/没有可用的既有比特取数绑定/);assert.equal(f.prepares(),0);assert.equal(f.submits(),0);await f.service.dispose();
});
test('比特已受理后调度器不反复打开网页，显式核验也不再提交',async()=>{
 const f=await fixture();let submits=0,verifies=0;
 const service=new PublishingWorkspaceService({...f.options,adapter:binding=>({...f.options.adapter(),submit:async()=>{submits++;return {source:'observed-create-response' as const,postId:'a'.repeat(24),requestId:'request'};},verify:async()=>{verifies++;return {status:'pending' as const,source:'xiaohongshu-create-response' as const,taskId:'a'.repeat(24),accountId:binding.accountId,providerStatus:'accepted' as const};}})});
 let view=await service.verifyBinding('p1',1,f.bindingId);view=await service.createTask('p1',view.revision,f.input);const item=view.tasks[0]!;
 view=await service.prepare('p1',view.revision,item.id);view=await service.approve('p1',view.revision,item.id,item.digest);
 await service.start('p1');await service.tick('p1');assert.equal(submits,1);assert.equal(verifies,1);
 await service.tick('p1');await service.tick('p1');assert.equal(verifies,1);assert.match((await service.view('p1')).tasks[0]!.message!,/已受理/);
 view=await service.view('p1');await service.verify('p1',view.revision,item.id);assert.equal(verifies,2);assert.equal(submits,1);await service.dispose();
});
test('明确未发送输入的前置失败回到待确认并撤销旧授权，调度不会自动重试',async()=>{
 const f=await fixture();let calls=0;
 const service=new PublishingWorkspaceService({...f.options,adapter:()=>({...f.options.adapter(),submit:async()=>{calls++;throw new PublishingBeforeClickError('target-unavailable');}})});
 let view=await service.verifyBinding('p1',1,f.bindingId);view=await service.createTask('p1',view.revision,f.input);const item=view.tasks[0]!;
 view=await service.prepare('p1',view.revision,item.id);view=await service.approve('p1',view.revision,item.id,item.digest);
 await service.start('p1');await service.tick('p1');view=await service.view('p1');
 assert.equal(view.tasks[0]!.status,'prepared');assert.equal(view.tasks[0]!.approvedDigest,undefined);assert.match(view.tasks[0]!.message!,/尚未发送鼠标/);
 await service.tick('p1');assert.equal(calls,1);assert.ok((await f.options.ledger.status('xiaohongshu','authorA')).stop);await service.dispose();
});
test('最终只读复核失败的核心记录会同步回待确认，不误记为已提交未知',async()=>{
 const f=await fixture();let submits=0;
 const service=new PublishingWorkspaceService({...f.options,adapter:()=>({...f.options.adapter(),inspect:async()=>{throw Error('synthetic private read failure');},submit:async()=>{submits++;}})});
 let view=await service.verifyBinding('p1',1,f.bindingId);view=await service.createTask('p1',view.revision,f.input);const item=view.tasks[0]!;
 view=await service.prepare('p1',view.revision,item.id);view=await service.approve('p1',view.revision,item.id,item.digest);
 await service.start('p1');await service.tick('p1');view=await service.view('p1');
 assert.equal(view.tasks[0]!.status,'prepared');assert.equal(view.tasks[0]!.approvedDigest,undefined);assert.equal(submits,0);
 assert.equal(view.tasks[0]!.record?.submissionFailure?.noPointerInput,true);assert.doesNotMatch(view.tasks[0]!.message!,/synthetic private/);await service.dispose();
});
test('保存账号即可准备但发布仍需排期授权，重开不会自动执行，未知不能重发', async () => {
  const f = await fixture();
  let view = await f.service.createTask('p1', 1, f.input), task = view.tasks[0]!;
  assert.equal(f.prepares(), 0);
  assert.equal(view.bindings[0]!.verifiedAt, undefined);
  view = await f.service.prepare('p1', view.revision, task.id);
  await assert.rejects(f.service.run('p1', view.revision, task.id), /明确发布授权/);
  view = await f.service.approve('p1', view.revision, task.id, task.digest);
  const reopened = new PublishingWorkspaceService(f.options);
  assert.equal((await reopened.view('p1')).schedulerRunning, false);
  await reopened.tick('p1'); assert.equal(f.submits(), 0);
  await reopened.start('p1'); await reopened.tick('p1');
  view = await reopened.view('p1'); assert.equal(view.tasks[0]!.status, 'unknown'); assert.equal(f.submits(), 1);
  await assert.rejects(reopened.run('p1', view.revision, task.id), /明确发布授权/);
  await reopened.dispose(); await f.service.dispose();
});
test('旧版本、重复任务、跨项目绑定与项目外图片均拒绝，账号错配不会上传', async () => {
  const f = await fixture();
  await assert.rejects(f.service.createTask('p1', 0, f.input), /数据已变化/);
  let view = await f.service.createTask('p1', 1, f.input);
  await assert.rejects(f.service.createTask('p1', view.revision, f.input), /相同内容/);
  await assert.rejects(f.service.createTask('p2', 0, f.input), /账号不存在/);
  await assert.rejects(f.service.createTask('p1', view.revision, { ...f.input, title: '另一篇', images: [path.join(f.root, 'p2', 'image.png')] }), /当前项目内/);
  f.setAccount('wrong'); await assert.rejects(f.service.verifyBinding('p1', view.revision, f.bindingId), /不一致/);
  assert.equal(f.prepares(), 0);
  assert.ok((await f.options.ledger.status('xiaohongshu', 'authorA')).stop);
});
test('停止执行器保留排期，错过时间不会批量补发，取消记录持久保留', async () => {
  const f = await fixture(); let view = await prepared(f), task = view.tasks[0]!;
  view = await f.service.approve('p1', view.revision, task.id, task.digest);
  await f.service.start('p1'); f.service.stop('p1'); await f.service.tick('p1'); assert.equal(f.submits(), 0);
  f.advance(16 * 60_000); await f.service.start('p1'); await f.service.tick('p1');
  view = await f.service.view('p1'); assert.equal(view.tasks[0]!.status, 'prepared'); assert.equal(f.submits(), 0);
  view = await f.service.cancel('p1', view.revision, task.id); assert.equal(view.tasks[0]!.status, 'cancelled');
  assert.equal((await new PublishingWorkspaceService(f.options).view('p1')).tasks[0]!.status, 'cancelled'); await f.service.dispose();
});
test('项目发布目录链接、损坏记录和存活锁不会静默变成空数据', async () => {
  const f = await fixture();
  await symlink(path.join(f.root, 'p1', '.publishing'), path.join(f.root, 'p2', '.publishing'));
  await assert.rejects(f.service.view('p2'), /异常链接/);
  await writeFile(path.join(f.root, 'p1', '.publishing', 'workspace.lock'), JSON.stringify({ pid: process.pid }));
  await assert.rejects(f.service.recoverProject('p1'), /仍存在/);
  await writeFile(path.join(f.root, 'p1', '.publishing', 'workspace.json'), '{broken');
  await assert.rejects(f.service.view('p1'), /记录损坏/);
});
test('两条渠道为相同平台UID登记不同环境后，任务仍共享内容防重复', async () => {
  const f = await fixture(); let view = await f.service.createTask('p1', 1, f.input);
  view = await f.service.addBinding('p1', view.revision, { name: '蚁小二账号A', channel: 'yixiaoer', accountId: 'authorA', connectionId: 'providerA' });
  await assert.rejects(f.service.createTask('p1', view.revision, { ...f.input, bindingId: view.bindings[1]!.id }), /相同内容/);
});
test('核对身份异常后，同一账号另一渠道也受共享暂停约束', async () => {
  const f = await fixture(); let view = await f.service.verifyBinding('p1', 1, f.bindingId);
  view = await f.service.addBinding('p1', view.revision, { name: '另一渠道', channel: 'yixiaoer', accountId: 'authorA', connectionId: 'providerA' });
  const second = view.bindings[1]!.id;
  view = await f.service.verifyBinding('p1', view.revision, second);
  view = await f.service.createTask('p1', view.revision, { ...f.input, bindingId: second });
  f.setAccount('wrong'); await assert.rejects(f.service.verifyBinding('p1', view.revision, f.bindingId), /不一致/);
  view = await f.service.view('p1');
  view = await f.service.prepare('p1', view.revision, view.tasks[0]!.id);
  assert.equal(view.tasks[0]!.status, 'failed'); assert.equal(f.prepares(), 0);
});
test('蚁小二等待期间只查原任务，同账号下一篇等待终态，不重复提交', async () => {
  const f = await fixture(); let final = false, submits = 0;
  const service = new PublishingWorkspaceService({ ...f.options, adapter: () => ({ ...f.options.adapter(),
    submit: async () => ({ source: 'yixiaoer-create-response' as const, taskId: `remote-${++submits}` }),
    verify: async (task, _preview, receipt) => final
      ? ({ status: 'published' as const, source: 'yixiaoer-task' as const, taskId: receipt?.source === 'yixiaoer-create-response' ? receipt.taskId : '', accountId: task.accountId, providerStatus: 'allsuccessful' as const })
      : ({ status: 'pending' as const, source: 'yixiaoer-task' as const, taskId: receipt?.source === 'yixiaoer-create-response' ? receipt.taskId : '' })
  }) });
  let view = await service.addBinding('p1', 1, { name: '远端A', channel: 'yixiaoer', accountId: 'authorA', connectionId: 'providerA' });
  const binding = view.bindings[1]!.id; view = await service.verifyBinding('p1', view.revision, binding);
  for (const content of ['第一篇正文', '第二篇正文']) {
    view = await service.createTask('p1', view.revision, { ...f.input, bindingId: binding, content });
    const item = view.tasks.at(-1)!; view = await service.prepare('p1', view.revision, item.id);
    view = await service.approve('p1', view.revision, item.id, item.digest);
  }
  await service.start('p1'); await service.tick('p1'); assert.equal(submits, 1);
  await service.tick('p1'); assert.equal(submits, 1); assert.equal((await service.view('p1')).tasks[1]!.status, 'queued');
  final = true; await service.tick('p1'); assert.equal(submits, 2);
  assert.equal((await service.view('p1')).tasks.every(task => task.status === 'published'), true);
  await service.dispose();
});

test('人工登记保留原自动历史与账号暂停，比特等待不会后台开页，显式核验不发布', async () => {
  const f = await fixture(); let observes = 0, available = false;
  const service = new PublishingWorkspaceService({ ...f.options, adapter: () => ({ ...f.options.adapter(), observeManualPublication: async (task, postId) => {
    observes++;
    return available ? { status: 'available' as const, postId, accountId: task.accountId, title: task.title, content: task.content, imageCount: task.images.length, url: `https://www.xiaohongshu.com/explore/${postId}` } : { status: 'pending' as const, postId };
  } }) });
  let view = await prepared({ ...f, service }); const item = view.tasks[0]!, postId = 'a'.repeat(24);
  await service.ledger.pause('xiaohongshu', 'authorA', '等待人工核对');
  await assert.rejects(service.registerManual('p1', view.revision, item.id, 'old', { reference: postId, confirmed: true }), /重新核对/);
  await assert.rejects(service.registerManual('p1', view.revision, item.id, item.digest, { reference: postId, confirmed: false } as never), /明确确认/);
  view = await service.registerManual('p1', view.revision, item.id, item.digest, { reference: postId, confirmed: true });
  assert.equal(view.tasks[0]!.status, 'submitting'); assert.equal(view.tasks[0]!.record?.evidence?.status, 'pending');
  assert.equal(view.tasks[0]!.record?.manualPublication?.originalAutomatic.status, 'prepared');
  assert.equal(view.tasks[0]!.record?.manualPublication?.postId, postId); assert.equal(view.tasks[0]!.approvedDigest, undefined);
  assert.equal((await service.ledger.status('xiaohongshu', 'authorA')).stop?.reason, '等待人工核对');
  assert.equal(observes, 1); assert.equal(f.submits(), 0);
  await assert.rejects(service.run('p1', view.revision, item.id), /人工提交/);
  await assert.rejects(service.retryPreparation('p1', view.revision, item.id, item.digest), /人工提交/);
  await service.start('p1'); await service.tick('p1'); await service.tick('p1'); assert.equal(observes, 1);
  available = true; const verified = await service.verify('p1', view.revision, item.id);
  assert.equal(verified.tasks[0]!.status, 'published');
  const evidence = verified.tasks[0]!.record?.evidence; assert.ok(evidence?.status === 'published'); assert.equal(evidence.source, 'manual-user-confirmation');
  assert.equal(observes, 2); assert.equal(f.submits(), 0); assert.equal(f.prepares(), 1);
  assert.equal((await service.ledger.status('xiaohongshu', 'authorA')).stop?.reason, '等待人工核对');
  await service.dispose(); await f.service.dispose();
});

test('上传副本清理只开放已发布任务，未知回执不再重试且账号暂停不清除（清理副作用stub）', async () => {
  const f = await fixture();
  const directory = path.join(f.root, 'p1', '.publishing', 'upload-snapshots', 'isolated');
  const service = new PublishingWorkspaceService({ ...f.options, adapter: () => ({ ...f.options.adapter(), prepare: async task => ({ ...await f.options.adapter().prepare(task), uploadSnapshot: { directory, files: [path.join(directory, '0.png')] } }), observeManualPublication: async (task, postId) => ({ status: 'available' as const, postId, accountId: task.accountId, title: task.title, content: task.content, imageCount: 1, url: `https://www.xiaohongshu.com/explore/${postId}` }) }) });
  const originalPreview = BrowserPublishingService.prototype.previewSnapshotCleanup, originalCleanup = BrowserPublishingService.prototype.cleanupSnapshot;
  let previews = 0, cleans = 0;
  BrowserPublishingService.prototype.previewSnapshotCleanup = async function (id) {
    previews++; const record = await this.read(id);
    return { digest: 'c'.repeat(64), taskId: id, taskDigest: record.digest, directory, files: [{ path: path.join(directory, '0.png'), bytes: 8, sha256: 'a'.repeat(64) }], totalBytes: 8, destination: 'trash' };
  };
  BrowserPublishingService.prototype.cleanupSnapshot = async (_id, planDigest) => { cleans++; return { status: 'unknown', at: new Date().toISOString(), planDigest, bytes: 8, originalDirectory: directory, code: 'trash-failed' }; };
  try {
    const before = await prepared({ ...f, service }), item = before.tasks[0]!;
    await assert.rejects(service.previewSnapshotCleanup('p1', before.revision, item.id), /仅已确认发布/); assert.equal(previews, 0);
    await service.ledger.pause('xiaohongshu', 'authorA', '清理不解除暂停');
    let view = await service.registerManual('p1', before.revision, item.id, item.digest, { reference: 'a'.repeat(24), confirmed: true });
    assert.equal(view.tasks[0]!.status, 'published');
    const plan = await service.previewSnapshotCleanup('p1', view.revision, item.id); assert.equal(plan.totalBytes, 8); assert.equal(previews, 1);
    await assert.rejects(service.cleanupSnapshot('p1', view.revision, item.id, 'old'), /预览并明确确认/); assert.equal(cleans, 0);
    view = await service.cleanupSnapshot('p1', view.revision, item.id, plan.digest);
    assert.equal(view.tasks[0]!.record?.snapshotCleanup?.status, 'unknown'); assert.equal(cleans, 1);
    await assert.rejects(service.previewSnapshotCleanup('p1', view.revision, item.id), /仅已确认发布/);
    await assert.rejects(service.cleanupSnapshot('p1', view.revision, item.id, plan.digest), /不再重试/); assert.equal(cleans, 1);
    assert.equal((await service.ledger.status('xiaohongshu', 'authorA')).stop?.reason, '清理不解除暂停');
  } finally { BrowserPublishingService.prototype.previewSnapshotCleanup = originalPreview; BrowserPublishingService.prototype.cleanupSnapshot = originalCleanup; await service.dispose(); await f.service.dispose(); }
});

test('飞书回写失败保留原提交状态与防重复记录，不再次提交',async()=>{
 const f=await fixture();const service=new PublishingWorkspaceService({...f.options,beforeSubmit:async()=>true,afterOutcome:async()=>{throw Error('mock Feishu write failure');}});
 try{
  let view=await service.verifyBinding('p1',1,f.bindingId);
  const id=await service.importFeishuTask('p1',f.input,{recordId:'rec-fixture',fingerprint:'a'.repeat(64),bindingId:f.bindingId,expected:'b'.repeat(64)});
  view=await service.view('p1');view=await service.prepare('p1',view.revision,id);view=await service.approve('p1',view.revision,id,view.tasks[0]!.digest);
  view=await service.run('p1',view.revision,id);assert.equal(view.tasks[0]!.status,'unknown');assert.match(view.tasks[0]!.message!,/回写未完成/);assert.equal(f.submits(),1);
  await assert.rejects(service.run('p1',view.revision,id),/授权/);assert.equal(f.submits(),1);
 }finally{await service.dispose();await f.service.dispose();}
});

test('十五篇未来排期零浏览器调用，到点逐篇准备并先持久保存后释放，旧网页不作为执行依赖',async()=>{
 const f=await fixture();const events:string[]=[];let instances=0;
 const service:PublishingWorkspaceService=new PublishingWorkspaceService({...f.options,adapter:()=>{
   instances++;const a=f.options.adapter();return {...a,
     prepare:async task=>{events.push('prepare:'+task.taskId);return a.prepare(task);},
     submit:async()=>{events.push('submit');return {source:'observed-create-response' as const,postId:'a'.repeat(24),requestId:'request1'};},
     verify:async task=>({status:'pending' as const,source:'xiaohongshu-create-response' as const,taskId:'a'.repeat(24),accountId:task.accountId,providerStatus:'accepted' as const}),
     release:async task=>{const saved=await service.view('p1');assert.equal(saved.tasks.find(t=>t.id===task.taskId)!.record?.submissionReceipt?.source,'observed-create-response');events.push('release:'+task.taskId);},
     close:()=>events.push('close')};
 }});
 try{
  let view=await service.view('p1');const ids:string[]=[];
  for(let i=0;i<15;i++){
   view=await service.createTask('p1',view.revision,{...f.input,title:'第'+i+'篇',scheduledAt:new Date(Date.parse(f.input.scheduledAt)+3600_000*(i+1)).toISOString()});
   const item=view.tasks.at(-1)!;ids.push(item.id);view=await service.approve('p1',view.revision,item.id,item.digest);
  }
  await service.startControlled('p1',view.revision,ids);await service.tick('p1');await service.tick('p1');
  assert.equal(instances,0);assert.equal(f.prepares(),0);assert.equal(events.length,0);
  f.advance(3600_000);await service.tick('p1');view=await service.view('p1');
  assert.deepEqual(events,['prepare:'+ids[0],'submit','release:'+ids[0],'close']);
  assert.equal(view.tasks[0]!.status,'submitting');assert.equal(view.tasks[1]!.status,'queued');
  await service.ledger.assertAvailable('xiaohongshu','authorA');await service.tick('p1');assert.equal(instances,1);
  f.advance(3600_000);await service.tick('p1');assert.equal(instances,2);assert.equal(f.prepares(),2);
  assert.equal((await service.view('p1')).tasks.filter(t=>t.status==='queued').length,13);
 }finally{await service.dispose();await f.service.dispose();}
});
test('到点准备期间停止不提交，准备失败只影响本篇，关闭失败保留已受理事实',async()=>{
 const f=await fixture();let release!:()=>void;let entered!:()=>void;const seen=new Promise<void>(r=>entered=r),gate=new Promise<void>(r=>release=r);let releases=0;
 const service=new PublishingWorkspaceService({...f.options,adapter:()=>({...f.options.adapter(),prepare:async task=>{entered();await gate;return f.options.adapter().prepare(task);},release:async()=>{releases++;}})});
 try{
  let view=await service.createTask('p1',1,f.input),item=view.tasks[0]!;view=await service.approve('p1',view.revision,item.id,item.digest);
  await service.start('p1');const tick=service.tick('p1');await seen;service.stop('p1');release();await tick;
  view=await service.view('p1');assert.equal(view.tasks[0]!.status,'queued');assert.equal(f.submits(),0);assert.equal(releases,1);
 }finally{await service.dispose();await f.service.dispose();}
});
test('到点浏览器准备失败仍释放本篇，不连带拦住同账号后续笔记',async()=>{
 const f=await fixture();let releases=0;
 const service=new PublishingWorkspaceService({...f.options,adapter:()=>({...f.options.adapter(),prepare:async task=>{if(task.title==='故障篇')throw Error('本篇上传失败');return f.options.adapter().prepare(task);},release:async()=>{releases++;}})});
 try{
  let view=await service.view('p1');for(const title of ['故障篇','正常篇']){view=await service.createTask('p1',view.revision,{...f.input,title});const item=view.tasks.at(-1)!;view=await service.approve('p1',view.revision,item.id,item.digest);}
  await service.start('p1');await service.tick('p1');view=await service.view('p1');assert.equal(view.tasks[0]!.status,'failed');assert.equal(view.tasks[1]!.status,'unknown');assert.equal(f.submits(),1);assert.equal(releases,2);
 }finally{await service.dispose();await f.service.dispose();}
});
test('关闭未确认不会覆盖本篇受理回执，也不触发重新发布',async()=>{
 const f=await fixture();let submits=0;
 const service=new PublishingWorkspaceService({...f.options,adapter:()=>({...f.options.adapter(),submit:async()=>{submits++;return {source:'observed-create-response' as const,postId:'a'.repeat(24),requestId:'request1'};},verify:async task=>({status:'pending' as const,source:'xiaohongshu-create-response' as const,taskId:'a'.repeat(24),accountId:task.accountId,providerStatus:'accepted' as const}),release:async()=>{throw Error('关闭响应未知');}})});
 try{let view=await service.createTask('p1',1,f.input),item=view.tasks[0]!;view=await service.approve('p1',view.revision,item.id,item.digest);await service.start('p1');await service.tick('p1');await service.tick('p1');view=await service.view('p1');assert.equal(submits,1);assert.equal(view.tasks[0]!.status,'submitting');assert.match(view.tasks[0]!.message!,/未确认关闭/);assert.ok(view.tasks[0]!.record?.submissionReceipt);}
 finally{await service.dispose();await f.service.dispose();}
});

test('最终检查期间停止时，发布按钮的鼠标意图仍被拦住',async()=>{
 const f=await fixture();let pointer=0;
 const service=new PublishingWorkspaceService({...f.options,adapter:()=>({...f.options.adapter(),submit:async(_task,_preview,progress)=>{
  await progress?.({stage:'validated',code:'validation-passed'});service.stop('p1');
  await progress?.({stage:'pointer-intent',code:'pointer-dispatch-intent'});pointer++;
 }})});
 try{let view=await service.createTask('p1',1,f.input),item=view.tasks[0]!;view=await service.approve('p1',view.revision,item.id,item.digest);await service.start('p1');await service.tick('p1');view=await service.view('p1');assert.equal(pointer,0);assert.equal(view.tasks[0]!.record?.submissionFailure?.noPointerInput,true);}
 finally{await service.dispose();await f.service.dispose();}
});
test('准备后飞书读取抛错也释放已保存页面，下一篇不保留常驻网页',async()=>{
 const f=await fixture();let releases=0,checks=0;
 const service=new PublishingWorkspaceService({...f.options,beforeSubmit:async()=>{if(++checks===2)throw Error('飞书读取失败');return true;},adapter:()=>({...f.options.adapter(),release:async()=>{releases++;}})});
 try{let view=await service.view('p1');const id=await service.importFeishuTask('p1',f.input,{recordId:'rec-network',fingerprint:'b'.repeat(64),bindingId:f.bindingId,expected:'c'.repeat(64)});view=await service.view('p1');view=await service.approve('p1',view.revision,id,view.tasks[0]!.digest);await assert.rejects(service.run('p1',view.revision,id),/飞书读取失败/);assert.equal(releases,1);assert.equal(f.submits(),0);assert.equal((await service.view('p1')).tasks[0]!.record?.status,'prepared');}
 finally{await service.dispose();await f.service.dispose();}
});

test('发布意图持久保存期间停止，保存返回后仍不输入发布鼠标',async()=>{
 const f=await fixture();let pointer=0;const original=BrowserPublishingService.prototype['save'];
 const service=new PublishingWorkspaceService({...f.options,adapter:()=>({...f.options.adapter(),submit:async(_t,_p,progress)=>{
   await progress?.({stage:'validated',code:'validation-passed'});await progress?.({stage:'pointer-intent',code:'pointer-dispatch-intent'});pointer++;
 }})});
 BrowserPublishingService.prototype['save']=async function(record){await original.call(this,record);if(record.submissionLog?.at(-1)?.stage==='pointer-intent')service.stop('p1');};
 try{let view=await service.createTask('p1',1,f.input),item=view.tasks[0]!;view=await service.approve('p1',view.revision,item.id,item.digest);await service.start('p1');await service.tick('p1');assert.equal(pointer,0);assert.ok((await service.view('p1')).tasks[0]!.record?.submissionLog?.some(e=>e.stage==='pointer-intent'));}
 finally{BrowserPublishingService.prototype['save']=original;await service.dispose();await f.service.dispose();}
});


test('登记发布账号时自动加入共用白名单，比特自动发布也校验白名单', async () => {
  const f = await fixture();
  const authFile = path.join(f.root, 'p1', '.zhifa', 'runtime', 'authorization.json');
  assert.deepEqual(JSON.parse(await readFile(authFile, 'utf8')).xiaohongshu, ['账号A']);
  let view = await f.service.addBinding('p1', (await f.service.view('p1')).revision, {
    name: '账号B', channel: 'yixiaoer', accountId: 'authorB', connectionId: 'providerB',
  });
  assert.deepEqual(JSON.parse(await readFile(authFile, 'utf8')).xiaohongshu, ['账号A', '账号B']);
  assert.equal(view.bindings.length, 2);

  const service = new PublishingWorkspaceService({ ...f.options, beforeSubmit: async () => true });
  try {
    const id = await service.importFeishuTask('p1', f.input, {
      recordId: 'rec-auth', fingerprint: 'b'.repeat(64), bindingId: f.bindingId, expected: 'c'.repeat(64),
    });
    await writeFile(authFile, JSON.stringify({ xiaohongshu: ['其他账号'], douyin: [] }), 'utf8');
    await service.start('p1', true);
    await service.tick('p1');
    const blocked = (await service.view('p1')).tasks.find(task => task.id === id)!;
    assert.equal(blocked.status, 'draft');
    assert.match(blocked.message || '', /账号白名单拒绝/);
    assert.equal(f.submits(), 0);

    await writeFile(authFile, JSON.stringify({ xiaohongshu: ['账号A'], douyin: [] }), 'utf8');
    await service.tick('p1');
    const allowed = (await service.view('p1')).tasks.find(task => task.id === id)!;
    assert.notEqual(allowed.status, 'draft');
    assert.doesNotMatch(allowed.message || '', /账号白名单拒绝/);
    assert.ok(['queued', 'preparing', 'prepared', 'submitting', 'unknown', 'published'].includes(allowed.status));
  } finally { await service.dispose(); await f.service.dispose(); }
});
