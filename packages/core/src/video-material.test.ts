import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createCanvas } from '@napi-rs/canvas';
import { materialShot } from './video-material.js';
import { VideoWorkspaceService } from './video-workspace.js';
import { renderVideo, validateVideoRenderInput, type VideoRenderInput } from './video-renderer.js';

function wav(seconds: number) {
  const size=8000*seconds*2, data=Buffer.alloc(44+size);
  data.write('RIFF');data.writeUInt32LE(36+size,4);data.write('WAVEfmt ',8);data.writeUInt32LE(16,16);
  data.writeUInt16LE(1,20);data.writeUInt16LE(1,22);data.writeUInt32LE(8000,24);data.writeUInt32LE(16000,28);
  data.writeUInt16LE(2,32);data.writeUInt16LE(16,34);data.write('data',36);data.writeUInt32LE(size,40);
  return data;
}

test('动效分镜保存声明式构图，拒绝未知效果和越界聚焦',()=>{
  assert.deepEqual(materialShot({layout:'hero',execute:'ignored'}),{layout:'hero'});
  assert.throws(()=>materialShot({layout:'script'}),/类型/);
  assert.throws(()=>materialShot({layout:'focus',focus:{x:.9,y:0,w:.2,h:1}}),/范围/);
  assert.throws(()=>materialShot({layout:'focus'}),/聚焦/);
  assert.throws(()=>materialShot({layout:'media',transition:{type:'dissolve',duration:-1}}),/转场/);
});

test('动效模板创建、规划、重开、短样和整片都走素材渲染器',async()=>{
  const root=path.resolve('.tmp/video-material-tests',randomUUID());
  await fs.mkdir(root,{recursive:true});
  const png=await createCanvas(100,80).encode('png');
  let renderInput:VideoRenderInput|undefined,manifest:any,prompt='';
  const options={getProject:async()=>({path:root}),sessions:{hasActiveWork:()=>false,
    text:async(input:any)=>{prompt=input.prompt;return {threadId:'creation',turnId:'plan',requestId:input.requestId,value:JSON.stringify({shots:[{narration:'开场结果',imagePrompt:'动态标题',title:'做出第一版',material:{layout:'hero'}}]})};},
    image:async()=>{throw new Error('纯文字镜头不应生成图片');}},
    render:async(input:VideoRenderInput)=>{renderInput=input;manifest=JSON.parse(await fs.readFile(input.manifestPath,'utf8'));return {videoPath:path.join(input.projectRoot,'film.mp4'),coverPath:path.join(input.projectRoot,'cover.png'),subtitlePath:path.join(input.projectRoot,'captions.srt'),reportPath:path.join(input.projectRoot,'report.json'),cacheHit:false,duration:4};}
  };
  let service=new VideoWorkspaceService(options);
  let d=await service.create('test',{title:'动效制作',template:'material'});
  await assert.rejects(service.create('test',{title:'不支持的画幅',template:'material',ratio:'9:16'}),/横屏/);
  await service.plan('test',d.id,d.revision);await service.idle();d=await service.get('test',d.id);
  assert.match(prompt,/hero\/wave\/media\/focus\/compare\/quote/);
  assert.equal(d.shots[0].material?.layout,'hero');
  await service.images('test',d.id,d.revision);await service.idle();d=await service.get('test',d.id);
  assert.equal(d.status,'planned');
  d=await service.addAsset('test',d.id,{revision:d.revision,kind:'image',filename:'page.png',bytes:png});
  const image=d.assets.at(-1)!.id;
  d=await service.addAsset('test',d.id,{revision:d.revision,kind:'audio',filename:'voice.wav',bytes:wav(4)});
  d=await service.addAsset('test',d.id,{revision:d.revision,kind:'audio',filename:'music.wav',bytes:wav(4),music:true});
  d=await service.update('test',d.id,{revision:d.revision,shots:[
    {id:randomUUID(),narration:'先看结果',imagePrompt:'标题',title:'第一版',seconds:1,material:{layout:'hero'}},
    {id:randomUUID(),narration:'打开页面',imagePrompt:'截图',title:'实际页面',seconds:1,imageAssetId:image,material:{layout:'media'}},
    {id:randomUUID(),narration:'找到录入区',imagePrompt:'截图局部',title:'找到入口',seconds:1,imageAssetId:image,material:{layout:'focus',focus:{x:0,y:.5,w:1,h:.5}}},
    {id:randomUUID(),narration:'先解决一个小问题',imagePrompt:'结论',title:'从具体需求开始',seconds:1,material:{layout:'quote',body:'材料、动作和结果'}}
  ],captions:[{start:0,end:1,text:'先看结果'},{start:1,end:2,text:'打开页面'},{start:2,end:3,text:'找到录入区'},{start:3,end:4,text:'先解决一个小问题'}]});
  service=new VideoWorkspaceService(options);d=await service.get('test',d.id);
  assert.equal(d.template,'material');assert.equal(d.shots[2].material?.layout,'focus');
  await service.preview('test',d.id,d.revision);await service.idle();d=await service.get('test',d.id);
  assert.equal(d.error,undefined);assert.equal(d.status,'preview_ready');assert.equal(renderInput?.renderer,'material');
  assert.equal(manifest.style,'MATERIAL');assert.equal(manifest.scenes.length,4);assert.ok(manifest.music);
  assert.equal(manifest.scenes[2].asset,manifest.scenes[1].asset);assert.equal(manifest.duration,4);
  d=await service.approve('test',d.id,d.revision);
  await service.preview('test',d.id,d.revision,true);await service.idle();d=await service.get('test',d.id);
  assert.equal(d.status,'complete');assert.equal(d.outputs.at(-1)?.kind,'final');
  if (process.env.VIDEO_LIVE_RENDER === '1') {
    const result=await renderVideo({...renderInput!,runId:'material-live'});
    assert.equal(result.duration,4);assert.ok((await fs.stat(result.videoPath)).size>1000);
  }
  const fp=await validateVideoRenderInput(renderInput!);
  await fs.writeFile(path.join(renderInput!.projectRoot,manifest.assets[manifest.scenes[1].asset].path),png.subarray(0,24));
  assert.notEqual(await validateVideoRenderInput(renderInput!),fp);
  manifest.assets.other={kind:'image',path:'../outside.png'};
  await fs.writeFile(path.join(renderInput!.projectRoot,'../outside.png'),png);
  await fs.writeFile(renderInput!.manifestPath,JSON.stringify(manifest));
  await assert.rejects(validateVideoRenderInput(renderInput!),/越过/);
});

