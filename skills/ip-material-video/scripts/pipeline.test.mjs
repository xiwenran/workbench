import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {prepareProject,buildTimeline,reviewChecks,prepareSample,reviewProject,createReferenceShot} from './pipeline.mjs';
import {compileTimeline} from './timeline.mjs';
import {designDifferences,visualFramePlan,visualReviewHtml,generateVisualReview} from './visual-review.mjs';
const sha=p=>createHash('sha256').update(fs.readFileSync(p)).digest('hex');
function input(){
 const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'pipeline-contract-')));
 execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','sine=frequency=300:sample_rate=32000','-t','1.2','-c:a','pcm_s16le',path.join(root,'voice.wav')]);
 fs.copyFileSync(path.join(root,'voice.wav'),path.join(root,'music.wav'));
 fs.writeFileSync(path.join(root,'words.json'),JSON.stringify([{text:'测试',start:.1,end:.8}]));
 const t={version:1,kind:'ip-material-timeline',title:'合成测试数据',frame:{width:1920,height:1080,fps:30},durationFrames:36,audio:{path:'voice.wav',sha256:sha(path.join(root,'voice.wav')),wordsPath:'words.json',wordsSha256:sha(path.join(root,'words.json')),startFrame:0},assets:{},captions:[],shots:[{id:'one',startFrame:0,endFrame:36,voiceText:'测试',purpose:'合成测试',referenceIds:['fixture'],implementation:'opening',layers:[{id:'t',role:'title',text:'测试'}]}],music:{path:'music.wav',sha256:sha(path.join(root,'music.wav')),gain:.1,cues:[{path:'music.wav',sha256:sha(path.join(root,'music.wav')),startFrame:0,endFrame:24,sourceStart:0,gain:.3,fadeOutFrames:6},{path:'music.wav',sha256:sha(path.join(root,'music.wav')),startFrame:12,endFrame:36,sourceStart:0,gain:.3,fadeInFrames:6}]}};
 const file=path.join(root,'timeline.json');fs.writeFileSync(file,JSON.stringify(t));return{root,file,t};
}
test('完整工程归档声音、实际计时与分段配乐，移走后仍能重新编译',()=>{
 const f=input(),out=path.join(f.root,'complete');prepareProject(f.file,out);
 const moved=path.join(f.root,'moved');fs.renameSync(out,moved);
 const receipt=compileTimeline(path.join(moved,'timeline.json'),path.join(f.root,'rebuilt'));assert.equal(receipt.frames,36);
 const music=path.join(f.root,'rebuilt/music.wav');assert.ok(fs.statSync(music).size<80000);assert.equal(sha(music),sha(path.join(moved,'input/music.wav')));
 assert.ok(fs.existsSync(path.join(moved,'input/input-index.json')));assert.ok(fs.existsSync(path.join(moved,'generated/music-inputs/0.wav')));
});
test('共用风格与字体随正式工程归档，移走后复编仍指向相同字体',()=>{
 const f=input();fs.writeFileSync(path.join(f.root,'font.ttf'),'font-path-fixture');
 f.t.stylePreset='handdraw';f.t.fonts=[{family:'Video WenKai',weight:400,path:'font.ttf',sha256:sha(path.join(f.root,'font.ttf'))}];
 f.t.shots[0].implementation='difference';fs.writeFileSync(f.file,JSON.stringify(f.t));
 const out=path.join(f.root,'complete'),moved=path.join(f.root,'moved');prepareProject(f.file,out);fs.renameSync(out,moved);
 const t=JSON.parse(fs.readFileSync(path.join(moved,'timeline.json')));assert.equal(t.shots[0].stylePreset,'handdraw');assert.equal(sha(path.join(moved,t.fonts[0].path)),t.fonts[0].sha256);
 const next=path.join(f.root,'again');prepareProject(path.join(moved,'timeline.json'),next);
 const t2=JSON.parse(fs.readFileSync(path.join(next,'timeline.json')));assert.equal(sha(path.join(next,t2.fonts[0].path)),t.fonts[0].sha256);
 const selection=prepareSample(path.join(moved,'timeline.json'),path.join(f.root,'sample'),{fromShot:'one',toShot:'one'});prepareProject(selection.file,path.join(f.root,'sample-project'));
 fs.writeFileSync(path.join(moved,t.fonts[0].path),'changed');assert.throws(()=>compileTimeline(path.join(moved,'timeline.json'),path.join(f.root,'bad')),/输入摘要已变化/);
});
test('手绘字体缺失或非法风格在写出前报告',()=>{
 for(const preset of ['handdraw','unknown']){const f=input();f.t.stylePreset=preset;f.t.shots[0].implementation='difference';fs.writeFileSync(f.file,JSON.stringify(f.t));assert.throws(()=>prepareProject(f.file,path.join(f.root,'bad')),/字体|风格/);assert.equal(fs.existsSync(path.join(f.root,'bad')),false);}
});
test('分段配乐真实长度不够时明确失败，不生成假的完整工程',()=>{
 const f=input();f.t.music.cues[1].sourceStart=1;fs.writeFileSync(f.file,JSON.stringify(f.t));assert.throws(()=>prepareProject(f.file,path.join(f.root,'bad')),/配乐分段超过/);
});
test('下游失败保留已完成阶段并停止，不返回完成状态',async()=>{
 const f=input(),out=path.join(f.root,'failure');let calls=0;
 await assert.rejects(buildTimeline(f.file,out,{run:async()=>{if(++calls===2)throw Error('模拟兼容步骤失败');}}),/模拟兼容/);
 const r=JSON.parse(fs.readFileSync(path.join(out,'receipt.json')));assert.equal(r.status,'failed');assert.deepEqual(r.completedStages,['web']);assert.equal(calls,2);
});

