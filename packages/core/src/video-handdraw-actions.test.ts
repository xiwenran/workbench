import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {createCanvas} from '@napi-rs/canvas';
import {VideoWorkspaceService} from './video-workspace.js';
import type {VideoDrawingAction,VideoDrawingLabel} from './video-types.js';
import type {VideoRenderInput} from './video-renderer.js';

function wav(seconds:number){
  const rate=8000,samples=seconds*rate,bytes=Buffer.alloc(44+samples*2);
  bytes.write('RIFF');bytes.writeUInt32LE(bytes.length-8,4);bytes.write('WAVEfmt ',8);bytes.writeUInt32LE(16,16);bytes.writeUInt16LE(1,20);bytes.writeUInt16LE(1,22);bytes.writeUInt32LE(rate,24);bytes.writeUInt32LE(rate*2,28);bytes.writeUInt16LE(2,32);bytes.writeUInt16LE(16,34);bytes.write('data',36);bytes.writeUInt32LE(samples*2,40);return bytes;
}
async function fixture(){
  const root=path.resolve('.tmp/video-handdraw-actions-tests',randomUUID());await fs.mkdir(root,{recursive:true});
  let manifest:any,input:VideoRenderInput|undefined;
  const options={getProject:async()=>({path:root}),fonts:{hand:path.resolve('vendor/video/stickman/assets/fonts/NotoSans.ttf'),caption:path.resolve('vendor/video/stickman/assets/fonts/NotoSans.ttf')},render:async(value:VideoRenderInput)=>{
    input=value;manifest=JSON.parse(await fs.readFile(value.manifestPath,'utf8'));
    return {videoPath:path.join(value.projectRoot,'preview.mp4'),coverPath:path.join(value.projectRoot,'cover.png'),subtitlePath:path.join(value.projectRoot,'subtitles.srt'),reportPath:path.join(value.projectRoot,'report.json'),fingerprint:'stub',cacheHit:false,duration:70};
  }};
  const service=new VideoWorkspaceService(options);
  let d=await service.create('test',{title:'手绘业务',template:'handdraw',targetSeconds:70});
  d=await service.addAsset('test',d.id,{revision:d.revision,kind:'image',filename:'scene.png',bytes:createCanvas(20,20).toBuffer('image/png')});
  const assetId=d.assets[0]!.id;
  d=await service.update('test',d.id,{revision:d.revision,drawingTool:'none',shots:[15,15,40].map(seconds=>({id:randomUUID(),narration:'核对来源',imagePrompt:'资料',seconds,imageAssetId:assetId,drawingParts:[{id:'资料',polygon:[[0,0],[1,0],[1,1]]}]}))});
  const action=(id:string,start:number,end:number,sceneEnd:number):VideoDrawingAction=>({id,assetId,start,end,sceneEnd,drawingFrame:{x:.05,y:.15,w:.4,h:.5},drawingParts:[{id:'资料',polygon:[[0,0],[1,0],[1,1]]}]});
  const actions=[action('one',0,5,24),action('two',5,10,24),action('three',24,30,70)];
  const label:VideoDrawingLabel={text:'来源：原始文件',start:5,end:24,x:.1,y:.1,size:28,color:'#123456'};
  return {root,service,options,d,actions,label,action,result:()=>({manifest,input})};
}

test('手绘业务保存重开后输出多动作累计、纯文本标注，并按完整页边界预览',async()=>{
  const f=await fixture();let d=await f.service.addAsset('test',f.d.id,{revision:f.d.revision,kind:'audio',filename:'voice.wav',bytes:wav(70)});
  d=await f.service.update('test',d.id,{revision:d.revision,drawingActions:f.actions,drawingLabels:[f.label],captions:[{start:0,end:70,text:'核对来源'}]});
  const reopened=new VideoWorkspaceService(f.options);d=await reopened.get('test',d.id);
  assert.deepEqual(d.drawingActions,f.actions);assert.deepEqual(d.drawingLabels,[f.label]);
  await reopened.preview('test',d.id,d.revision);await reopened.idle();
  const after=await reopened.get('test',d.id);assert.equal(after.error,undefined);assert.equal(after.status,'preview_ready');
  const {manifest,input}=f.result();assert.equal(input?.previewSeconds,24);assert.equal(manifest.actions.length,3);
  assert.deepEqual(manifest.actions.map((a:any)=>[a.id,a.start,a.end,a.sceneEnd]),[['one',0,5,24],['two',5,10,24],['three',24,30,70]]);
  assert.equal(manifest.actions[0].title,undefined);assert.equal(manifest.labels[0].x,128);assert.equal(manifest.labels[0].y,72);assert.equal(manifest.labels[0].text,f.label.text);
  d=await reopened.update('test',d.id,{revision:after.revision,drawingActions:[],drawingLabels:[]});
  await reopened.preview('test',d.id,d.revision);await reopened.idle();
  assert.equal((await reopened.get('test',d.id)).error,undefined);
  assert.deepEqual(f.result().manifest.actions.map((a:any)=>[a.start,a.end,a.sceneEnd]),[[0,10.5,15],[15,25.5,30],[30,58,70]]);
  assert.equal(f.result().input?.previewSeconds,30);
});

