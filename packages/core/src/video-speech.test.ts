import test from 'node:test';
import assert from 'node:assert/strict';
import { splitVideoSpeech,synthesizeVideoSpeech } from './video-speech.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

test('字幕按语义句拆分，长句有界且完整保留文字',()=>{
  const text='把问题交给检索。找到资料，再组织回答！'+ '这是一段需要完整保留的中文解释，'.repeat(6);
  const parts=splitVideoSpeech(text);assert.equal(parts.join(''),text);assert.ok(parts.every(p=>[...p].length<=40));assert.equal(parts[0],'把问题交给检索。');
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