test('非整帧音轨的末尾检查帧对应真实编码末帧，保留请求与实际帧号',()=>{
 const t={shots:[{id:'last',startFrame:500,endFrame:611,referenceIds:['fixture']}]};
 const r=reviewChecks(t,610)[0];assert.equal(r.frames.at(-1).requestedFrame,610);assert.equal(r.frames.at(-1).encodedFrame,609);assert.equal(r.frames.at(-1).path,'frames/last-609.png');assert.throws(()=>reviewChecks(t,NaN),/实际帧数/);
});

test('独立设计中的重点字色、字号及动作丢失时逐项报告，不自动判质量通过',()=>{
 const expected={shots:[{id:'one',layers:[{id:'a',text:'换个对话',color:'#48a9ff',fontPx:100},{id:'b',text:'又得重说？'}],events:[{kind:'highlight',target:'a'}]}]};
 const actual={shots:[{id:'one',layers:[{id:'a',text:'换个对话',color:'#ffffff',fontPx:80}],events:[]}]};
 const issues=designDifferences(expected,actual);assert.ok(issues.some(i=>i.field==='color'));assert.ok(issues.some(i=>i.field==='fontPx'));assert.ok(issues.some(i=>i.kind==='missing-layer'));assert.ok(issues.some(i=>i.kind==='missing-action'));
});

test('动作时点和动画关键帧进入真实抽帧计划，转场保留前后镜头',()=>{
 const t={frame:{fps:30},shots:[{id:'a',startFrame:0,endFrame:90,referenceIds:['R01'],layers:[{id:'word',enter:.3,enterDuration:.2}],events:[{kind:'enter',startFrame:0,endFrame:14},{kind:'highlight',startFrame:40,endFrame:50}],animations:[{keyframes:[{frame:20},{frame:60}]}],transitionOut:{type:'wipe',durationFrames:10}},{id:'b',startFrame:90,endFrame:151,referenceIds:['R02'],layers:[]}]};
 const [a,b]=visualFramePlan(t,150);assert.ok(a.checkFrames.includes(39));assert.ok(a.checkFrames.includes(45));assert.ok(a.checkFrames.includes(60));assert.equal(a.transition.startFrame,72);assert.equal(a.transition.endFrame,124);assert.equal(b.frames.at(-1).encodedFrame,149);assert.equal(b.visual,'未验证');
 assert.ok(a.checkFrames.includes(9));assert.ok(a.checkFrames.includes(12));assert.equal(a.motion.entryEndsAfterSeconds,.5);assert.equal(b.motion.entryEndsAfterSeconds,null);
 const html=visualReviewHtml({fps:30,shots:[{...a,purpose:'<script>bad()</script>',voiceText:'"测试"'}],references:[],designDifferences:[],missingReferenceIds:['R01'],videoSha256:'x'},'../video.mp4');assert.ok(html.includes('&lt;script&gt;'));assert.ok(!html.includes('<script>bad()'));assert.ok(html.includes('缺少实际参考配对'));
});

