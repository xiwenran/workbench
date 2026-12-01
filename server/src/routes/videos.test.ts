import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {createCanvas} from '@napi-rs/canvas';
import { Hono } from 'hono';
import { withLocalHttp } from '../test-http.js';
import { createVideosRouter } from './videos.js';
import { VideoWorkspaceError, VideoWorkspaceService } from '../../../packages/core/src/video-workspace.js';
import type { VideoDocument } from '../../../packages/core/src/video-types.js';
import {VideoModelResultError} from '../../../packages/core/src/video-model-sessions.js';

const origin = 'http://127.0.0.1:3722';
const auth = { 'x-tuyan-session': 'synthetic-session' };
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aH1cAAAAASUVORK5CYII=', 'base64');
function wav() {
  const bytes = Buffer.alloc(44 + 16000);
  bytes.write('RIFF'); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22); bytes.writeUInt32LE(8000, 24); bytes.writeUInt32LE(16000, 28); bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34); bytes.write('data', 36); bytes.writeUInt32LE(16000, 40);
  return bytes;
}
async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'video-routes-'));
  const p = path.join(root, '项目甲'), q = path.join(root, '项目乙');
  await fs.mkdir(p); await fs.mkdir(q);
  const font = path.join(root, 'fixture.ttf'); await fs.writeFile(font, 'synthetic-font-for-render-stub');
  let modelCalls = 0, renders = 0;const manifests:Array<{renderer?:string;data:any}>=[];
  const service = new VideoWorkspaceService({
    getProject: async id => { if (id !== 'p' && id !== 'q') throw new VideoWorkspaceError('项目不存在。', 404); return { path: id === 'p' ? p : q }; },
    sessions: {
      hasActiveWork: () => false,
      text: async input => { ++modelCalls; return { threadId: 'synthetic-thread', turnId: 'synthetic-turn', requestId: input.requestId, value: JSON.stringify(input.requestId.includes(':parts:') ? {characterLayers:[{type:'image',assetId:'shot',x:0,y:0,w:200,crop:{x:0,y:0,w:1,h:1}}],drawingParts:[{id:'完整物体',polygon:[[0,0],[1,0],[1,1],[0,1]]}]} : { shots: [{ narration: '测试旁白', imagePrompt: '角色讲解' }] }) }; },
      image: async input => { ++modelCalls; return { threadId: 'synthetic-image-thread', turnId: 'synthetic-image-turn', requestId: input.requestId, value: { binary: png, mimeType: 'image/png', extension: 'png' } }; }
    },
    fonts: { hand: font, caption: font },
    render: async input => {
      ++renders;
      manifests.push({renderer:input.renderer,data:JSON.parse(await fs.readFile(input.manifestPath,'utf8'))});
      const directory = path.join(input.projectRoot, 'renders', input.runId!); await fs.mkdir(directory, { recursive: true });
      const files = { videoPath: path.join(directory, 'video.mp4'), coverPath: path.join(directory, 'cover.png'), subtitlePath: path.join(directory, 'captions.srt'), reportPath: path.join(directory, 'report.json') };
      await Promise.all(Object.entries(files).map(([key, file]) => fs.writeFile(file, key === 'coverPath' ? png : key === 'videoPath' ? '0123456789' : key === 'reportPath' ? '{"validated":true}' : '1\n00:00:00,000 --> 00:00:00,800\n测试')));
      return { ...files, cacheHit: false, duration: 1 };
    }
  });
  const app = withLocalHttp(new Hono(), 3722);
  app.route('/api', createVideosRouter(service, { port: 3722, sessionToken: 'synthetic-session' }));
  const json = (method: string, suffix: string, value?: unknown, headers: Record<string, string> = auth) => app.request(`${origin}/api/videos${suffix}`, { method, headers: { ...headers, 'Content-Type': 'application/json' }, ...(value === undefined || method === 'GET' || method === 'HEAD' ? {} : { body: JSON.stringify(value) }) });
  const create = async () => { const response = await json('POST', '', { projectId: 'p', title: '测试视频' }); assert.equal(response.status, 201); return response.json() as Promise<VideoDocument>; };
  const upload = (d: VideoDocument, kind: string, bytes: Buffer, filename: string, extra?: [string, string]) => {
    const data = new FormData();
    data.set('projectId', 'p'); data.set('revision', String(d.revision)); data.set('kind', kind); data.set('reference', 'false'); data.set('file', new File([new Uint8Array(bytes)], filename));
    if (extra) data.set(...extra);
    return app.request(`${origin}/api/videos/${d.id}/assets`, { method: 'POST', headers: auth, body: data });
  };
  return { app, json, create, upload, service, root, p, q,manifests, modelCalls: () => modelCalls, renders: () => renders };
}