test('手绘与动效接通后，手绘仍可实际导出短样',{skip:process.env.VIDEO_LIVE_RENDER!=='1'},async()=>{
  const root=path.resolve('.tmp/video-material-tests',randomUUID());await fs.mkdir(root,{recursive:true});
  const font=path.resolve('vendor/video/stickman/assets/fonts/NotoSans.ttf');
  const service=new VideoWorkspaceService({getProject:async()=>({path:root}),fonts:{hand:font,caption:font}});
  let d=await service.create('test',{title:'手绘短样',template:'handdraw'});
  const canvas=createCanvas(160,90),ctx=canvas.getContext('2d');ctx.fillStyle='#fff';ctx.fillRect(0,0,160,90);ctx.fillStyle='#4888dd';ctx.fillRect(30,20,100,50);
  d=await service.addAsset('test',d.id,{revision:d.revision,kind:'image',filename:'scene.png',bytes:await canvas.encode('png')});const image=d.assets.at(-1)!.id;
  d=await service.addAsset('test',d.id,{revision:d.revision,kind:'audio',filename:'voice.wav',bytes:wav(6)});
  d=await service.update('test',d.id,{revision:d.revision,drawingTool:'none',drawingActions:[{id:'qa-drawing',assetId:image,start:0,end:5,sceneEnd:6,drawingFrame:{x:.1,y:.15,w:.8,h:.6},drawingSpeed:3,drawingPlaybackRate:7,drawingParts:[{id:'方形',polygon:[[0,0],[1,0],[1,1],[0,1]]}]}],shots:[{id:randomUUID(),narration:'手绘短样',imagePrompt:'方形',imageAssetId:image,seconds:6}],captions:[{start:0,end:6,text:'手绘短样'}]});
  await service.preview('test',d.id,d.revision);await service.idle();d=await service.get('test',d.id);
  assert.equal(d.error,undefined);assert.equal(d.status,'preview_ready');assert.ok(d.outputs[0].video.endsWith('.mp4'));
});

test('手绘改选动效清除手绘专属编排，保留源素材与配音',async()=>{
  const root=path.resolve('.tmp/video-material-tests',randomUUID());
  await fs.mkdir(root,{recursive:true});
  const service=new VideoWorkspaceService({getProject:async()=>({path:root})});
  let d=await service.create('test',{title:'更换模板',template:'handdraw'});
  d=await service.update('test',d.id,{revision:d.revision,drawingTool:'none',drawingLabels:[]});
  d=await service.update('test',d.id,{revision:d.revision,template:'material',ratio:'16:9'});
  assert.equal(d.template,'material');assert.equal(d.drawingTool,undefined);assert.equal(d.drawingLabels,undefined);
  assert.equal((await service.workspace('test')).templates.find(t=>t.id==='material')?.name,'动效讲解');
});