test('自定义画面、独立设计与选定参考归档后仍能在移动的工程里定位',()=>{
 const f=input();fs.writeFileSync(path.join(f.root,'scene.html'),'<canvas id="stage"></canvas>');fs.writeFileSync(path.join(f.root,'design.json'),JSON.stringify({shots:f.t.shots}));fs.writeFileSync(path.join(f.root,'reference.png'),'reference fixture');
 fs.writeFileSync(path.join(f.root,'reference-index.json'),JSON.stringify({cues:[{referenceId:'fixture',frame:'reference.png',frameSha256:sha(path.join(f.root,'reference.png'))}]}));
 fs.writeFileSync(path.join(f.root,'fixture.ttf'),'font fixture');
 f.t.compositionPath='scene.html';f.t.visualReview={designPath:'design.json',referenceIndexPath:'reference-index.json',fonts:[{family:'Fixture',path:'fixture.ttf',sha256:sha(path.join(f.root,'fixture.ttf'))}]};fs.writeFileSync(f.file,JSON.stringify(f.t));
 const out=path.join(f.root,'complete'),moved=path.join(f.root,'moved');prepareProject(f.file,out);fs.renameSync(out,moved);const t=JSON.parse(fs.readFileSync(path.join(moved,'timeline.json')));
 assert.equal(fs.readFileSync(path.join(moved,'generated/compositions.html'),'utf8'),'<canvas id="stage"></canvas>');assert.equal(sha(path.join(moved,t.compositionPath)),t.compositionSha256);assert.ok(fs.existsSync(path.join(moved,t.visualReview.designPath)));const index=JSON.parse(fs.readFileSync(path.join(moved,t.visualReview.referenceIndexPath)));assert.ok(fs.existsSync(path.resolve(path.dirname(path.join(moved,t.visualReview.referenceIndexPath)),index.cues[0].frame)));
 assert.equal(sha(path.join(moved,t.visualReview.fonts[0].path)),t.visualReview.fonts[0].sha256);prepareProject(path.join(moved,'timeline.json'),path.join(f.root,'rearchived'));
});

test('实际编码视频生成动作帧、转场短片与配对总览，保持等待审看',()=>{
 const f=input();f.t.shots=[{...f.t.shots[0],id:'a',endFrame:18,transitionOut:{type:'wipe',durationFrames:6}},{...f.t.shots[0],id:'b',startFrame:18}];fs.writeFileSync(f.file,JSON.stringify(f.t));
 const video=path.join(f.root,'video.mp4');execFileSync('ffmpeg',['-nostdin','-v','error','-f','lavfi','-i','color=c=black:s=1920x1080:r=30','-t','1.2','-c:v','libx264','-preset','ultrafast','-pix_fmt','yuv420p',video],{timeout:30000});
 const out=path.join(f.root,'review'),r=generateVisualReview({timelineFile:f.file,videoPath:video,output:out});assert.equal(r.status,'awaiting_review');assert.equal(r.videoSha256,sha(video));assert.equal(r.fullWatching,'未验证');assert.equal(r.userApproval,'未确认');assert.ok(fs.statSync(path.join(out,r.shots[0].transition.path)).size>0);assert.ok(fs.existsSync(path.join(out,r.shots[0].frames[0].path)));assert.ok(fs.existsSync(path.join(out,'index.html')));
});

