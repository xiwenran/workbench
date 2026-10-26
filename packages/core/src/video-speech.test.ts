import test from 'node:test';
import assert from 'node:assert/strict';
import { splitVideoSpeech,splitVideoSpeechProfile,trimVideoSpeechPcm,videoSpeechCacheEngine,synthesizeVideoSpeech } from './video-speech.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash,randomUUID } from 'node:crypto';
import os from 'node:os';
import { XILI_HANDDRAW_PRESET } from './video-handdraw-preset.js';

test('字幕按语义句拆分，长句有界且完整保留文字',()=>{
  const text='把问题交给检索。找到资料，再组织回答！'+ '这是一段需要完整保留的中文解释，'.repeat(6);
  const parts=splitVideoSpeech(text);assert.equal(parts.join(''),text);assert.ok(parts.every(p=>[...p].length<=40));assert.equal(parts[0],'把问题交给检索。');
});

test('统一配音按语义标点拆短语；长且无停顿的文本要求重新拆句',()=>{
 const text='我给AI写过一份操作说明。用它处理文件，在自己的电脑上一直很顺。';
 const parts=splitVideoSpeechProfile(text);assert.deepEqual(parts,['我给AI写过一份操作说明。','用它处理文件，','在自己的电脑上一直很顺。']);assert.equal(parts.join(''),text);
 assert.throws(()=>splitVideoSpeechProfile('这是没有任何标点并且明显超过二十个字需要先重新整理的完整长段落'),/重新拆句/);
 assert.deepEqual(XILI_HANDDRAW_PRESET.speech,{macRate:240,windowsRate:1,sampleRate:24000,initialLeadSeconds:.12,phraseGapSeconds:.04,tailGuardSeconds:.07,headGuardSeconds:.06});
});

function samplePcm(){const pcm=Buffer.alloc(24000*2*1.2);for(let i=9600;i<16800;i++)pcm.writeInt16LE(Math.round(Math.sin(i*.2)*5000),i*2);return pcm;}
test('实际PCM能量边界裁切只移除多余首尾，保留头尾保护且不改变语音样本',()=>{
 const source=samplePcm(),result=trimVideoSpeechPcm(source);
 assert.equal(result.trim.sourceSamples,28800);assert.equal(result.trim.trimStartSamples,8160);assert.equal(result.trim.trimEndSamples,10320);assert.equal(result.pcm.length/2,10320);
 assert.deepEqual(result.pcm,source.subarray(8160*2,(28800-10320)*2));
 assert.throws(()=>trimVideoSpeechPcm(Buffer.alloc(48000)),/没有可辨识的语音能量/);
 const full=Buffer.alloc(4800);for(let i=0;i<2400;i++)full.writeInt16LE(400,i*2);assert.deepEqual(trimVideoSpeechPcm(full).pcm,full);
});

test('缓存隔离原默认与统一配音的语速及裁切版本',()=>{
 assert.equal(videoSpeechCacheEngine('darwin','test'),'darwin:test:Tingting:pcm-s16le-24000:v1');
 const profile=videoSpeechCacheEngine('darwin','test','xili-notes-v1');assert.notEqual(profile,videoSpeechCacheEngine('darwin','test'));assert.match(profile,/xili-notes-v1/);assert.match(profile,/head60-tail70-v1/);assert.match(profile,/"macRate":240/);assert.match(profile,/"windowsRate":1/);
});

test('字幕替换与分镜逐一对应；被拆多短语时明确拒绝',async()=>{
 const shots=[{id:randomUUID(),narration:'先准备工具。再处理资料。',imagePrompt:'资料'}];
 await assert.rejects(synthesizeVideoSpeech({projectRoot:'unused',shots,profile:'xili-notes-v1',captionOverrides:['完整字幕']}),/拆成多条语义短语/);
 await assert.rejects(synthesizeVideoSpeech({projectRoot:'unused',shots,profile:'xili-notes-v1',captionOverrides:[]}),/逐一对应/);
});

test('缓存PCM拼接按真实样本计时，统一配音字幕避开新增静默，旧默认无静默', {skip:!['darwin','win32'].includes(process.platform)},async()=>{
 const root=path.resolve('.tmp/video-speech-tests',randomUUID());await fs.mkdir(root,{recursive:true});
 const shots=['先准备工具。','再处理资料。'].map(narration=>({id:randomUUID(),narration,imagePrompt:'资料'})),trimmed=trimVideoSpeechPcm(samplePcm()),pcm=trimmed.pcm;
 const hash=(b:string|Buffer)=>createHash('sha256').update(b).digest('hex');
 for(const profile of [undefined,'xili-notes-v1'] as const){const engine=videoSpeechCacheEngine(process.platform,os.release(),profile);for(const shot of shots){const directory=path.join(root,'speech/cache',hash(JSON.stringify([engine,shot.narration])));await fs.mkdir(directory,{recursive:true});await fs.writeFile(path.join(directory,'voice.pcm'),pcm);await fs.writeFile(path.join(directory,'receipt.json'),JSON.stringify({engine,sha256:hash(pcm),...(profile?{trim:trimmed.trim}:{})}));}}
 const result=await synthesizeVideoSpeech({projectRoot:root,shots,profile:'xili-notes-v1',captionOverrides:['工具就绪','处理资料']});
 assert.deepEqual(result.captions,[{start:.12,end:.55,text:'工具就绪'},{start:.59,end:1.02,text:'处理资料'}]);assert.deepEqual(result.shotSeconds,[.59,.47]);assert.equal(result.duration,1.06);
 const audio=await fs.readFile(result.audioPath);assert.equal((audio.length-44)/48000,result.duration);assert.ok(audio.subarray(44,44+5760).every(n=>n===0));
 const alignment=JSON.parse(await fs.readFile(result.alignmentPath,'utf8'));assert.ok(alignment.observations.every((o:any)=>o.cacheHit&&o.trim.version==='rms10ms-head60-tail70-v1'));assert.equal(alignment.macRate,240);assert.equal(alignment.phraseGapSeconds,.04);
 const legacy=await synthesizeVideoSpeech({projectRoot:root,shots});assert.equal(legacy.captions[0]!.start,0);assert.equal(legacy.captions.at(-1)!.end,legacy.duration);assert.deepEqual(legacy.shotSeconds,[.43,.43]);
});

test('系统配音真实生成PCM时间戳，相同稿件复用缓存', {skip:process.env.VIDEO_LIVE_SPEECH!=='1'?'显式启用本机配音实测':false},async()=>{
  const root=path.resolve('.tmp/video-20261023/runtime/speech',randomUUID());await fs.mkdir(root,{recursive:true});
  const shots=[{id:randomUUID(),narration:'先检索资料，再组织回答。',imagePrompt:'资料流向回答'}];
  const first=await synthesizeVideoSpeech({projectRoot:root,shots}),second=await synthesizeVideoSpeech({projectRoot:root,shots});
  const a=await fs.readFile(first.audioPath),b=await fs.readFile(second.audioPath);
  assert.deepEqual(a,b);assert.equal(a.toString('ascii',0,4),'RIFF');
  assert.equal((a.length-44)/48000,first.duration);assert.equal(first.captions.at(-1)!.end,first.duration);assert.equal(first.shotSeconds[0],first.duration);
  const report=JSON.parse(await fs.readFile(path.join(path.dirname(second.audioPath),'alignment.json'),'utf8'));assert.ok(report.observations.every((o:any)=>o.cacheHit));
});
