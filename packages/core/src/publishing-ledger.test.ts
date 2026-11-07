import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PublishingLedger, publicationContentKey, defaultPublishingLedgerDir } from './publishing-ledger.js';

const platform = 'xiaohongshu' as const, accountId = 'author-test';
test('账本位置由用户归属决定，与源码副本和工作目录无关', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'ledger-source-copy-'));
  const copy = path.join(root, 'independent-copy.ts');
  await writeFile(copy, await readFile(fileURLToPath(new URL('./publishing-ledger.ts', import.meta.url))));
  await writeFile(path.join(root, 'publishing-attempt-policy.ts'), await readFile(new URL('./publishing-attempt-policy.ts', import.meta.url)));
  const module = await import(copy);
  assert.equal(module.defaultPublishingLedgerDir, defaultPublishingLedgerDir);
  assert.equal(new module.PublishingLedger().root, defaultPublishingLedgerDir);
});
const key = (content = '正文', images = ['a'.repeat(64)]) => publicationContentKey({ platform, accountId, title: '标题', content, imageHashes: images });
async function setup() {
  const root = await mkdtemp(path.join(tmpdir(), 'publishing-ledger-'));
  const ledger = new PublishingLedger(path.join(root, 'ledger'));
  const input = { platform, accountId, contentKey: key(), taskId: 'task-1', stateFile: path.join(root, 'state', 'task-1.json'), digest: 'd'.repeat(64), channel: 'bitbrowser' as const, profileId: 'profile-1' };
  return { root, ledger, input };
}
test('内容指纹忽略图片路径、任务编号、环境、渠道和空白差异，图片调序仍重复', () => {
  assert.equal(key('正文\n  第二段', ['b', 'a']), key('正文 第二段', ['a', 'b']));
  assert.notEqual(key('不同正文'), key());
});
test('同账号换编号、目录、环境或渠道不能再次登记相同内容', async () => {
  const f = await setup();
  await f.ledger.withAccount(platform, accountId, async () => {
    const original = await f.ledger.reserve(f.input);
    await f.ledger.update(platform, accountId, original.id, 'prepared');
  });
  for (const channel of ['bitbrowser', 'yixiaoer'] as const) {
    await assert.rejects(f.ledger.withAccount(platform, accountId, () => f.ledger.reserve({ ...f.input, taskId: 'other', stateFile: path.join(f.root, 'other', 'different.json'), profileId: 'different', channel })), /相同内容/);
  }
  assert.equal((await new PublishingLedger(f.ledger.root).read(platform, accountId)).attempts.length, 1);
});
test('原篇未知只冻结原篇与相同内容，其他篇可继续，人工确认不伪造结果', async () => {
  const f = await setup();
  const first = await f.ledger.withAccount(platform, accountId, () => f.ledger.reserve(f.input));
  await f.ledger.withAccount(platform, accountId, () => f.ledger.update(platform, accountId, first.id, 'unknown', '提交断线'));
  await f.ledger.withAccount(platform, accountId, async () => {
    const next = await f.ledger.reserve({ ...f.input, contentKey: key('新正文'), taskId: 'task-2', stateFile: path.join(f.root, 'task-2.json') });
    await f.ledger.update(platform, accountId, next.id, 'prepared');
  });
  const state = await f.ledger.status(platform, accountId);
  await f.ledger.acknowledge(platform, accountId, state.digest, '已人工核对账号与原任务');
  assert.equal((await f.ledger.read(platform, accountId)).attempts[0]!.stage, 'unknown');
  await assert.rejects(f.ledger.withAccount(platform, accountId, () => f.ledger.reserve({ ...f.input, channel: 'yixiaoer', taskId: 'copy', stateFile: path.join(f.root, 'copy.json') })), /相同内容/);
  await assert.rejects(f.ledger.withAccount(platform, accountId, () => f.ledger.reserve(f.input)), /原任务结果/);
});
test('损坏账本不会当成空历史，发布成功事实不能被覆盖', async () => {
  const f = await setup();
  const first = await f.ledger.withAccount(platform, accountId, () => f.ledger.reserve(f.input));
  await f.ledger.withAccount(platform, accountId, () => f.ledger.update(platform, accountId, first.id, 'published'));
  await assert.rejects(f.ledger.update(platform, accountId, first.id, 'unknown'), /不能覆盖/);
  const file = (await readdir(f.ledger.root)).find(name => name.endsWith('.json'))!;
  await writeFile(path.join(f.ledger.root, file), '{broken');
  await assert.rejects(f.ledger.read(platform, accountId), /账本损坏/);
});
test('进程仍存活时不能回收占用，确认摘要变化时不能恢复账号', async () => {
  const f = await setup();
  await f.ledger.withAccount(platform, accountId, async () => {
    await assert.rejects(f.ledger.recover(platform, accountId), /仍存在/);
    const current = await f.ledger.status(platform, accountId);
    assert.equal(current.locked, true);
  });
  await assert.rejects(f.ledger.acknowledge(platform, accountId, 'old', '测试核对'), /状态已变化/);
});
test('不同账号拥有独立历史，不将账号A的记录误当账号B', async () => {
  const f = await setup();
  await f.ledger.withAccount(platform, accountId, () => f.ledger.reserve(f.input));
  await f.ledger.withAccount(platform, 'other-author', () => f.ledger.reserve({ ...f.input, accountId: 'other-author' }));
  assert.equal((await f.ledger.read(platform, accountId)).attempts.length, 1);
  assert.equal((await f.ledger.read(platform, 'other-author')).attempts.length, 1);
});
test('本地准备失败仍占用相同内容，已发布原编号也不能重新登记',async()=>{
 for(const stage of ['failed','published'] as const){
  const f=await setup(),first=await f.ledger.withAccount(platform,accountId,()=>f.ledger.reserve(f.input));
  await f.ledger.update(platform,accountId,first.id,stage);
  await assert.rejects(f.ledger.withAccount(platform,accountId,()=>f.ledger.reserve({...f.input,taskId:'copy',stateFile:path.join(f.root,'copy.json')})),/相同内容/);
  await assert.rejects(f.ledger.withAccount(platform,accountId,()=>f.ledger.reserve(f.input)),/原任务/);
 }
});