function canvasProbe(){
 const calls=[],stack=[],ctx={globalAlpha:1,font:'',fillStyle:'',save(){stack.push({globalAlpha:this.globalAlpha,font:this.font,fillStyle:this.fillStyle});},restore(){Object.assign(this,stack.pop());},measureText(text){return{width:String(text).length*parseFloat(this.font.split(' ')[1])*.55};},fillText(text,x,y){calls.push({kind:'text',text,font:this.font,color:this.fillStyle,alpha:this.globalAlpha,x,y});},createLinearGradient(x,y,endX,endY){return{kind:'gradient',x,y,endX,endY,addColorStop(){}};},createRadialGradient(){return{addColorStop(){}};},roundRect(){calls.push({kind:'panel'});}};
 for(const name of ['beginPath','fill','stroke','rect','clip','translate','rotate','scale','transform','fillRect','moveTo','lineTo','drawImage'])ctx[name]=()=>{};
 return{ctx,calls};
}
test('共用字体、真实字重与局部渐变坐标统一，普通文字强调实际改变字色',()=>{
 const {ctx,calls}=canvasProbe(),s={id:'shared',implementation:'typography',theme:'dark',startFrame:0,endFrame:90,layers:[{id:'word',role:'title',text:'可核对',fontPx:100,fontWeight:500}],events:[{kind:'highlight',target:'word',startFrame:30,endFrame:45}]};
 IPSceneLibrary.render(ctx,s,15);const first=calls.filter(c=>c.kind==='text').at(-1);assert.match(first.font,/500 100px "PingFang SC"/);
 IPSceneLibrary.render(ctx,s,60);const emphasized=calls.filter(c=>c.kind==='text').at(-1);assert.equal(emphasized.color.kind,'gradient');assert.equal(emphasized.color.x,0);assert.equal(emphasized.color.endX,1640);
 assert.throws(()=>IPSceneLibrary.render(ctx,{...s,layers:[{...s.layers[0],fontFamily:'unverified-substitution'}]},60),/shared reference style/);
});
test('独立入场覆盖通用入场，流程文字直接排版，正文与标签保持不同强调层级',()=>{
 const {ctx,calls}=canvasProbe(),s={id:'timing',implementation:'journey',theme:'light',startFrame:0,endFrame:120,layers:[{id:'a',role:'item',text:'候选'},{id:'b',role:'item',text:'确认'}],events:[{kind:'enter',startFrame:0,endFrame:10},{kind:'enter',target:'b',startFrame:60,endFrame:75}]};
 IPSceneLibrary.render(ctx,s,30);assert.equal(calls.find(c=>c.text==='确认').alpha,0);assert.equal(calls.filter(c=>c.kind==='panel').length,0);
 const p=canvasProbe();IPSceneLibrary.render(p.ctx,{id:'compare',implementation:'difference',theme:'dark',startFrame:0,endFrame:120,layers:[{id:'la',role:'label',text:'名字'},{id:'lb',role:'label',text:'需要'},{id:'a',role:'item',text:'App'},{id:'b',role:'item',text:'材料'}]},60);assert.equal(p.calls.find(c=>c.text==='材料').color,'#f5f5f7');assert.equal(p.calls.find(c=>c.text==='需要').color.kind,'gradient');
});

