import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {createCanvas} from '@napi-rs/canvas';
import {VideoWorkspaceService} from './video-workspace.js';
import {XILI_HANDDRAW_PRESET as preset} from './video-handdraw-preset.js';
import type {VideoDrawingAction,VideoDrawingStyle} from './video-types.js';

async function fixture(){
 const root=path.resolve('.tmp/video-handdraw-preset-tests',randomUUID());await fs.mkdir(root,{recursive:true});
 let manifest:any;
 const options={getProject:async()=>({path:root}),fonts:{hand:path.resolve('vendor/video/stickman/assets/fonts/NotoSans.ttf'),caption:path.resolve('vendor/video/stickman/assets/fonts/NotoSans.ttf')},render:async(input:any)=>{manifest=JSON.parse(await fs.readFile(input.manifestPath,'utf8'));return {videoPath:path.join(input.projectRoot,'preview.mp4'),coverPath:path.join(input.projectRoot,'cover.png'),subtitlePath:path.join(input.projectRoot,'subtitles.srt'),reportPath:path.join(input.projectRoot,'report.json'),fingerprint:'stub',cacheHit:false,duration:10};}};
 const service=new VideoWorkspaceService(options);let d=await service.create('test',{title:'共用手绘',template:'handdraw',targetSeconds:10});
 for(const [filename,size] of [['scene.png',32],['outline.png',32],['hand.png',600]] as const)d=await service.addAsset('test',d.id,{revision:d.revision,kind:'image',filename,bytes:createCanvas(size,size).toBuffer('image/png')});
 const [scene,outline,hand]=d.assets;
 const style:VideoDrawingStyle={preset:preset.id,layout:{paperGrain:false},hand:{assetId:hand!.id,nib:[...preset.hand.nib],wrist:[...preset.hand.wrist],scale:preset.hand.scale,forearmToEdge:false}};
 const action:VideoDrawingAction={id:'scene',assetId:scene!.id,outlineAssetId:outline!.id,start:0,end:5,sceneEnd:10,drawingFrame:{x:.1,y:.2,w:.8,h:.5},drawingParts:[{id:'all',polygon:[[0,0],[1,0],[1,1]]}]};
 d=await service.update('test',d.id,{revision:d.revision,shots:[{id:randomUUID(),narration:'核对共用设置',imagePrompt:'完整情境',seconds:10,imageAssetId:scene!.id,drawingParts:action.drawingParts}],drawingTool:'none'});
 return {root,service,options,d,style,action,manifest:()=>manifest};
}
function wav(){const rate=8000,samples=rate*10,b=Buffer.alloc(44+samples*2);b.write('RIFF');b.writeUInt32LE(b.length-8,4);b.write('WAVEfmt ',8);b.writeUInt32LE(16,16);b.writeUInt16LE(1,20);b.writeUInt16LE(1,22);b.writeUInt32LE(rate,24);b.writeUInt32LE(rate*2,28);b.writeUInt16LE(2,32);b.writeUInt16LE(16,34);b.write('data',36);b.writeUInt32LE(samples*2,40);return b;}

