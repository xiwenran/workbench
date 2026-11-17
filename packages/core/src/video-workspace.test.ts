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
  return {root,service,d,shot};
}
test('超过旧清单上限的分镜可重新打开，损坏清单只影响对应记录', async () => {
  const {root, service, d, shot} = await fixture();
  const shots = Array.from({length:144}, () => ({
    ...shot, id:randomUUID(), narration:'旁'.repeat(5000), imagePrompt:'画'.repeat(5000)
  }));
  await service.update('test', d.id, {revision:d.revision, shots});
  const broken = await service.create('test', {title:'损坏记录'});
  const badFile = path.join(root, 'video', broken.id, 'project.json');
  await fs.writeFile(badFile, '{');
  const file = path.join(root, 'video', d.id, 'project.json');
  assert.ok((await fs.stat(file)).size > 4 * 1024 * 1024);
  const restarted = new VideoWorkspaceService({getProject:async () => ({path:root})});
  assert.deepEqual((await restarted.get('test', d.id)).shots, shots);
  const workspace = await restarted.workspace('test');
  assert.deepEqual(workspace.videos.map(video => video.id), [d.id]);
  assert.deepEqual(workspace.unreadableIds, [broken.id]);
  assert.equal(await fs.readFile(badFile, 'utf8'), '{');
});
test('视频选题读取固定雷达空间，不把视频保存空间当作雷达来源', async () => {
  const calls: string[] = [];
  const service = new VideoWorkspaceService({ getProject: async () => ({ path: '/unused' }),
    researchProjectId: async () => 'research-space',
    research: { list: async id => { calls.push(id); return []; }, get: async id => { calls.push(id); throw new Error('source checked'); } }
  });
  assert.deepEqual(await service.topics('video-space'), { items: [] });
  await assert.rejects(service.addTopic('video-space', 'video', 1, randomUUID(), 0), /source checked/);
  assert.deepEqual(calls, ['research-space', 'research-space']);
});
test('角色分层保存真实姿态、素材裁区和本幕动作；拒绝越界与可执行字段',async()=>{
  const {service,d,shot}=await fixture();
  const layer={type:'image' as const,assetId:'sheet',x:10,y:20,w:200,crop:{x:0,y:0,w:1/3,h:1/3},keys:[{t:0,angle:-.1},{t:6,angle:.1}]};
  const next=await service.update('test',d.id,{revision:d.revision,shots:[{...shot,characterLayers:[layer]}]});
  assert.deepEqual(next.shots[0]?.characterLayers,[layer]);
  await assert.rejects(service.update('test',d.id,{revision:next.revision,shots:[{...shot,characterLayers:[{...layer,keys:[{t:9,x:4}]}]}]}),/超过镜头/);
  await assert.rejects(service.update('test',d.id,{revision:next.revision,shots:[{...shot,characterLayers:[{...layer,crop:{x:.8,y:0,w:.4,h:1}}]}]}),/裁切范围/);
  await assert.rejects(service.update('test',d.id,{revision:next.revision,shots:[{...shot,characterLayers:[{...layer,keys:[{t:0,code:'process.exit()'} as any]}]}]}),/动作参数/);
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

test('角色手绘强调和原生低增益动作音效可保存，非法音量与线条被拒绝',async()=>{
  const {service,d,shot}=await fixture();const layer={type:'line' as const,x:20,y:40,w:200,lineWidth:3,points:[[0,0],[200,0]],keys:[{t:0,progress:0},{t:2,progress:1}]};
  const sfx=[{kind:'paper' as const,time:2,gain:.06}];const next=await service.update('test',d.id,{revision:d.revision,shots:[{...shot,characterLayers:[layer]}],sfx});
  assert.deepEqual(next.shots[0]!.characterLayers,[layer]);assert.deepEqual(next.sfx,sfx);
  await assert.rejects(service.update('test',d.id,{revision:next.revision,sfx:[{...sfx[0]!,gain:.31}]}),/音效参数/);
  await assert.rejects(service.update('test',d.id,{revision:next.revision,shots:[{...shot,characterLayers:[{...layer,points:[[0,0],[Infinity,1]]}]}]}),/点位/);
});

test('手绘保存逐幕实际画布布局，拒绝侵入字幕区域',async()=>{
  const {service,d,shot}=await fixture();const drawingFrame={x:.07,y:.18,w:.86,h:.53};
  const next=await service.update('test',d.id,{revision:d.revision,shots:[{...shot,drawingFrame}]});
  assert.deepEqual(next.shots[0]!.drawingFrame,drawingFrame);
  await assert.rejects(service.update('test',d.id,{revision:next.revision,shots:[{...shot,drawingFrame:{x:0,y:.5,w:1,h:.5}}]}),/字幕区/);
});

test('已移除的原理科普不能再新建或切换为制作模板',async()=>{
  const {service,d}=await fixture();
  await assert.rejects(service.create('test',{title:'已取消',template:'science' as any}),/模板/);
  await assert.rejects(service.update('test',d.id,{revision:d.revision,template:'science' as any}),/模板/);
});