const modulePath = fileURLToPath(new URL('./publishing-ledger.ts', import.meta.url));
const processProgram = `import {PublishingLedger} from ${JSON.stringify(modulePath)};
const input=JSON.parse(process.argv[1]); const ledger=new PublishingLedger(process.argv[2]);
try { await ledger.withAccount(input.platform,input.accountId,async()=>{
 const attempt=await ledger.reserve(input);
 if(process.argv[3]==='crash'){await ledger.update(input.platform,input.accountId,attempt.id,'submitting');process.exit(0);}
 await new Promise(r=>setTimeout(r,100)); await ledger.update(input.platform,input.accountId,attempt.id,'prepared');
}); console.log('accepted'); } catch { console.log('blocked'); }`;
test('两个真实本地进程竞争同账号，只登记一份；不连接任何浏览器', async () => {
  const f = await setup();
  const run = (suffix: string) => new Promise<string>((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', processProgram, JSON.stringify({ ...f.input, taskId: suffix }), f.ledger.root], { stdio: ['ignore','pipe','pipe'] });
    let text = '', error = '';
    child.stdout.on('data', data => { text += data; }); child.stderr.on('data', data => { error += data; });
    child.on('error', reject); child.on('close', code => code === 0 ? resolve(text.trim()) : reject(new Error(error)));
  });
  const results = await Promise.all([run('one'), run('two')]);
  assert.deepEqual(results.sort(), ['accepted', 'blocked']);
  assert.equal((await f.ledger.read(platform, accountId)).attempts.length, 1);
});
test('实际子进程在提交登记后退出，恢复只标未知，不重新提交', async () => {
  const f = await setup();
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', processProgram, JSON.stringify(f.input), f.ledger.root, 'crash'], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(child.status, 0, child.stderr);
  assert.equal((await f.ledger.status(platform, accountId)).locked, true);
  const recovered = await f.ledger.recover(platform, accountId);
  assert.equal(recovered.locked, false);
  assert.equal(recovered.attempts[0]!.stage, 'unknown');
  assert.ok(recovered.stop);
  await assert.rejects(f.ledger.withAccount(platform, accountId, () => f.ledger.reserve(f.input)), /原任务结果/);
});

test('活跃准备与提交保持串行，单篇未知不阻断，明确账号安全停止仍全渠道生效', async () => {
 const f=await setup(),first=await f.ledger.withAccount(platform,accountId,()=>f.ledger.reserve(f.input));
 const next={...f.input,taskId:'next',stateFile:path.join(f.root,'next.json'),contentKey:key('另一篇')};
 for(const stage of ['preparing','submitting'] as const){
  await f.ledger.update(platform,accountId,first.id,stage);
  await assert.rejects(f.ledger.withAccount(platform,accountId,()=>f.ledger.reserve(next)),/准备中或提交中/);
 }
 await f.ledger.update(platform,accountId,first.id,'unknown','结果未知');
 await f.ledger.assertAvailable(platform,accountId);
 await f.ledger.pause(platform,accountId,'真实账号身份不符');
 await f.ledger.update(platform,accountId,first.id,'unknown','结果仍未知');
 await assert.rejects(f.ledger.withAccount(platform,accountId,()=>f.ledger.reserve(next)),/身份不符/);
});

test('旧版缺回执停止只归属原篇，未知来源的旧账号停止仍保守拦截',async()=>{
 const f=await setup(),first=await f.ledger.withAccount(platform,accountId,()=>f.ledger.reserve(f.input));
 await f.ledger.update(platform,accountId,first.id,'unknown');
 const data=await f.ledger.read(platform,accountId),file=path.join(f.ledger.root,(await readdir(f.ledger.root)).find(n=>n.endsWith('.json'))!);
 data.stop={reason:'未持久保存本次创建响应的作品编号，保留未知结果，请人工核验，勿重复发布',at:data.attempts[0]!.updatedAt};
 await writeFile(file,JSON.stringify(data));await f.ledger.assertAvailable(platform,accountId);
 await assert.rejects(f.ledger.withAccount(platform,accountId,()=>f.ledger.reserve({...f.input,taskId:'copy',stateFile:path.join(f.root,'copy.json')})),/相同内容/);
 data.stop.reason='来源未明的历史安全停止';await writeFile(file,JSON.stringify(data));
 await assert.rejects(f.ledger.assertAvailable(platform,accountId),/历史安全停止/);
});
