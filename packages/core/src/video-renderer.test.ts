import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import { liveVideoRenderer, validateVideoRenderInput, renderVideo } from './video-renderer.js';
import {verifyVideoRuntime} from './video-runtime.js';

const root = path.resolve('.tmp/video-20261023/runtime/tests');
async function fixture() {
  const projectRoot = path.join(root, randomUUID());
  await fs.mkdir(projectRoot, { recursive: true });
  const manifestPath = path.join(projectRoot, 'project.json');
  const manifest = { version: 1, style: 'B1', voice: { path: 'voice.wav' }, shots: [] };
  await fs.writeFile(path.join(projectRoot, 'voice.wav'), 'input');
  await fs.writeFile(manifestPath, JSON.stringify(manifest));
  return { projectRoot, manifestPath, manifest };
}
test('完整首镜头可预览至六百秒，仍拒绝超出镜头时长上限',async()=>{
  const a=await fixture();
  await validateVideoRenderInput({...a,previewSeconds:90});
  await validateVideoRenderInput({...a,previewSeconds:600});
  await assert.rejects(validateVideoRenderInput({...a,previewSeconds:600.01}),/预览时长/);
});
test('video renderer rejects manifest outside its owning project', async () => {
  const a = await fixture(), b = await fixture();
  await assert.rejects(validateVideoRenderInput({ ...a, manifestPath: b.manifestPath }), /清单必须/);
});
test('笔记图片与波形均计入确认摘要并拒绝越界路径',async()=>{
 const a=await fixture();await fs.writeFile(path.join(a.projectRoot,'insert.png'),'before');
 const manifest={version:1,style:'HANDDRAW',voice:{path:'voice.wav'},overlays:[{kind:'image',path:'insert.png'},{kind:'waveform',path:'voice.wav'}]};
 const input={...a,renderer:'handdraw' as const};await fs.writeFile(a.manifestPath,JSON.stringify(manifest));const before=await validateVideoRenderInput(input);
 await fs.writeFile(path.join(a.projectRoot,'insert.png'),'changed');assert.notEqual(await validateVideoRenderInput(input),before);
 await assert.rejects(renderVideo({...input,expectedInputFingerprint:before}),/短样确认后的素材/);
 const b=await fixture();manifest.overlays[1]!.path=path.relative(a.projectRoot,path.join(b.projectRoot,'voice.wav'));await fs.writeFile(a.manifestPath,JSON.stringify(manifest));await assert.rejects(validateVideoRenderInput(input),/素材路径越过/);
});
test('video renderer rejects parent traversal and symlink assets', async () => {
  const a = await fixture(), b = await fixture();
  a.manifest.voice.path = '../outside.wav';
  await fs.writeFile(path.join(root, 'outside.wav'), 'outside');
  await fs.writeFile(a.manifestPath, JSON.stringify(a.manifest));
  await assert.rejects(validateVideoRenderInput(a), /素材路径越过/);
  await fs.symlink(path.join(b.projectRoot, 'voice.wav'), path.join(a.projectRoot, 'linked.wav'));
  a.manifest.voice.path = 'linked.wav';
  await fs.writeFile(a.manifestPath, JSON.stringify(a.manifest));
  await assert.rejects(validateVideoRenderInput(a), /素材路径越过/);
});
test('video renderer fingerprints media content and preview settings', async () => {
  const a = await fixture();
  const first = await validateVideoRenderInput(a);
  assert.notEqual(first, await validateVideoRenderInput({ ...a, previewSeconds: 2 }));
  await fs.writeFile(path.join(a.projectRoot, 'voice.wav'), 'changed');
  assert.notEqual(first, await validateVideoRenderInput(a));
});
test('video renderer rejects an already cancelled task before writing', async () => {
  const controller = new AbortController(); controller.abort(new Error('cancelled'));
  await assert.rejects(renderVideo({ projectRoot: '/missing', manifestPath: '/missing' }, controller.signal), /cancelled/);
});
test('video renderer rejects shell-like run identifiers and linked output', async () => {
  const a = await fixture();
  await assert.rejects(validateVideoRenderInput({ ...a, runId: '../other' }), /批次/);
  await fs.symlink(root, path.join(a.projectRoot, 'renders'));
  await assert.rejects(validateVideoRenderInput(a), /符号链接/);
});
test('视频运行清单不接受符号链接，避免先读取目录外元数据',async()=>{
  const a=await fixture();await fs.mkdir(path.join(a.projectRoot,'video'));
  const outside=path.join(root,`${randomUUID()}.json`);await fs.writeFile(outside,JSON.stringify({version:1,target:`${process.platform}-${process.arch}`,available:true,files:{}}));
  await fs.symlink(outside,path.join(a.projectRoot,'video/runtime-manifest.json'));
  await assert.rejects(verifyVideoRuntime(a.projectRoot),/清单路径/);
});


