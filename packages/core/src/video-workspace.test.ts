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

test('角色图层按实际新成图校准裁区，重试复用已登记且已校准的图片',async()=>{
  const root=path.resolve('.tmp/video-replication-20261025/tests',randomUUID());await fs.mkdir(root,{recursive:true});
  const {createCanvas}=await import('@napi-rs/canvas');const png=createCanvas(32,32).toBuffer('image/png');let images=0,calibrations=0;
  const calibrated={type:'image' as const,assetId:'shot',x:50,y:80,w:240,crop:{x:.1,y:.2,w:.7,h:.6},keys:[{t:0,angle:0},{t:3,angle:.1}]};
  const service=new VideoWorkspaceService({getProject:async()=>({path:root}),sessions:{hasActiveWork:()=>false,
    image:async()=>{images++;return {threadId:'image',turnId:'turn',requestId:'request',value:{binary:png,extension:'png',mimeType:'image/png'}};},
    text:async input=>{calibrations++;assert.equal(input.referenceImagePaths?.length,1);assert.ok((await fs.readFile(input.referenceImagePaths![0]!)).equals(png));return {threadId:'creation',turnId:'parts',requestId:'request',value:JSON.stringify({characterLayers:[calibrated]})};}}});
  try{
    let d=await service.create('test',{title:'递交资料',template:'characters'});
    d=await service.addAsset('test',d.id,{revision:d.revision,kind:'image',filename:'identity.png',bytes:png,reference:true});
    d=await service.update('test',d.id,{revision:d.revision,shots:[{id:randomUUID(),narration:'递交资料',imagePrompt:'独立构件',seconds:8,characterLayers:[{...calibrated,crop:{x:0,y:0,w:1,h:1}}]}]});
    await service.images('test',d.id,d.revision);await service.idle();d=await service.get('test',d.id);
    assert.equal(d.error,undefined);assert.deepEqual(d.shots[0]!.characterLayers,[calibrated]);
    assert.equal(d.shots[0]!.characterImageSha256,d.assets.find(a=>a.id===d.shots[0]!.imageAssetId)!.sha256);
    await service.images('test',d.id,d.revision);await service.idle();assert.equal(images,1);assert.equal(calibrations,1);
  }finally{await service.dispose();}
});

test('科普具体结构与生命周期字段完整保存，拒绝不受控的几何和动作',async()=>{
  const {service,d,shot}=await fixture();
  const parts=[{type:'coil' as const,x:0,y:0,z:0,radius:6,h:12,turns:5,keys:[{t:0,h:12},{t:3,h:4}]},{type:'globe' as const,x:20,y:10,z:8,radius:7,glow:.7},{type:'extrude' as const,x:0,y:0,z:0,h:3,points:[[0,0],[10,0],[10,10],[0,10]]}];
  const link={from:0,to:1,start:2,end:5,mode:'flow' as const,speed:.5,points:[[0,0,0],[20,0,0],[20,10,8]]};
  const next=await service.update('test',d.id,{revision:d.revision,shots:[{...shot,scienceParts:parts,scienceLinks:[link]}]});
  assert.deepEqual(next.shots[0]!.scienceParts,parts);assert.deepEqual(next.shots[0]!.scienceLinks,[link]);
  await assert.rejects(service.update('test',d.id,{revision:next.revision,shots:[{...shot,scienceParts:[{...parts[0],turns:25}]}]}),/圈数/);
  await assert.rejects(service.update('test',d.id,{revision:next.revision,shots:[{...shot,scienceParts:[{...parts[0],keys:[{t:0,svg:'run'} as any]}]}]}),/不支持字段/);
});

test('角色手绘强调和原生低增益动作音效可保存，非法音量与线条被拒绝',async()=>{
  const {service,d,shot}=await fixture();const layer={type:'line' as const,x:20,y:40,w:200,lineWidth:3,points:[[0,0],[200,0]],keys:[{t:0,progress:0},{t:2,progress:1}]};
  const sfx=[{kind:'paper' as const,time:2,gain:.06}];const next=await service.update('test',d.id,{revision:d.revision,shots:[{...shot,characterLayers:[layer]}],sfx});
  assert.deepEqual(next.shots[0]!.characterLayers,[layer]);assert.deepEqual(next.sfx,sfx);
  await assert.rejects(service.update('test',d.id,{revision:next.revision,sfx:[{...sfx[0]!,gain:.31}]}),/音效参数/);
  await assert.rejects(service.update('test',d.id,{revision:next.revision,shots:[{...shot,characterLayers:[{...layer,points:[[0,0],[Infinity,1]]}]}]}),/点位/);
});