async function prepared(f:Awaited<ReturnType<typeof fixture>>,template:'characters'|'handdraw'='characters'){
  let d=await f.service.create('p',{title:'模板验证',template});
  d=await f.service.addAsset('p',d.id,{revision:d.revision,kind:'image',filename:'image.png',bytes:png,reference:true});
  d=await f.service.addAsset('p',d.id,{revision:d.revision,kind:'audio',filename:'voice.wav',bytes:wav()});
  return f.service.update('p',d.id,{revision:d.revision,captions:[{start:0,end:.8,text:'测试'}],shots:[{id:randomUUID(),narration:'测试',imagePrompt:'简明示意',seconds:1,imageAssetId:d.assets.find(a=>a.kind==='image')!.id,drawingParts:[{id:'object',polygon:[[0,0],[1,0],[1,1],[0,1]]}]}]});
}

test('视频编辑入口可保存并回读超过旧 4 MiB 上限的分镜', async () => {
  const f = await fixture(), video = await f.create();
  const shots = Array.from({length:144}, () => ({
    id:randomUUID(), narration:'旁'.repeat(5000), imagePrompt:'画'.repeat(5000), seconds:5
  }));
  const saved = await f.json('PATCH', `/${video.id}`, {projectId:'p', revision:video.revision, shots});
  assert.equal(saved.status, 200);
  const read = await f.json('GET', `/${video.id}?projectId=p`);
  assert.equal(read.status, 200);
  assert.deepEqual((await read.json() as VideoDocument).shots, shots);
});

test('手绘配乐上传独立登记，原旁白和字幕时间保持',async()=>{
 const f=await fixture();let d=await prepared(f,'handdraw');
 const voice=d.audioAssetId, captions=d.captions;
 const response=await f.upload(d,'audio',wav(),'music.wav',['music','true']);
 assert.equal(response.status,201);
 d=await response.json() as VideoDocument;
 assert.equal(d.audioAssetId,voice);assert.deepEqual(d.captions,captions);
 assert.deepEqual(d.music,{assetId:d.assets.at(-1)!.id,gain:.16});
 const cleared=await f.json('PATCH',`/${d.id}`,{projectId:'p',revision:d.revision,music:null});
 assert.equal(cleared.status,200);
 assert.equal((await cleared.json() as VideoDocument).music,undefined);
});

test('短样保持完整镜头：超长首镜头保留，其他镜头维持六十秒目标',async()=>{
  const f=await fixture(),previews:Array<number|undefined>=[],render=f.service.options.render!;
  f.service.options.render=async input=>{previews.push(input.previewSeconds);return render(input);};
  for(const seconds of [[90,10],[10,65,25],[12,12,76]]){
    let d=await prepared(f,'characters');
    const voice=Buffer.alloc(44+16000*100);wav().copy(voice,0,0,44);voice.writeUInt32LE(voice.length-8,4);voice.writeUInt32LE(voice.length-44,40);
    d=await f.service.addAsset('p',d.id,{revision:d.revision,kind:'audio',filename:'long.wav',bytes:voice});
    const shot=d.shots[0]!;
    d=await f.service.update('p',d.id,{revision:d.revision,captions:[{start:0,end:100,text:'测试'}],shots:seconds.map(value=>({...shot,id:randomUUID(),seconds:value}))});
    await f.service.preview('p',d.id,d.revision);await f.service.idle();
    assert.equal((await f.service.get('p',d.id)).status,'preview_ready');
  }
  assert.deepEqual(previews,[90,10,24]);await f.service.dispose();
});

test('两模板从同一业务服务生成各自原生清单，手绘保留持笔手与停留段',async()=>{
  const f=await fixture();
  for(const template of ['characters','handdraw'] as const){const d=await prepared(f,template);await f.service.preview('p',d.id,d.revision);await f.service.idle();assert.equal((await f.service.get('p',d.id)).status,'preview_ready');}
  assert.deepEqual(f.manifests.map(m=>m.renderer),['autopilot','handdraw']);
  assert.deepEqual(f.manifests.map(m=>m.data.style),['B1','HANDDRAW']);
  assert.ok(f.manifests[1]!.data.hand.path);assert.equal(f.manifests[1]!.data.actions[0].sceneEnd,1);assert.equal(f.manifests[1]!.data.actions[0].end,.7);
});