test('角色字幕接受 PCM 微秒舍入差，真实越界仍拒绝；WebP 可解码', {skip:process.env.VIDEO_LIVE_RENDER!=='1'}, async()=>{
  const a=await fixture(),samples=24002,rate=24000,duration=samples/rate;
  const wav=Buffer.alloc(44+samples*2);
  wav.write('RIFF');wav.writeUInt32LE(wav.length-8,4);wav.write('WAVEfmt ',8);wav.writeUInt32LE(16,16);wav.writeUInt16LE(1,20);wav.writeUInt16LE(1,22);wav.writeUInt32LE(rate,24);wav.writeUInt32LE(rate*2,28);wav.writeUInt16LE(2,32);wav.writeUInt16LE(16,34);wav.write('data',36);wav.writeUInt32LE(samples*2,40);
  await fs.writeFile(path.join(a.projectRoot,'voice.wav'),wav);
  const {createCanvas}=await import('@napi-rs/canvas');
  await fs.writeFile(path.join(a.projectRoot,'image.webp'),createCanvas(20,20).toBuffer('image/webp'));
  const manifest={version:1,style:'B1',width:320,height:256,fps:12,voice:{path:'voice.wav'},captions:[{start:0,end:duration,text:'PCM'}],shots:[{start:0,end:duration,layers:[{type:'image',path:'image.webp',x:0,y:0,w:20,h:20}]}]};
  await fs.writeFile(a.manifestPath,JSON.stringify(manifest));
  const coreModule='../../../vendor/video/stickman/scripts/autopilot-core.mjs',renderModule='../../../vendor/video/stickman/scripts/autopilot-render.mjs';
  const {loadProject}=await import(coreModule),{painter}=await import(renderModule);
  const project=loadProject(a.manifestPath),frame=await painter(project);
  assert.ok(frame(0).toBuffer('image/png').length>0);
  manifest.captions[0]!.end=duration+.02;await fs.writeFile(a.manifestPath,JSON.stringify(manifest));
  assert.throws(()=>loadProject(a.manifestPath),/Invalid caption end/);
});

test('独立手绘语境纳入素材指纹、确认失效与路径边界',async()=>{
  const root=path.resolve('.tmp/video-polish-20261024/final-context-tests',randomUUID());await fs.mkdir(root,{recursive:true});
  const manifestPath=path.join(root,'project.json');for(const file of ['voice.wav','focus.png','context.png'])await fs.writeFile(path.join(root,file),'before');
  const manifest={version:1,style:'HANDDRAW',voice:{path:'voice.wav'},actions:[{path:'focus.png',context:{path:'context.png'}}]};await fs.writeFile(manifestPath,JSON.stringify(manifest));
  const input={projectRoot:root,manifestPath,renderer:'handdraw' as const,runtimeRoot:process.env.VIDEO_TEST_SOURCE_ROOT??process.cwd()};
  const fingerprint=await validateVideoRenderInput(input);await fs.writeFile(path.join(root,'context.png'),'changed');assert.notEqual(await validateVideoRenderInput(input),fingerprint);
  await assert.rejects(renderVideo({...input,expectedInputFingerprint:fingerprint}),/短样确认后的素材/);
  const outside=path.join(path.dirname(root),'outside-'+randomUUID()+'.png');await fs.writeFile(outside,'outside');
  manifest.actions[0]!.context.path='../'+path.basename(outside);await fs.writeFile(manifestPath,JSON.stringify(manifest));await assert.rejects(validateVideoRenderInput(input),/素材路径越过/);
  await fs.symlink(outside,path.join(root,'linked.png'));manifest.actions[0]!.context.path='linked.png';await fs.writeFile(manifestPath,JSON.stringify(manifest));await assert.rejects(validateVideoRenderInput(input),/素材路径越过/);
});

test('手绘主轮廓掩膜纳入摘要并拒绝越过项目目录',async()=>{
  const root=path.resolve('.tmp/video-outline-mask-tests',randomUUID());await fs.mkdir(root,{recursive:true});
  const manifestPath=path.join(root,'project.json');for(const file of ['voice.wav','image.png','outline.png'])await fs.writeFile(path.join(root,file),'before');
  const manifest={version:1,style:'HANDDRAW',voice:{path:'voice.wav'},actions:[{path:'image.png',outlineMask:'outline.png'}]};await fs.writeFile(manifestPath,JSON.stringify(manifest));
  const input={projectRoot:root,manifestPath,renderer:'handdraw' as const,runtimeRoot:process.env.VIDEO_TEST_SOURCE_ROOT??process.cwd()};
  const before=await validateVideoRenderInput(input);await fs.writeFile(path.join(root,'outline.png'),'after');assert.notEqual(await validateVideoRenderInput(input),before);
  await assert.rejects(renderVideo({...input,expectedInputFingerprint:before}),/短样确认后的素材/);
  const outside=path.join(path.dirname(root),`outside-${randomUUID()}.png`);await fs.writeFile(outside,'outside');
  manifest.actions[0]!.outlineMask='../'+path.basename(outside);await fs.writeFile(manifestPath,JSON.stringify(manifest));await assert.rejects(validateVideoRenderInput(input),/素材路径越过/);
});

test('恢复前识别仍在运行的已登记渲染进程，已退出或其他主机的登记不算', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'video-live-renderer-'));
  await fs.mkdir(path.join(root, 'renders'));
  assert.equal(await liveVideoRenderer(root), undefined);
  await fs.writeFile(path.join(root, 'renders', `active-${randomUUID()}.json`), JSON.stringify({ pid: 2 ** 22 + 12345, host: os.hostname() }));
  await fs.writeFile(path.join(root, 'renders', `active-${randomUUID()}.json`), JSON.stringify({ pid: process.pid, host: 'other-host' }));
  assert.equal(await liveVideoRenderer(root), undefined);
  await fs.writeFile(path.join(root, 'renders', `active-${randomUUID()}.json`), JSON.stringify({ pid: process.pid, host: os.hostname() }));
  assert.equal(await liveVideoRenderer(root), process.pid);
});
