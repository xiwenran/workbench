import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {prepareProject,buildTimeline,reviewChecks} from './pipeline.mjs';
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