test('手绘按实际成图校准分区，未知校准只恢复原文本回合且不重复生图',async()=>{
  const f=await fixture();let d=await prepared(f,'handdraw'),calls=0;
  const assets=d.assets.map(a=>a.sha256),parts=[{id:'actual_object',polygon:[[0,0],[1,0],[1,1],[0,1]]}];
  f.service.options.sessions!.image=async()=>{throw new Error('已有画面不应再次生图');};
  f.service.options.sessions!.text=async input=>{++calls;assert.equal(input.purpose,'creation');assert.equal(input.referenceImagePaths?.length,1);assert.deepEqual(await fs.readFile(input.referenceImagePaths![0]!),png);throw new Error('校准响应丢失');};
  await f.service.images('p',d.id,d.revision);await f.service.idle();d=await f.service.get('p',d.id);
  assert.equal(d.jobs.at(-1)!.state,'unknown');assert.equal(d.jobs.at(-1)!.stage,'drawing-parts');
  f.service.options.recoverModel=async input=>{assert.equal(input.kind,'text');assert.equal(input.purpose,'creation');assert.match(input.requestId,/:parts:/);return {state:'completed',result:{threadId:'creation',turnId:'parts-turn',requestId:input.requestId,value:JSON.stringify({drawingParts:parts})}};};
  d=await f.service.recover('p',d.id,d.revision);assert.equal(d.jobs.at(-1)!.state,'complete');assert.deepEqual(d.shots[0]!.drawingParts,parts);assert.equal(d.shots[0]!.drawingImageSha256,d.assets.find(a=>a.id===d.shots[0]!.imageAssetId)!.sha256);assert.deepEqual(d.assets.map(a=>a.sha256),assets);
  await f.service.images('p',d.id,d.revision);await f.service.idle();assert.equal(calls,1);
  await f.service.dispose();
});

test('同路径图片字节或源字体变化使短样确认失效，正式渲染不会开始',async()=>{
  for(const kind of ['image','font']){
    const f=await fixture();let d=await prepared(f);
    await f.service.preview('p',d.id,d.revision);await f.service.idle();d=await f.service.get('p',d.id);await f.service.approve('p',d.id,d.revision);
    const file=kind==='image'?path.join(f.p,'video',d.id,d.assets.find(a=>a.kind==='image')!.path):f.service.options.fonts!.hand;
    if(kind==='image')await fs.writeFile(file,createCanvas(2,2).toBuffer('image/png'));else await fs.appendFile(file,'changed');
    await f.service.preview('p',d.id,d.revision,true);await f.service.idle();d=await f.service.get('p',d.id);
    assert.equal(f.renders(),1);assert.equal(d.status,'failed');assert.equal(d.approval,undefined);assert.match(d.error!,/素材或渲染资源已变化/);
  }
});

test('视频主创会话由所属业务持锁发送，返回真实回合后继续流式处理',async()=>{
  const f=await fixture();let d=await f.create();await f.service.plan('p',d.id,d.revision);await f.service.idle();d=await f.service.get('p',d.id);
  f.service.options.inspectModels=async()=>[{threadId:'synthetic-thread',purpose:'creation',model:'confirmed',effort:'medium',requests:1}];
  let finish!:()=>void;const wait=new Promise<void>(resolve=>{finish=resolve;});
  f.service.options.sessions!.text=async input=>{await input.onStarted?.({threadId:'synthetic-thread',turnId:'chat-turn'});await wait;return {requestId:input.requestId,threadId:'synthetic-thread',turnId:'chat-turn',value:'建议把第一句缩短。'};};
  await assert.rejects(f.service.chat('p',d.id,d.revision,{threadId:'foreign',text:'修改'}),/不匹配/);
  const started=await f.service.chat('p',d.id,d.revision,{threadId:'synthetic-thread',text:'第一句简短一些'});assert.equal(started.turnId,'chat-turn');
  const other=new VideoWorkspaceService(f.service.options);await assert.rejects(other.plan('p',d.id,d.revision),/另一执行端/);
  assert.equal((await f.service.get('p',d.id)).jobs.at(-1)!.state,'running');
  finish();await f.service.idle();const done=await f.service.get('p',d.id);assert.equal(done.revision,d.revision);assert.equal(done.jobs.at(-1)!.state,'complete');assert.equal(done.status,'planned');
});

