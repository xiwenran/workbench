import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';

const root=path.resolve(import.meta.dirname,'..');
const ffmpeg=process.env.FFMPEG||'ffmpeg';
const ffprobe=process.env.FFPROBE||'ffprobe';
const env={...process.env,FFMPEG:ffmpeg,FFPROBE:ffprobe};
const run=(exe,args)=>{const result=spawnSync(exe,args,{env,encoding:'utf8'});assert.equal(result.status,0,result.stderr);return result.stdout;};

test('native SFX, music and styles render through trusted worker without changing narration rate',()=>{
  const dir=path.join(root,'.tmp/video-replication-20261025/characters',`test-${randomUUID()}`);fs.mkdirSync(path.join(dir,'out'),{recursive:true});
  run(ffmpeg,['-v','error','-f','lavfi','-i','sine=frequency=220:duration=2','-c:a','pcm_s16le',path.join(dir,'voice.wav')]);
  const manifest={version:1,style:'B1',width:640,height:360,fps:12,voice:{path:'voice.wav',lead:.1,tail:.1},font:path.join(root,'vendor/video/fonts/LXGWWenKai-Regular.ttf'),captionFont:path.join(root,'vendor/video/fonts/NotoSansSC-Regular.ttf'),music:{path:'voice.wav',gain:.02},sfx:['tap','paper','pop','chime'].map((kind,i)=>({kind,time:.2+i*.4,gain:.08})),captions:[{start:.1,end:2.1,text:'先查资料，再回答'}],shots:[{start:0,end:2.2,layers:[{type:'text',text:'先查资料',bold:true,x:100,y:100,w:700,size:52},{type:'line',points:[[0,0],[100,30],[180,0]],x:200,y:260,w:180,keys:[{t:0,progress:0},{t:1,progress:1}]},{type:'underline',x:100,y:170,w:220,color:'#07c160'}]}]};
  fs.writeFileSync(path.join(dir,'manifest.json'),JSON.stringify(manifest));
  run(process.execPath,[path.join(root,'scripts/video/render-autopilot.mjs'),path.join(dir,'manifest.json'),path.join(dir,'out'),'test']);
  const report=JSON.parse(fs.readFileSync(path.join(dir,'out/report.json')));
  assert.equal(report.narrationSpeed,'unchanged');assert.equal(report.audioMix.sfxCount,4);assert.equal(report.audioMix.normalize,false);assert.equal(report.fullDecode,'pass');
  const wav=fs.readFileSync(path.join(dir,'out/sfx.wav'));assert.equal(wav.toString('ascii',0,4),'RIFF');
  for(const {time}of manifest.sfx){const offset=44+Math.round((time+.02)*48000)*2;assert.ok(wav.subarray(offset,offset+400).some(byte=>byte!==0),'Each native sound has real PCM samples');}
  const probe=JSON.parse(run(ffprobe,['-v','error','-show_streams','-of','json',path.join(dir,'out/film.mp4')]));
  assert.equal(probe.streams.filter(s=>s.codec_type==='audio').length,1);
  manifest.voice.contains_sfx=true;fs.writeFileSync(path.join(dir,'manifest.json'),JSON.stringify(manifest));
  const duplicate=spawnSync(process.execPath,[path.join(root,'scripts/video/render-autopilot.mjs'),path.join(dir,'manifest.json'),path.join(dir,'out'),'duplicate'],{env,encoding:'utf8'});
  assert.notEqual(duplicate.status,0);assert.match(duplicate.stderr,/duplicate SFX/);
});