test('手绘动作拒绝外项目或缺失素材、重复编号、时间越界重叠及无效区域',async()=>{
  const f=await fixture(),d=f.d;
  const cases=[{...f.actions[0]!,assetId:'foreign'}, {...f.actions[0]!,assetId:''}, {...f.actions[0]!,start:-1}, {...f.actions[0]!,end:0}, {...f.actions[0]!,sceneEnd:71}, {...f.actions[0]!,drawingFrame:{x:0,y:.7,w:.4,h:.2}}];
  for(const action of cases)await assert.rejects(f.service.update('test',d.id,{revision:d.revision,drawingActions:[action]}));
  await assert.rejects(f.service.update('test',d.id,{revision:d.revision,drawingActions:[f.actions[0]!,{...f.actions[1]!,id:'one'}]}),/编号重复/);
  await assert.rejects(f.service.update('test',d.id,{revision:d.revision,drawingActions:[f.actions[0]!,{...f.actions[1]!,start:4}]}),/重叠/);
  await assert.rejects(f.service.update('test',d.id,{revision:d.revision,drawingActions:Array(101).fill(f.actions[0])}),/数量/);
  const foreign=await f.service.create('test',{title:'另一视频',template:'handdraw'});
  await assert.rejects(f.service.update('test',foreign.id,{revision:foreign.revision,shots:d.shots.map(s=>({...s,imageAssetId:undefined})),drawingActions:f.actions}),/不属于本视频/);
});

test('手绘标注有界；缩短时长或更换短音频不能沿用越界动作；空数组清空，切换模板清理',async()=>{
  const f=await fixture();let d=await f.service.update('test',f.d.id,{revision:f.d.revision,drawingActions:f.actions,drawingLabels:[f.label]});
  for(const label of [{...f.label,text:'字'.repeat(81)},{...f.label,text:'换\n行'},{...f.label,x:1},{...f.label,y:.9},{...f.label,size:97},{...f.label,color:'red'},{...f.label,end:71}])await assert.rejects(f.service.update('test',d.id,{revision:d.revision,drawingLabels:[label]}));
  await assert.rejects(f.service.update('test',d.id,{revision:d.revision,shots:d.shots.map(s=>({...s,seconds:10}))}),/时间越界/);
  const videoRoot=path.join(f.root,'video',d.id),assetFiles=await fs.readdir(path.join(videoRoot,'assets')),projectBefore=await fs.readFile(path.join(videoRoot,'project.json'),'utf8');
  await assert.rejects(f.service.addAsset('test',d.id,{revision:d.revision,kind:'audio',filename:'short.wav',bytes:wav(20)}),/时间越界/);
  assert.deepEqual(await fs.readdir(path.join(videoRoot,'assets')),assetFiles);
  assert.equal(await fs.readFile(path.join(videoRoot,'project.json'),'utf8'),projectBefore);
  assert.deepEqual((await f.service.get('test',d.id)).drawingActions,f.actions);
  d=await f.service.update('test',d.id,{revision:d.revision,drawingActions:[],drawingLabels:[]});assert.deepEqual(d.drawingActions,[]);assert.deepEqual(d.drawingLabels,[]);
  d=await f.service.update('test',d.id,{revision:d.revision,drawingActions:f.actions,drawingLabels:[f.label]});
  d=await f.service.update('test',d.id,{revision:d.revision,template:'characters'});assert.equal(d.drawingActions,undefined);assert.equal(d.drawingLabels,undefined);
  await assert.rejects(f.service.update('test',d.id,{revision:d.revision,drawingActions:f.actions}),/角色模板/);
});

test('重开后真实旁白变短或动作图片被篡改时清单生成失败',async()=>{
  const f=await fixture();let d=await f.service.addAsset('test',f.d.id,{revision:f.d.revision,kind:'audio',filename:'voice.wav',bytes:wav(70)});
  d=await f.service.update('test',d.id,{revision:d.revision,drawingActions:f.actions,captions:[{start:0,end:70,text:'核对来源'}]});
  const videoRoot=path.join(f.root,'video',d.id),image=d.assets.find(a=>a.kind==='image')!,audio=d.assets.find(a=>a.kind==='audio')!;
  await fs.writeFile(path.join(videoRoot,image.path),createCanvas(30,30).toBuffer('image/png'));
  await f.service.preview('test',d.id,d.revision);await f.service.idle();assert.match((await f.service.get('test',d.id)).error!,/素材已变化/);
  await fs.writeFile(path.join(videoRoot,audio.path),wav(20));
  await f.service.preview('test',d.id,d.revision);await f.service.idle();assert.match((await f.service.get('test',d.id)).error!,/时间越界/);
});