test('视频读写、上传和媒体统一检查本机会话与来源', async () => {
  const { json } = await fixture();
  const id = randomUUID();
  for (const [method, suffix] of [['GET', '/workspace?projectId=p'], ['POST', ''], ['PATCH', `/${id}`], ['POST', `/${id}/assets`], ['GET', `/${id}/media/${randomUUID()}?projectId=p`], ['GET', `/${id}/output/0/video?projectId=p`]]) {
    assert.equal((await json(method!, suffix!, {}, {})).status, 401);
    assert.equal((await json(method!, suffix!, {}, { ...auth, Origin: 'https://outside.example' })).status, 403);
  }
});

test('真实service创建、来源和版本冲突，错误不泄露磁盘信息', async () => {
  const { json, create, modelCalls } = await fixture();
  const d = await create();
  const workspace = await json('GET', '/workspace?projectId=p');
  assert.equal(workspace.status, 200); assert.equal((await workspace.json()).videos.length, 1);
  const updated = await json('PATCH', `/${d.id}`, { projectId: 'p', revision: d.revision, title: '修改标题' });
  assert.equal(updated.status, 200); assert.equal((await updated.json()).revision, 2);
  const conflict = await json('PATCH', `/${d.id}`, { projectId: 'p', revision: d.revision, title: '旧版本' });
  assert.equal(conflict.status, 409); assert.match(await conflict.text(), /内容已更新/);
  const source = await json('POST', `/${d.id}/source`, { projectId: 'p', revision: 2, title: '本人记录', text: '已确认事实' });
  assert.equal(source.status, 200); assert.equal((await source.json()).sources.length, 1);
  assert.equal((await json('GET', `/${d.id}`)).status, 400);
  const missing = await json('GET', `/${randomUUID()}?projectId=p`);
  assert.equal(missing.status, 404); assert.doesNotMatch(await missing.text(), /ENOENT|\/var\/|stack/);
  assert.equal(modelCalls(), 0);
});

test('跨项目视频和素材不可读取，非法index和kind不作数值容错', async () => {
  const { json, create, upload } = await fixture();
  const d = await create();
  await json('GET', '/workspace?projectId=q');
  const uploaded = await upload(d, 'image', png, 'image.png'); assert.equal(uploaded.status, 201);
  const asset = (await uploaded.json()).assets[0];
  for (const suffix of [`/${d.id}?projectId=q`, `/${d.id}/media/${asset.id}?projectId=q`]) assert.equal((await json('GET', suffix)).status, 404);
  for (const suffix of [`/${d.id}/output/0/nope?projectId=p`, `/${d.id}/output/0x0/video?projectId=p`, `/${d.id}/output/-1/video?projectId=p`, `/${d.id}/output/1.1/video?projectId=p`, `/${d.id}/output/01/video?projectId=p`, `/${d.id}/output/999999999999999999999/video?projectId=p`]) assert.equal((await json('GET', suffix)).status, 400);
  assert.equal((await json('GET', `/${d.id}/output/0/video?projectId=p`)).status, 404);
});

test('上传只接受用户选择bytes，拒绝假图片、路径输入和未知kind', async () => {
  const { json, create, upload, app } = await fixture();
  const d = await create();
  for (const [kind, bytes, name] of [['image', Buffer.from('not image'), 'fake.png'], ['text', png, 'image.png'], ['image', png, 'image.svg']] as const) assert.equal((await upload(d, kind, bytes, name)).status, 400);
  assert.equal((await upload(d, 'image', png, 'image.png', ['path', '/private/not-allowed.png'])).status, 400);
  const localPath = await json('POST', `/${d.id}/assets`, { projectId: 'p', revision: 1, kind: 'image', path: '/private/not-allowed.png' });
  assert.equal(localPath.status, 415);
  const large = await app.request(`${origin}/api/videos`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ projectId: 'p', title: 'x'.repeat(1024 * 1024) }) });
  assert.equal(large.status, 413);
  const valid = await upload(d, 'image', png, '角色.png'); assert.equal(valid.status, 201);
  const after = await valid.json(); assert.equal(after.assets.length, 1);
});

