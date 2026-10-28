import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { PublishingWorkspaceService } from './publishing-workspace.js';
import { PublishingLedger } from './publishing-ledger.js';
import type { PublishingTask, PublishingPreview } from './browser-publishing.js';
import {PublishingBeforeClickError} from './publishing-submission.js';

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
test('账号核对与排期授权分离，重开不会自动执行，未知任务不能再次运行', async () => {
  const f = await fixture();
  let view = await f.service.createTask('p1', 1, f.input), task = view.tasks[0]!;
  assert.equal(f.prepares(), 0);
  await assert.rejects(f.service.prepare('p1', view.revision, task.id), /先核对/);
  view = await f.service.verifyBinding('p1', view.revision, f.bindingId);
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
