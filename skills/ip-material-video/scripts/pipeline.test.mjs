import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {prepareProject,buildTimeline,reviewChecks} from './pipeline.mjs';
import {compileTimeline} from './timeline.mjs';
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