test('上传阶段拒绝伪音频和不可解码图片，不登记损坏素材', async () => {
  const { create, upload, service, p } = await fixture(); const d = await create();
  for (const [kind, bytes, filename] of [['audio', Buffer.from('not audio'), 'fake.wav'], ['image', png.subarray(0, 24), 'truncated.png']] as const) {
    assert.equal((await upload(d, kind, bytes, filename)).status, 400);
  }
  assert.equal((await service.get('p', d.id)).assets.length, 0);
  assert.deepEqual(await fs.readdir(path.join(p, 'video', d.id, 'assets')), []);
});

test('重开恢复只查原请求，未知结果不重新生成，完成结果可取回', async () => {
  const { create, service, p, json, modelCalls } = await fixture(); const d = await create();
  const job = { id: randomUUID(), kind: 'plan' as const, state: 'unknown' as const, revision: d.revision, startedAt: new Date().toISOString() };
  d.jobs.push(job); d.status = 'unknown';
  await fs.writeFile(path.join(p, 'video', d.id, 'project.json'), JSON.stringify(d));
  service.options.recoverModel = async () => ({ state: 'unknown' });
  assert.equal((await json('POST', `/${d.id}/recover`, { projectId: 'p', revision: d.revision })).status, 409);
  service.options.recoverModel = async input => { assert.equal(input.requestId, job.id); return { state: 'completed', result: { threadId: 'original', turnId: 'original-turn', requestId: job.id, value: '{"shots":[{"narration":"取回原文","imagePrompt":"原分镜"}]}' } }; };
  const response = await json('POST', `/${d.id}/recover`, { projectId: 'p', revision: d.revision });
  assert.equal(response.status, 200); const recovered = await response.json();
  assert.equal(recovered.shots[0].narration, '取回原文'); assert.equal(recovered.jobs[0].state, 'complete');
  assert.equal(modelCalls(), 0);
});

test('批量生图中断保留已完成镜头，恢复当前请求后无需重做前图', async () => {
  const { create, service } = await fixture(); let d = await create(); let calls = 0;
  d=await service.addAsset('p',d.id,{revision:d.revision,kind:'image',filename:'reference.png',bytes:png,reference:true});
  d = await service.update('p', d.id, { revision: d.revision, shots: [1, 2].map(n => ({ id: randomUUID(), narration: `旁白${n}`, imagePrompt: `画面${n}` })) });
  service.options.sessions!.image = async input => { if (++calls === 2) throw new Error('连接中断'); return { threadId: 'images', turnId: 'turn-1', requestId: input.requestId, value: { binary: png, extension: 'png', mimeType: 'image/png' } }; };
  await service.images('p', d.id, d.revision); await service.idle(); d = await service.get('p', d.id);
  assert.equal(d.assets.length, 2); assert.ok(d.shots[0]!.imageAssetId); assert.equal(d.jobs[0]!.state, 'unknown');
  service.options.recoverModel = async input => ({ state: 'completed', result: { threadId: 'images', turnId: 'turn-2', requestId: input.requestId, value: { binary: png, extension: 'png', mimeType: 'image/png' } } });
  d = await service.recover('p', d.id, d.revision);
  assert.equal(d.assets.length, 3); assert.ok(d.shots[1]!.imageAssetId); assert.equal(d.jobs[0]!.state, 'failed');
  await service.images('p',d.id,d.revision);await service.idle();d=await service.get('p',d.id);
  assert.equal(d.jobs.at(-1)!.state,'complete');assert.ok(d.shots[1]!.characterImageSha256);assert.equal(calls,2);
});

test('模型已完成但图片不可用时可明确失败，允许修改；不误留为结果未知',async()=>{
  const f=await fixture();let d=await prepared(f);
  f.service.options.sessions!.image=async()=>{throw new VideoModelResultError('模型未返回可用图片。','known-thread','known-turn');};
  await f.service.images('p',d.id,d.revision,d.shots[0]!.id);await f.service.idle();d=await f.service.get('p',d.id);
  assert.equal(d.jobs.at(-1)!.state,'failed');assert.equal(d.jobs.at(-1)!.turnId,'known-turn');
  d=await f.service.update('p',d.id,{revision:d.revision,title:'修改后继续'});assert.equal(d.title,'修改后继续');
});