test('统一预设包含已确认的画幅、版式、速度与手部校准',()=>{
 assert.equal(preset.id,'xili-notes-v1');assert.deepEqual([preset.width,preset.height],[1600,900]);
 assert.deepEqual(preset.layout,{paperColor:'#fdfdfc',paperGrain:false,captionSize:34,captionBaseline:844,labelBottom:774});
 assert.deepEqual(preset.drawing,{speed:3,playbackRate:7});assert.deepEqual(preset.title,{size:52,x:112,baseline:116});assert.equal(preset.label.size,26);assert.deepEqual(preset.hand,{nib:[136,98],wrist:[465,520],scale:.28,forearmToEdge:true});
});
test('新建本人手绘自动登记项目素材，波形参考不替换旁白，图层和移位保存重开',async()=>{
 const f=await fixture();let d=await f.service.create('test',{title:'手绘笔记',template:'handdraw',handdrawPreset:'xili-notes-v1'});
 assert.equal(d.referenceAssetIds.length,3);assert.equal(d.assets.length,4);assert.ok(d.drawingStyle?.hand?.assetId);
 d=await f.service.addAsset('test',d.id,{revision:d.revision,kind:'audio',filename:'voice.wav',bytes:wav()});const voice=d.audioAssetId;
 d=await f.service.addAsset('test',d.id,{revision:d.revision,kind:'audio',filename:'reference.wav',bytes:wav(),reference:true});assert.equal(d.audioAssetId,voice);
 const action={...f.action,assetId:d.referenceAssetIds[0]!,outlineAssetId:undefined,settleFrame:{x:.02,y:.2,w:.4,h:.5},settleEnd:6};
 const overlays=[{id:'note',kind:'handwriting' as const,text:'先听再决定',start:6,drawEnd:8,end:10,frame:{x:.55,y:.2,w:.4,h:.2}},{id:'wave',kind:'waveform' as const,assetId:d.assets.at(-1)!.id,start:6,drawEnd:8,end:10,frame:{x:.55,y:.45,w:.4,h:.2}}];
 d=await f.service.update('test',d.id,{revision:d.revision,shots:[{id:randomUUID(),narration:'测试',imagePrompt:'手绘',seconds:10}],drawingActions:[action],drawingOverlays:overlays,captions:[{start:0,end:10,text:'测试'}]});
 const reopened=new VideoWorkspaceService(f.options);d=await reopened.get('test',d.id);assert.equal(d.drawingOverlays?.length,2);assert.deepEqual(d.drawingActions?.[0]?.settleFrame,action.settleFrame);
 await reopened.preview('test',d.id,d.revision);await reopened.idle();d=await reopened.get('test',d.id);assert.equal(d.error,undefined);
 assert.equal(f.manifest().overlays[1].path,d.assets.at(-1)!.path);assert.equal(f.manifest().overlays[1].assetId,undefined);assert.deepEqual(f.manifest().actions[0].settleFrame,action.settleFrame);
 await assert.rejects(reopened.update('test',d.id,{revision:d.revision,drawingActions:[{...action,settleEnd:4}]}),/主体移位/);
 await assert.rejects(reopened.update('test',d.id,{revision:d.revision,drawingOverlays:[{...overlays[0]!,end:11}]}),/手绘笔记/);
 await assert.rejects(reopened.update('test',d.id,{revision:d.revision,drawingOverlays:[{...overlays[0]!,start:4}]}),/持笔动作时间重叠/);
 d=await reopened.update('test',d.id,{revision:d.revision,template:'characters'});assert.equal(d.drawingOverlays,undefined);
});
test('保存重开后完整透传预设、登记手图、mask、倍率和标注格式，切模板清理',async()=>{
 const f=await fixture();let d=await f.service.addAsset('test',f.d.id,{revision:f.d.revision,kind:'audio',filename:'voice.wav',bytes:wav()});
 const action={...f.action,drawingSpeed:2,drawingPlaybackRate:6};
 d=await f.service.update('test',d.id,{revision:d.revision,drawingTool:'hand',drawingStyle:f.style,drawingActions:[action],drawingLabels:[{text:'标题',start:0,end:10,x:112/1600,y:116/900,size:52,color:'#303432',anchor:'ls',bold:false}],captions:[{start:0,end:10,text:'核对设置'}]});
 const reopened=new VideoWorkspaceService(f.options);d=await reopened.get('test',d.id);assert.deepEqual(d.drawingStyle,f.style);assert.deepEqual(d.drawingActions,[action]);
 await reopened.preview('test',d.id,d.revision);await reopened.idle();const after=await reopened.get('test',d.id);assert.equal(after.error,undefined);
 const m=f.manifest();assert.deepEqual([m.width,m.height],[1600,900]);assert.deepEqual(m.layout,preset.layout);assert.deepEqual(m.hand,{path:d.assets[2]!.path,nib:[136,98],wrist:[465,520],scale:.28,forearmToEdge:false});assert.equal(m.actions[0].outlineMask,d.assets[1]!.path);assert.equal(m.actions[0].drawingSpeed,2);assert.equal(m.actions[0].drawingPlaybackRate,6);assert.deepEqual([m.labels[0].x,m.labels[0].y,m.labels[0].anchor,m.labels[0].bold],[112,116,'ls',false]);
 d=await reopened.update('test',d.id,{revision:after.revision,drawingActions:[f.action]});await reopened.preview('test',d.id,d.revision);await reopened.idle();assert.equal(f.manifest().actions[0].drawingSpeed,3);assert.equal(f.manifest().actions[0].drawingPlaybackRate,7);
 d=await reopened.get('test',d.id);d=await reopened.update('test',d.id,{revision:d.revision,template:'characters'});assert.equal(d.drawingStyle,undefined);assert.equal(d.drawingActions,undefined);
});
test('拒绝外视频mask、尺寸不符、NaN、越界倍率和非法手部版式；旧默认保持',async()=>{
 const f=await fixture();const {service,d}=f;
 for(const action of [{...f.action,outlineAssetId:'foreign'},{...f.action,outlineAssetId:d.assets[2]!.id},...[0,4.1,NaN].map(drawingSpeed=>({...f.action,drawingSpeed})),...[0,8.1,NaN].map(drawingPlaybackRate=>({...f.action,drawingPlaybackRate}))])await assert.rejects(service.update('test',d.id,{revision:d.revision,drawingActions:[action]}));
 for(const style of [{...f.style,hand:{...f.style.hand!,scale:NaN}},{...f.style,hand:{...f.style.hand!,assetId:'foreign'}},{...f.style,layout:{paperGrain:'false'}},{...f.style,layout:{captionSize:NaN}}])await assert.rejects(service.update('test',d.id,{revision:d.revision,drawingStyle:style as VideoDrawingStyle}));
 let next=await service.addAsset('test',d.id,{revision:d.revision,kind:'audio',filename:'voice.wav',bytes:wav()});next=await service.update('test',d.id,{revision:next.revision,drawingActions:[{...f.action,outlineAssetId:undefined}],captions:[{start:0,end:10,text:'核对'}]});await service.preview('test',next.id,next.revision);await service.idle();assert.equal((await service.get('test',next.id)).error,undefined);const m=f.manifest();assert.deepEqual([m.width,m.height],[1280,720]);assert.equal(m.layout,undefined);assert.equal(m.actions[0].drawingSpeed,undefined);
});
test('统一手绘预设拒绝竖版选择，失败后保留原横版元数据',async()=>{
 const f=await fixture();
 await assert.rejects(f.service.update('test',f.d.id,{revision:f.d.revision,ratio:'9:16',drawingStyle:f.style}),/需要横版手绘模板/);
 let d=await f.service.get('test',f.d.id);assert.equal(d.ratio,'16:9');assert.equal(d.drawingStyle,undefined);
 d=await f.service.update('test',d.id,{revision:d.revision,drawingStyle:f.style});
 await assert.rejects(f.service.update('test',d.id,{revision:d.revision,ratio:'9:16'}),/需要横版手绘模板/);
 const reopened=await f.service.get('test',d.id);assert.equal(reopened.ratio,'16:9');assert.deepEqual(reopened.drawingStyle,f.style);
});
test('预设缺本人参考时明确提示；规划与生图使用同一IP风格',async()=>{
 const f=await fixture();let imagePrompt='',planPrompt='';
 const service=new VideoWorkspaceService({...f.options,sessions:{hasActiveWork:()=>false,image:async input=>{imagePrompt=input.prompt;assert.ok(input.referenceImagePaths?.every(p=>p.startsWith(f.root)));return {threadId:'test',turnId:'test',requestId:'test',value:{extension:'png',mimeType:'image/png',binary:createCanvas(32,32).toBuffer('image/png')}};},text:async input=>{if(input.prompt.startsWith('为一条')){planPrompt=input.prompt;return {threadId:'test',turnId:'test',requestId:'test',value:JSON.stringify({shots:[{narration:'核对',imagePrompt:'完整场景',drawingParts:f.action.drawingParts}]})};}return {threadId:'test',turnId:'test',requestId:'test',value:JSON.stringify({drawingParts:f.action.drawingParts})};}}});
 let d=await service.update('test',f.d.id,{revision:f.d.revision,drawingStyle:f.style});await service.images('test',d.id,d.revision,d.shots[0]!.id);await service.idle();d=await service.get('test',d.id);assert.match(d.error!,/导入本人 IP 参考/);assert.equal(imagePrompt,'');
 d=await service.update('test',d.id,{revision:d.revision,referenceAssetIds:[d.assets[0]!.id]});await service.images('test',d.id,d.revision,d.shots[0]!.id);await service.idle();d=await service.get('test',d.id);assert.equal(d.error,undefined);assert.match(imagePrompt,/琥珀色眼镜、格纹外套与白衬衫/);assert.doesNotMatch(imagePrompt,/自然彩色/);
 await service.plan('test',d.id,d.revision);await service.idle();assert.equal((await service.get('test',d.id)).error,undefined);assert.match(planPrompt,/琥珀色眼镜、格纹外套与白衬衫/);assert.doesNotMatch(planPrompt,/自然彩色/);
 assert.match(planPrompt,/字幕区域深色且干净时/);
 assert.match(planPrompt,/批注、箭头、框线与划线围绕当前事实生长/);
});

