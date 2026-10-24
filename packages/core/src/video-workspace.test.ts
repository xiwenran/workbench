import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {VideoWorkspaceService} from './video-workspace.js';

async function fixture(){
  const root=path.resolve('.tmp/video-polish-20261024/tests',randomUUID());await fs.mkdir(root,{recursive:true});
  const service=new VideoWorkspaceService({getProject:async()=>({path:root})});
  const d=await service.create('test',{title:'RAG',template:'characters'});
  const shot={id:randomUUID(),narration:'检索资料再回答',imagePrompt:'语义图',seconds:8};
  return {service,d,shot};
}
test('角色分层保存真实姿态、素材裁区和本幕动作；拒绝越界与可执行字段',async()=>{
  const {service,d,shot}=await fixture();
  const layer={type:'image' as const,assetId:'sheet',x:10,y:20,w:200,crop:{x:0,y:0,w:1/3,h:1/3},keys:[{t:0,angle:-.1},{t:6,angle:.1}]};
  const next=await service.update('test',d.id,{revision:d.revision,shots:[{...shot,characterLayers:[layer]}]});
  assert.deepEqual(next.shots[0]?.characterLayers,[layer]);
  await assert.rejects(service.update('test',d.id,{revision:next.revision,shots:[{...shot,characterLayers:[{...layer,keys:[{t:9,x:4}]}]}]}),/超过镜头/);
  await assert.rejects(service.update('test',d.id,{revision:next.revision,shots:[{...shot,characterLayers:[{...layer,crop:{x:.8,y:0,w:.4,h:1}}]}]}),/裁切范围/);
  await assert.rejects(service.update('test',d.id,{revision:next.revision,shots:[{...shot,characterLayers:[{...layer,keys:[{t:0,code:'process.exit()'} as any]}]}]}),/动作参数/);
});
test('科普信息流保存真实旁白时点，拒绝不存在的构件和越过镜头的连线',async()=>{
  const {service,d,shot}=await fixture();
  const parts=[{type:'box' as const,x:-80,y:0,z:0,w:50,d:30,h:20},{type:'box' as const,x:80,y:0,z:0,w:50,d:30,h:20}];
  const link={from:0,to:1,start:2.655,end:6.8,label:'资料汇入'};
  const next=await service.update('test',d.id,{revision:d.revision,shots:[{...shot,scienceParts:parts,scienceLinks:[link]}]});
  assert.deepEqual(next.shots[0]?.scienceLinks,[link]);
  await assert.rejects(service.update('test',d.id,{revision:next.revision,shots:[{...shot,scienceParts:parts,scienceLinks:[{...link,to:2}]}]}),/端点或时间/);
  await assert.rejects(service.update('test',d.id,{revision:next.revision,shots:[{...shot,scienceParts:parts,scienceLinks:[{...link,end:9}]}]}),/端点或时间/);
});
test('手绘分区保存原图裁切，部件坐标属于裁后内容；拒绝负裁区',async()=>{
  const {service,d,shot}=await fixture();
  const next=await service.update('test',d.id,{revision:d.revision,shots:[{...shot,drawingContextRect:{x:0,y:0,w:.5,h:.5},drawingSourceRect:{x:.25,y:0,w:.25,h:1},drawingParts:[{id:'资料',polygon:[[0,0],[1,0],[1,1],[0,1]]}]}]});
  assert.equal(next.shots[0]?.drawingSourceRect?.x,.25);assert.equal(next.shots[0]?.drawingContextRect?.w,.5);
  await assert.rejects(service.update('test',d.id,{revision:next.revision,shots:[{...shot,drawingSourceRect:{x:-.1,y:0,w:.25,h:1}}]}),/裁切范围/);
});
test('角色规划直接要求透明分层素材与真实动作，并保存本幕素材引用',async()=>{
  const root=path.resolve('.tmp/video-polish-20261024/tests',randomUUID());await fs.mkdir(root,{recursive:true});let prompt='';
  const service=new VideoWorkspaceService({getProject:async()=>({path:root}),sessions:{hasActiveWork:()=>false,image:async()=>{throw Error('unused');},text:async input=>{
    prompt=input.prompt;return {threadId:'test',turnId:'test',requestId:'test',value:JSON.stringify({shots:[{narration:'问题与资料进入模型',imagePrompt:'透明分层素材板',characterLayers:[{type:'image',assetId:'shot',x:0,y:0,w:200,crop:{x:0,y:0,w:.5,h:1},keys:[{t:0,x:0},{t:3,x:400}]}]}]})};
  }}});
  const d=await service.create('test',{title:'RAG'});await service.plan('test',d.id,d.revision);await service.idle();const result=await service.get('test',d.id);
  assert.match(prompt,/characterLayers/);assert.match(prompt,/独立角色姿态和道具/);assert.equal(result.shots[0]?.characterLayers?.[0]?.assetId,'shot');assert.equal(result.error,undefined);
});

test('独立手绘语境仅接受本视频已登记图片与有效裁切边界',async()=>{
  const {service,d,shot}=await fixture();const {createCanvas}=await import('@napi-rs/canvas');
  const next=await service.addAsset('test',d.id,{revision:d.revision,kind:'image',filename:'context.png',bytes:createCanvas(20,20).toBuffer('image/png')});const assetId=next.assets.at(-1)!.id;
  const visual={...shot,imageAssetId:assetId,drawingContextAssetId:assetId,drawingContextRect:{x:0,y:0,w:1,h:1},drawingSourceRect:{x:0,y:0,w:1,h:1},drawingSourcePolygon:[[0,0],[1,0],[.8,1],[0,1]]};
  const saved=await service.update('test',d.id,{revision:next.revision,shots:[visual]});assert.equal(saved.shots[0]?.drawingContextAssetId,assetId);assert.deepEqual(saved.shots[0]?.drawingSourcePolygon,visual.drawingSourcePolygon);
  await assert.rejects(service.update('test',d.id,{revision:saved.revision,shots:[{...visual,drawingContextAssetId:'foreign'}]}),/不属于本视频/);
  await assert.rejects(service.update('test',d.id,{revision:saved.revision,shots:[{...visual,drawingSourcePolygon:[[0,0],[1,0],[Infinity,1]]}]}),/裁切边界/);
});