test('迟到生图结果不覆盖外部新版本，生成文件由独立回执保留',async()=>{
  const f=await fixture();let d=await prepared(f);const base=d.revision;
  let finish!:()=>void,entered!:()=>void;const held=new Promise<void>(resolve=>{finish=resolve;}),started=new Promise<void>(resolve=>{entered=resolve;});
  f.service.options.sessions!.image=async input=>{entered();await held;return {threadId:'images',turnId:'late',requestId:input.requestId,value:{binary:png,mimeType:'image/png',extension:'png'}};};
  await f.service.images('p',d.id,d.revision,d.shots[0]!.id);await started;
  d=await f.service.get('p',d.id);d.revision++;d.status='draft';d.shots[0]!.narration='外部新版本';const assets=d.assets.length;
  const root=path.join(f.p,'video',d.id);await fs.writeFile(path.join(root,'project.json'),JSON.stringify(d));finish();await f.service.idle();
  const current=await f.service.get('p',d.id);assert.equal(current.revision,base+1);assert.equal(current.shots[0]!.narration,'外部新版本');assert.equal(current.assets.length,assets);assert.equal(current.status,'draft');
  const journal=JSON.parse(await fs.readFile(path.join(root,`generation-${current.jobs.at(-1)!.id}.json`),'utf8'));assert.equal(journal.length,1);await fs.access(path.join(root,journal[0].asset.path));
});

