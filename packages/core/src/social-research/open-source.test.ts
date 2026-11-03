import test from 'node:test';
import assert from 'node:assert/strict';
import { collectorTarget, validateCollectorRecord, withoutMediaAddresses, OpenSourceResearchCollector } from './open-source.js';
import {mkdtemp,writeFile,access} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import type { Observation } from './research.js';
const id = 'a'.repeat(24);
function record(): Observation {
  return { version: 1, runId: 'synthetic', observedAt: '2026-11-03T00:00:00Z', status: 'partial', kind: 'note', source: 'xhs-original-share', target: 'https://www.xiaohongshu.com/explore/' + id,
    data: { id, title: '合成作品', images: ['https://sns-img-qc.xhscdn.com/image?temporary=public-fixture'], video: { streams: [{ url: 'https://sns-video-qc.xhscdn.com/video?temporary=public-fixture' }] } }, warnings: [], evidence: [] };
}
test('小红书主页进入子进程合同，保留页面编号与缺编号受限状态',async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'research-xhs-profile-')),entry=path.join(root,'worker.mjs');
  const contract=pathToFileURL(path.resolve('tools/social-research-browser/request-contract.mjs')).href;
  await writeFile(entry,`import {collectXhsProfile} from ${JSON.stringify(contract)};
let text='';for await(const chunk of process.stdin)text+=chunk;const {request}=JSON.parse(text);
const page={context:()=>({cookies:async()=>[{name:'web_session',domain:'.xiaohongshu.com',value:'synthetic-only'}]}),url:()=>request.url,evaluate:async fn=>fn.name==='xhsVisitorState'?{available:true,guest:true}:{available:true,cards:[{id:request.maxPages===1?'':'b'.repeat(24),title:'合成主页作品'}]},viewportSize:()=>({height:800}),mouse:{wheel:async()=>{}},waitForTimeout:async()=>{}};
const value=await collectXhsProfile(page,request,{visitorEvidence:{freshContextInitiallyEmpty:true,networkVerified:true}});console.log(JSON.stringify({version:1,status:value.status,record:{version:1,runId:'synthetic-profile',observedAt:new Date().toISOString(),status:value.status,source:'opensource-xhs',kind:'profile',target:request.url,data:value.data,warnings:value.warnings,evidence:[]}}));process.exitCode=value.status==='blocked'?3:0;`);
  const collector=new OpenSourceResearchCollector({entry,upstreamRoot:root,moduleRoot:root});
  collector.environment=async platform=>({available:true,platform,state:'ready',busy:false});
  const value=await collector.collect('xhs','profile','https://www.xiaohongshu.com/user/profile/'+id,2);
  assert.equal(value.status,'partial');assert.equal(value.data.items[0].id,'b'.repeat(24));assert.equal(value.data.pagination.stopReason,'no_new_items');
  const blocked=await collector.collect('xhs','profile','https://www.xiaohongshu.com/user/profile/'+id,1);
  assert.equal(blocked.status,'blocked');assert.deepEqual(blocked.data.items,[]);assert.equal(blocked.data.pagination.stopReason,'missing_identity');
});
test('采集目标拒绝跨平台、认证网址、额外端口与主页混入详情', () => {
  assert.throws(() => collectorTarget('xhs', 'detail', 'https://www.douyin.com/video/7692693299932548371'));
  assert.throws(() => collectorTarget('xhs', 'detail', 'https://synthetic' + '@' + 'www.xiaohongshu.com/explore/' + id));
  assert.throws(() => collectorTarget('xhs', 'detail', 'https://www.xiaohongshu.com:9443/explore/' + id));
  assert.throws(() => collectorTarget('xhs', 'detail', 'https://www.xiaohongshu.com/user/profile/' + id));
  assert.equal(collectorTarget('xhs', 'detail', '分享 http://xhslink.cn/o/public。'), 'https://xhslink.cn/o/public');
});
test('运行结果的来源、作品编号和目标需一致，临时媒体地址不进入保存副本', () => {
  const value = record(); assert.equal(validateCollectorRecord('xhs', 'detail', value), value);
  assert.throws(() => validateCollectorRecord('douyin', 'detail', value));
  assert.throws(() => validateCollectorRecord('xhs', 'detail', { ...value, data: { ...value.data, id: 'b'.repeat(24) } }));
  const persisted = withoutMediaAddresses(value);
  assert.equal(persisted.data.imageCount, 1); assert.deepEqual(persisted.data.images, []);
  assert.deepEqual(persisted.data.video, { available: true });
  assert.equal(JSON.stringify(persisted).includes('temporary='), false);
  assert.equal(value.data.images.length, 1);
});

test('启动阶段收到停止时等待进程接好停止处理，再取得完整退出回执', {timeout:5000,skip:process.platform==='win32'},async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'research-startup-stop-'));
  const entry=path.join(root,'worker.mjs'),started=path.join(root,'started');
  await writeFile(entry,`import {writeFileSync} from 'node:fs';
writeFileSync(${JSON.stringify(started)},'started');
setTimeout(()=>{
 process.once('SIGTERM',()=>{process.stdout.write(JSON.stringify({version:1,status:'cancelled',artifactAudit:{matchedPaths:[]}}),()=>process.exit(124));});
 process.stderr.write('collector-runtime-ready\\n'+'x'.repeat(400));
},500);
setTimeout(()=>process.exit(2),4000);`);
  const collector=new OpenSourceResearchCollector({entry,upstreamRoot:root,moduleRoot:root});
  collector.environment=async platform=>({available:true,platform,state:'ready',busy:false});
  const controller=new AbortController();
  const result=collector.collect('xhs','detail','https://www.xiaohongshu.com/explore/'+id,1,controller.signal);
  const rejection=assert.rejects(result,(error:any)=>error.code==='aborted');
  let observed=false;
  for(let n=0;n<100;n++){try{await access(started);observed=true;break}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;await delay(10)}}
  assert.equal(observed,true);controller.abort();await rejection;
});

test('就绪进程忽略停止信号时仍会退出，缺少完整回执保持停止待确认', {timeout:12000,skip:process.platform==='win32'},async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'research-unresponsive-stop-'));
  const entry=path.join(root,'worker.mjs'),started=path.join(root,'started');
  await writeFile(entry,`import {writeFileSync} from 'node:fs';
process.on('SIGTERM',()=>{});
process.stderr.write('collector-runtime-ready\\n');
writeFileSync(${JSON.stringify(started)},String(process.pid));
setInterval(()=>{},1000);`);
  const collector=new OpenSourceResearchCollector({entry,upstreamRoot:root,moduleRoot:root});
  collector.environment=async platform=>({available:true,platform,state:'ready',busy:false});
  const controller=new AbortController();
  const result=collector.collect('xhs','detail','https://www.xiaohongshu.com/explore/'+id,1,controller.signal);
  const rejection=assert.rejects(result,(error:any)=>error.code==='stop_unverified');
  const {readFile}=await import('node:fs/promises');
  let pid:number|undefined;
  try{
    for(let n=0;n<100;n++){try{pid=Number(await readFile(started,'utf8'));break}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;await delay(10)}}
    assert.ok(pid);controller.abort();
    await Promise.race([rejection,delay(10000).then(()=>{throw Error('stop_did_not_finish')})]);
    assert.throws(()=>process.kill(pid!,0),(error:any)=>error.code==='ESRCH');
  }finally{
    if(pid)try{process.kill(pid,'SIGKILL')}catch(error){if((error as NodeJS.ErrnoException).code!=='ESRCH')throw error}
  }
});
