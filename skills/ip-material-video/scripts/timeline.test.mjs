import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {compileTimeline,validateTimeline} from './timeline.mjs';
const sha=b=>createHash('sha256').update(b).digest('hex');
function fixture(){
 const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'timeline-contract-')));
 execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','anullsrc=r=32000:cl=mono','-t','1.2','-c:a','pcm_s16le',path.join(root,'voice.wav')]);
 fs.writeFileSync(path.join(root,'words.json'),JSON.stringify([{text:'你好',start:.1,end:.4},{text:'世界',start:.7,end:.9}]));
 const t={version:1,kind:'ip-material-timeline',title:'合成测试数据',frame:{width:1920,height:1080,fps:30},durationFrames:36,audio:{path:'voice.wav',startFrame:0,sha256:sha(fs.readFileSync(path.join(root,'voice.wav'))),wordsPath:'words.json',wordsSha256:sha(fs.readFileSync(path.join(root,'words.json')))},assets:{},captions:[],shots:[{id:'a',startFrame:0,endFrame:18,purpose:'建立对象',voiceText:'你好',referenceIds:['test-fixture'],implementation:'opening',layers:[{id:'title',role:'title',text:'合成测试'}]},{id:'b',startFrame:18,endFrame:36,purpose:'承接对象',voiceText:'世界',referenceIds:['test-fixture'],implementation:'three',layers:[{id:'title',role:'title',text:'测试数据'}]}]};
 const source=path.join(root,'timeline.json');const write=()=>fs.writeFileSync(source,JSON.stringify(t));write();return{root,t,source,write};
}
test('同源生成分镜、执行清单和可再次编译的时间轴',()=>{
 const f=fixture(),out=path.join(f.root,'derived'),r=compileTimeline(f.source,out);assert.equal(r.frames,36);
 const t=JSON.parse(fs.readFileSync(path.join(out,'timeline.json')));assert.deepEqual(t.shots[0].voiceRange,{firstUnit:'w1',lastUnit:'w1'});
 const p=JSON.parse(fs.readFileSync(path.join(out,'project.json')));assert.equal(p.scenes[1].start,.6);
 assert.match(fs.readFileSync(path.join(out,'storyboard.md'),'utf8'),/你好/);assert.ok(fs.existsSync(path.join(out,'preview.html')));
 assert.equal(compileTimeline(path.join(out,'timeline.json'),path.join(f.root,'again')).frames,36);
 assert.throws(()=>compileTimeline(f.source,out),/已存在/);
});
test('拒绝内容正确但镜头时点跑到真实旁白前面的清单',()=>{
 const f=fixture();f.t.shots[0].endFrame=6;f.t.shots[1].startFrame=6;f.write();
 assert.throws(()=>compileTimeline(f.source,path.join(f.root,'bad')),/超出真实词时序/);assert.equal(fs.existsSync(path.join(f.root,'bad')),false);
});
test('输入摘要、真实文稿、总帧数变化均在写出前被发现',()=>{
 for(const mutation of [f=>fs.appendFileSync(path.join(f.root,'voice.wav'),'x'),f=>f.t.shots[0].voiceText='改稿',f=>{f.t.durationFrames=37;f.t.shots[1].endFrame=37;}]){
  const f=fixture();mutation(f);f.write();assert.throws(()=>compileTimeline(f.source,path.join(f.root,'bad')));assert.equal(fs.existsSync(path.join(f.root,'bad')),false);
 }
});
test('跨镜主画面原句需要每一镜都承担显示，不能整条字幕消失',()=>{
 const f=fixture();f.t.shots[0].layers[0].text='你好世界';f.t.captions=[{startFrame:0,endFrame:36,text:'你好世界',role:'primary'}];assert.throws(()=>validateTimeline(f.t),/分工不符/);
});
test('时间空洞、重复目标、越界关键帧和未知实现明确失败',()=>{
 for(const mutation of [t=>t.shots[1].startFrame=19,t=>t.shots[0].layers.push(t.shots[0].layers[0]),t=>t.shots[0].implementation='missing',t=>t.shots[0].animations=[{target:'title',property:'x',keyframes:[{frame:19,value:1}]}]]){
  const f=fixture();mutation(f.t);assert.throws(()=>validateTimeline(f.t));
 }
});

test('非整帧旁白保留真实秒数，不为凑整数帧补静音',()=>{
 const f=fixture();execFileSync('ffmpeg',['-v','error','-y','-f','lavfi','-i','anullsrc=r=32000:cl=mono','-t','1.211','-c:a','pcm_s16le',path.join(f.root,'voice.wav')]);
 f.t.audio.sha256=sha(fs.readFileSync(path.join(f.root,'voice.wav')));f.t.durationFrames=37;f.t.shots[1].endFrame=37;f.write();const out=path.join(f.root,'precise');compileTimeline(f.source,out);
 const p=JSON.parse(fs.readFileSync(path.join(out,'project.json')));assert.equal(p.duration,1.211);assert.equal(p.scenes.at(-1).end,1.211);assert.ok(p.scenes.every(s=>/^[a-f0-9]{64}$/.test(s.fingerprint)));
});