test('服务校验后的素材支持单范围读取、后缀、HEAD和不可满足范围', async () => {
  const { create, upload, app } = await fixture();
  const d = await create(), after = await (await upload(d, 'image', png, '角色.png')).json();
  const url = `${origin}/api/videos/${d.id}/media/${after.assets[0].id}?projectId=p`;
  const complete = await app.request(url, { headers: auth });
  assert.equal(complete.status, 200); assert.equal(complete.headers.get('x-content-type-options'), 'nosniff'); assert.equal(complete.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(Buffer.from(await complete.arrayBuffer()), png);
  const part = await app.request(url, { headers: { ...auth, Range: 'bytes=2-5' } });
  assert.equal(part.status, 206); assert.equal(part.headers.get('content-range'), `bytes 2-5/${png.length}`); assert.deepEqual(Buffer.from(await part.arrayBuffer()), png.subarray(2, 6));
  const suffix = await app.request(url, { headers: { ...auth, Range: 'bytes=-3' } });
  assert.equal(suffix.status, 206); assert.deepEqual(Buffer.from(await suffix.arrayBuffer()), png.subarray(-3));
  const tail = await app.request(url, { headers: { ...auth, Range: `bytes=${png.length - 2}-` } });
  assert.deepEqual(Buffer.from(await tail.arrayBuffer()), png.subarray(-2));
  for (const range of ['bytes=1-2,4-5', 'bytes=999999-', 'bytes=-0', 'bytes=7-2', 'units=1-2', 'bytes=9007199254740993-']) {
    const response = await app.request(url, { headers: { ...auth, Range: range } });
    assert.equal(response.status, 416); assert.equal(response.headers.get('content-range'), `bytes */${png.length}`); assert.match(response.headers.get('cache-control')!, /private/);
  }
  const head = await app.request(url, { method: 'HEAD', headers: auth }); assert.equal(head.status, 200); assert.equal((await head.arrayBuffer()).byteLength, 0);
});

test('素材清单路径被篡改或出现符号链接时拒绝访问', async () => {
  const { create, upload, json, p, root } = await fixture();
  const d = await create(), after = await (await upload(d, 'image', png, '角色.png')).json();
  const manifest = path.join(p, 'video', d.id, 'project.json');
  const outside = path.join(root, 'outside.png'); await fs.writeFile(outside, png);
  after.assets[0].path = '../../../outside.png'; await fs.writeFile(manifest, JSON.stringify(after));
  assert.equal((await json('GET', `/${d.id}/media/${after.assets[0].id}?projectId=p`)).status, 403);
  const link = path.join(p, 'video', d.id, 'assets', 'escape.png'); await fs.symlink(outside, link);
  after.assets[0].path = 'assets/escape.png'; await fs.writeFile(manifest, JSON.stringify(after));
  assert.equal((await json('GET', `/${d.id}/media/${after.assets[0].id}?projectId=p`)).status, 403);
});

test('plan和images使用真实service任务状态，模型仅使用注入测试桩', async () => {
  const { create, json, service, modelCalls } = await fixture(); let d = await create();
  d=await service.addAsset('p',d.id,{revision:d.revision,kind:'image',filename:'reference.png',bytes:png,reference:true});
  const planText = service.options.sessions!.text;
  service.options.sessions!.text = async input => {
    if (!input.requestId.includes(':parts:')) {
      assert.equal(input.referenceImagePaths?.length, 1);
      assert.deepEqual(await fs.readFile(input.referenceImagePaths![0]!), png);
    }
    return planText(input);
  };
  assert.equal((await json('POST', `/${d.id}/plan`, { projectId: 'p', revision: d.revision })).status, 200);
  await service.idle(); d = await service.get('p', d.id); assert.equal(d.shots.length, 1);
  assert.equal((await json('POST', `/${d.id}/images`, { projectId: 'p', revision: d.revision, shotId: 'bad' })).status, 400);
  assert.equal((await json('POST', `/${d.id}/images`, { projectId: 'p', revision: d.revision })).status, 409);
  const quote = await (await json('POST', `/${d.id}/images/quote`, { projectId: 'p', revision: d.revision })).json();
  assert.equal(quote.shots.length, 1);
  assert.equal(modelCalls(), 1);
  assert.equal((await json('POST', `/${d.id}/images`, { projectId: 'p', revision: d.revision, confirmation: { id: quote.id } })).status, 200);
  await service.idle(); d = await service.get('p', d.id); assert.equal(d.assets.length, 2); assert.ok(d.shots[0]!.imageAssetId);
  assert.equal(modelCalls(), 3);
  assert.equal((await json('POST', `/${d.id}/cancel`, { projectId: 'p', revision: d.revision })).status, 409);
});

test('短样确认绑定版本，未确认不能正式渲染，修改后确认失效', { skip: spawnSync(process.env.FFPROBE || 'ffprobe', ['-version']).status !== 0 ? '未安装ffprobe，无法运行真实音频时长检查' : false }, async () => {
  const { create, upload, json, service, app, renders } = await fixture(); let d = await create();
  assert.equal((await json('POST', `/${d.id}/approve`, { projectId: 'p', revision: d.revision })).status, 400);
  d = await (await upload(d, 'image', png, '角色.png')).json();
  d = await (await upload(d, 'audio', wav(), '旁白.wav')).json();
  d = await (await json('POST', `/${d.id}/captions`, { projectId: 'p', revision: d.revision, srt: '1\n00:00:00,000 --> 00:00:00,800\n测试旁白' })).json();
  d = await (await json('PATCH', `/${d.id}`, { projectId: 'p', revision: d.revision, shots: [{ id: randomUUID(), narration: '测试旁白', imagePrompt: '角色', imageAssetId: d.assets.find(a => a.kind === 'image')!.id, seconds: 1 }] })).json();
  assert.equal((await json('POST', `/${d.id}/render`, { projectId: 'p', revision: d.revision })).status, 409);
  const preview = await json('POST', `/${d.id}/preview`, { projectId: 'p', revision: d.revision }); assert.equal(preview.status, 200);
  await service.idle(); d = await service.get('p', d.id); assert.equal(d.status, 'preview_ready');
  assert.equal((await json('POST', `/${d.id}/approve`, { projectId: 'p', revision: d.revision })).status, 200);
  assert.equal((await json('POST', `/${d.id}/render`, { projectId: 'p', revision: d.revision })).status, 200);
  await service.idle(); d = await service.get('p', d.id); assert.equal(d.status, 'complete'); assert.equal(renders(), 2);
  const output = await app.request(`${origin}/api/videos/${d.id}/output/1/video?projectId=p`, { headers: { ...auth, Range: 'bytes=3-6' } });
  assert.equal(output.status, 206); assert.equal(output.headers.get('content-type'), 'video/mp4'); assert.equal(await output.text(), '3456');
  assert.equal((await json('GET', `/${d.id}/output/1/report?projectId=p`)).status, 200);
  const updated = await json('PATCH', `/${d.id}`, { projectId: 'p', revision: d.revision, title: '更新版本' }); assert.equal(updated.status, 200);
  assert.equal((await json('POST', `/${d.id}/render`, { projectId: 'p', revision: d.revision + 1 })).status, 409);
});