test('连续样段按完整镜头截取原声音，平移真实词时序、动作、字幕，保留内部转场与混音',()=>{
 const f=input(),words=[{text:'甲',start:.1,end:.3},{text:'乙',start:.5,end:.7},{text:'丙',start:.9,end:1.1}];
 fs.writeFileSync(path.join(f.root,'words.json'),JSON.stringify(words));f.t.audio.wordsSha256=sha(path.join(f.root,'words.json'));
 f.t.shots=['a','b','c'].map((id,i)=>({...f.t.shots[0],id,startFrame:i*12,endFrame:(i+1)*12,voiceText:words[i].text,events:[{id:'in',kind:'enter',startFrame:i*12,endFrame:i*12+3}],transitionOut:{type:i===1?'wipe':'cut',durationFrames:i===1?4:0}}));
 f.t.shots[1].reviewStates=[{id:'read',frame:20,referenceId:'fixture',referenceSeconds:.6}];
 f.t.captions=[{startFrame:16,endFrame:21,text:'乙',role:'caption'}];fs.writeFileSync(f.file,JSON.stringify(f.t));
 const digest=sha(path.join(f.root,'voice.wav')),s=prepareSample(f.file,path.join(f.root,'sample'),{fromShot:'b',toShot:'c'}),t=JSON.parse(fs.readFileSync(s.file));
 assert.equal(t.durationFrames,24);assert.deepEqual(t.shots.map(s=>s.id),['b','c']);assert.equal(t.shots[0].events[0].startFrame,0);assert.equal(t.shots[0].reviewStates[0].frame,8);assert.equal(t.shots[0].transitionOut.type,'wipe');assert.equal(t.shots[1].transitionOut.type,'cut');assert.equal(t.captions[0].startFrame,4);
 const actual=JSON.parse(fs.readFileSync(t.audio.wordsPath));assert.deepEqual(actual.map(w=>w.start),[.1,.5]);assert.equal(sha(path.join(f.root,'voice.wav')),digest);assert.equal(t.sample.sourceAudioSha256,digest);assert.equal(t.music.cues,undefined);assert.equal(compileTimeline(s.file,path.join(f.root,'sample-compiled')).frames,24);
 const expected=path.join(f.root,'expected.wav');execFileSync('ffmpeg',['-nostdin','-v','error','-i',path.join(f.root,'voice.wav'),'-af','atrim=start=0.4:end=1.2,asetpts=PTS-STARTPTS','-c:a','pcm_s16le',expected]);assert.equal(sha(t.audio.path),sha(expected));
});
test('样段边界切开实际词时明确拒绝，反向范围也不导出',()=>{
 const f=input();f.t.shots=[{...f.t.shots[0],id:'a',endFrame:12,voiceText:'甲'},{...f.t.shots[0],id:'b',startFrame:12,voiceText:'乙'}];
 fs.writeFileSync(path.join(f.root,'words.json'),JSON.stringify([{text:'甲',start:.1,end:.3},{text:'乙',start:.39,end:1}]));f.t.audio.wordsSha256=sha(path.join(f.root,'words.json'));fs.writeFileSync(f.file,JSON.stringify(f.t));
 assert.throws(()=>prepareSample(f.file,path.join(f.root,'cut'),{fromShot:'b',toShot:'b'}),/切开实际词/);
 assert.throws(()=>prepareSample(f.file,path.join(f.root,'reverse'),{fromShot:'b',toShot:'a'}),/顺序正确/);
});
test('延迟进入、退出与语义状态都进入实际抽帧计划，同一帧合并',()=>{
 const t={frame:{fps:30},shots:[{id:'a',startFrame:0,endFrame:90,referenceIds:['R01'],layers:[],events:[{kind:'enter',startFrame:20,endFrame:40},{kind:'exit',startFrame:70,endFrame:80}],reviewStates:[{id:'read',frame:40,referenceId:'R01',referenceSeconds:1.2}]}]};
 const s=visualFramePlan(t,90)[0];for(const frame of [19,30,40,69,75,80])assert.ok(s.checkFrames.includes(frame));assert.equal(s.frames.filter(f=>f.requestedFrame===40).length,1);
 t.shots[0].reviewStates[0].frame=90;assert.throws(()=>visualFramePlan(t,90),/语义检查状态/);
});
test('母版绑定真实源实现与参考，工程移动后可重归档，旧摘要明确拒绝',()=>{
 const f=input(),s=createReferenceShot('opening');s.id='one';s.endFrame=36;s.voiceText='测试';s.reviewStates=s.reviewStates.filter(v=>v.frame<36);f.t.shots=[s];fs.writeFileSync(f.file,JSON.stringify(f.t));
 const p=prepareProject(f.file,path.join(f.root,'bound')),t=JSON.parse(fs.readFileSync(path.join(p.out,'timeline.json')));assert.equal(t.shots[0].referenceBinding.templateId,'opening');const idx=JSON.parse(fs.readFileSync(path.join(p.out,t.visualReview.referenceIndexPath)));assert.equal(idx.cues[0].referenceId,'N01');assert.ok(fs.statSync(path.resolve(p.out,'input/references',idx.cues[0].clip)).size>0);
 prepareProject(path.join(p.out,'timeline.json'),path.join(f.root,'moved'));s.referenceBinding.implementationSha256='0'.repeat(64);fs.writeFileSync(f.file,JSON.stringify(f.t));assert.throws(()=>prepareProject(f.file,path.join(f.root,'stale')),/母版绑定/);assert.throws(()=>createReferenceShot('states'),/没有已绑定/);
});
test('既有成片恢复同阶段截图配对，保留原失败回执且校验视频身份',()=>{
 const f=input(),out=path.join(f.root,'complete');fs.mkdirSync(path.join(out,'output'),{recursive:true});
 const video=path.join(out,'output/video.mp4');execFileSync('ffmpeg',['-nostdin','-v','error','-f','lavfi','-i','color=c=blue:s=1920x1080:r=30','-t','1.2','-c:v','libx264','-preset','ultrafast','-pix_fmt','yuv420p',video]);
 fs.writeFileSync(path.join(out,'output/receipt.json'),JSON.stringify({status:'rendered',decode:'passed',videoSha256:sha(video)}));fs.writeFileSync(path.join(out,'receipt.json'),JSON.stringify({status:'exported_review_failed',error:'保留原失败'}));const failureSha=sha(path.join(out,'receipt.json'));
 fs.writeFileSync(path.join(f.root,'refs.json'),JSON.stringify({cues:[{referenceId:'fixture',clip:video,clipSha256:sha(video),start:10,end:11.2,clipStart:0}]}));f.t.visualReview={referenceIndexPath:path.join(f.root,'refs.json')};f.t.shots[0].reviewStates=[{id:'read',frame:18,referenceId:'fixture',referenceSeconds:10.6}];fs.writeFileSync(path.join(out,'timeline.json'),JSON.stringify(f.t));
 const review=path.join(f.root,'recovered'),r=reviewProject(out,review),data=JSON.parse(fs.readFileSync(path.join(review,'review.json')));assert.equal(r.rerendered,false);assert.equal(r.status,'exported_review_pending');assert.equal(sha(path.join(out,'receipt.json')),failureSha);assert.equal(data.shots[0].statePairs[0].status,'awaiting_review');assert.ok(fs.existsSync(path.join(review,data.shots[0].statePairs[0].reference)));assert.equal(data.userApproval,'未确认');
 fs.appendFileSync(video,'changed');assert.throws(()=>reviewProject(out,path.join(f.root,'bad-recovery')),/摘要不符/);
});
test('实际视频已导出而后续审阅失败时，保留视频身份及独立失败状态',async()=>{
 const f=input(),out=path.join(f.root,'exported');f.t.shots[0].reviewStates=[{id:'bad',frame:100,referenceId:'fixture',referenceSeconds:0}];fs.writeFileSync(f.file,JSON.stringify(f.t));
 await assert.rejects(buildTimeline(f.file,out,{run:async args=>{
  if(args[0]!=='render')return;const final=args[args.indexOf('--out')+1];fs.mkdirSync(path.join(final,'frames'),{recursive:true});const video=path.join(final,'video.mp4');execFileSync('ffmpeg',['-nostdin','-v','error','-f','lavfi','-i','color=c=black:s=1920x1080:r=30','-t','1.2','-c:v','libx264','-preset','ultrafast','-pix_fmt','yuv420p',video]);fs.writeFileSync(path.join(final,'frames/01.png'),'cover fixture');fs.writeFileSync(path.join(final,'receipt.json'),JSON.stringify({status:'rendered',decode:'passed',videoSha256:sha(video)}));
 }}),/语义检查状态/);
 const r=JSON.parse(fs.readFileSync(path.join(out,'receipt.json')));assert.equal(r.status,'exported_review_failed');assert.equal(r.videoSha256,sha(path.join(out,'output/video.mp4')));assert.deepEqual(r.completedStages,['web','compatible','validate','video']);
});
test('绑定页面母版实际执行原比例图像与进入动作，大字母版保留独立强调层级',()=>{
 const s=createReferenceShot('appfan'),p=canvasProbe(),draws=[];p.ctx.drawImage=(...args)=>draws.push({alpha:p.ctx.globalAlpha,args});const image={width:300,height:650},assets={current_left:image,current_right:image,current_main:image};
 IPSceneLibrary.render(p.ctx,s,0,assets);assert.ok(draws.every(d=>d.alpha===0));draws.length=0;IPSceneLibrary.render(p.ctx,s,30,assets);assert.equal(draws.length,3);assert.ok(draws.every(d=>d.alpha===1));for(const d of draws)assert.ok(Math.abs(d.args[8]/d.args[7]-650/300)<1e-9);assert.ok(draws.at(-1).args[7]>draws[0].args[7]);
 const title=createReferenceShot('opening'),q=canvasProbe();IPSceneLibrary.render(q.ctx,title,60);const text=q.calls.filter(c=>c.kind==='text');assert.equal(text.length,2);assert.match(text[0].font,/600 146px/);assert.equal(text[1].color.kind,'gradient');assert.equal(text[1].color.endX,850);
});