test('普通手绘读取共用规范，重排保留已确认的动作和批注',async()=>{
 const f=await fixture();let prompt='';
 const service=new VideoWorkspaceService({...f.options,sessions:{
  hasActiveWork:()=>false,image:async()=>{throw new Error('不需要生图');},
  text:async input=>{
   prompt=input.prompt;
   return {threadId:'test',turnId:'test',requestId:'test',value:JSON.stringify({
    shots:[{narration:f.d.shots[0]!.narration,imagePrompt:f.d.shots[0]!.imagePrompt,drawingParts:f.action.drawingParts}],
    drawingActions:[],drawingOverlays:[]
   })};
  }
 }});
 let d=await service.addAsset('test',f.d.id,{revision:f.d.revision,kind:'audio',filename:'voice.wav',bytes:wav()});
 const action={...f.action,settleFrame:{x:.02,y:.2,w:.4,h:.5},settleEnd:6};
 const overlay={id:'note',kind:'handwriting' as const,text:'先听再决定',size:38,start:6,drawEnd:8,end:10,frame:{x:.55,y:.2,w:.4,h:.2}};
 d=await service.update('test',d.id,{revision:d.revision,drawingActions:[action],drawingOverlays:[overlay],captions:[{start:0,end:10,text:'核对共用设置'}]});
 const voice=d.audioAssetId;
 d=await service.addAsset('test',d.id,{revision:d.revision,kind:'audio',filename:'music.wav',bytes:wav(),music:true});
 assert.equal(d.audioAssetId,voice);
 await service.plan('test',d.id,d.revision);await service.idle();
 d=await service.get('test',d.id);
 assert.equal(d.error,undefined);
 assert.match(prompt,/字幕区域深色且干净时/);
 assert.match(prompt,/已保存的动作和图层由项目保留/);
 assert.deepEqual(d.drawingActions,[action]);
 assert.deepEqual(d.drawingOverlays,[overlay]);
 assert.equal(d.audioAssetId,voice);
 await service.preview('test',d.id,d.revision);await service.idle();
 assert.deepEqual(f.manifest().music,{path:d.assets.at(-1)!.path,gain:.16});
 d=await service.get('test',d.id);
 d=await service.update('test',d.id,{revision:d.revision,music:null});
 assert.equal(d.music,undefined);
 assert.equal(d.audioAssetId,voice);
});
