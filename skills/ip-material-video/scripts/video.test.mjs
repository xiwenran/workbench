import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';

const source=fileURLToPath(new URL('./video.mjs',import.meta.url));
async function fixture(){
 const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'material-profile-')));
 const skill=path.join(root,'repo/skills/ip-material-video');
 await fs.mkdir(path.join(skill,'scripts'),{recursive:true});
 await fs.copyFile(source,path.join(skill,'scripts/video.mjs'));
 await fs.mkdir(path.join(skill,'templates'));await fs.copyFile(new URL('../templates/production-brief.md',import.meta.url),path.join(skill,'templates/production-brief.md'));
 for(const name of ['narrative','keynote']){
  const ref=path.join(skill,'assets',name+'-reference');await fs.mkdir(ref,{recursive:true});
  const bytes=Buffer.from(name),sha256=createHash('sha256').update(bytes).digest('hex');
  await fs.writeFile(path.join(ref,'project.json'),bytes);
  await fs.writeFile(path.join(ref,'baseline.json'),JSON.stringify({approval:{scope:name},acceptedVideoSha256:sha256,files:[{path:'project.json',sha256,copy:true}]}));
 }
 const run=args=>spawnSync(process.execPath,[path.join(skill,'scripts/video.mjs'),...args],{cwd:root,encoding:'utf8'});
 return {root,skill,run};
}
test('默认叙事样例和显式旧样例在不同工作目录都能独立初始化',async()=>{
 const {root,skill,run}=await fixture();
 for(const [profile,args] of [['narrative',[]],['keynote',['--profile','keynote']]]){
  const out=path.join(root,profile);const r=run(['init',...args,'--out',out]);assert.equal(r.status,0,r.stderr);
  assert.equal(await fs.readFile(path.join(out,'project.json'),'utf8'),profile);
  assert.equal(JSON.parse(await fs.readFile(path.join(out,'reference.json'),'utf8')).approval.scope,profile);
 }
 const link=path.join(root,'linked.mjs');await fs.symlink(path.join(skill,'scripts/video.mjs'),link);
 const out=path.join(root,'via-link'),r=spawnSync(process.execPath,[link,'init','--out',out],{cwd:root,encoding:'utf8'});
 assert.equal(r.status,0,r.stderr);assert.equal(await fs.readFile(path.join(out,'project.json'),'utf8'),'narrative');
 assert.notEqual(run(['init','--out',out]).status,0);
});
test('未知样例和缺失或变化的素材在创建工程前报错',async()=>{
 const {root,skill,run}=await fixture();const out=path.join(root,'refused');
 assert.notEqual(run(['init','--profile','../outside','--out',out]).status,0);
 await fs.writeFile(path.join(skill,'assets/narrative-reference/project.json'),'changed');
 const r=run(['init','--out',out]);assert.notEqual(r.status,0);assert.match(r.stderr,/基线缺失或变化/);
 await assert.rejects(fs.stat(out),{code:'ENOENT'});
});
test('兼容片段保留源件与帧数，重定位清单中的音轨和图片，已有目标拒绝覆盖',async()=>{
 const {root,skill,run}=await fixture();
 const tools=path.resolve(skill,'../../tools/material-video');await fs.mkdir(tools,{recursive:true});
 await fs.copyFile(fileURLToPath(new URL('../../../tools/material-video/manifest.mjs',import.meta.url)),path.join(tools,'manifest.mjs'));
 const helpers=path.resolve(skill,'../../scripts/video');await fs.mkdir(helpers,{recursive:true});
 await fs.copyFile(fileURLToPath(new URL('../../../scripts/video/production-output.mjs',import.meta.url)),path.join(helpers,'production-output.mjs'));
 const input=path.join(root,'input');await fs.mkdir(input);
 const video=path.join(input,'source.mp4');
 const made=spawnSync('ffmpeg',['-v','error','-f','lavfi','-i','color=c=0xf5f5f7:s=64x36:r=30','-t','0.1','-c:v','libx264','-pix_fmt','yuv420p',video],{encoding:'utf8'});assert.equal(made.status,0,made.stderr);
 await fs.writeFile(path.join(input,'voice.wav'),'audio path fixture; prepare-clips does not encode audio');
 await fs.writeFile(path.join(input,'image.svg'),'<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"/>');
 const plan={version:1,duration:.1,audio:{path:'voice.wav',start:0},assets:{clip:{kind:'video',path:'source.mp4'},still:{kind:'image',path:'image.svg'}},subtitles:[],scenes:[{id:'one',start:0,end:.1,layout:'media',asset:'clip',fullBleed:true,title:'颜色与时长'}]};
 const file=path.join(input,'project.json');await fs.writeFile(file,JSON.stringify(plan));const original=await fs.readFile(video);
 const out=path.join(root,'cache'),target=path.join(root,'render/project.json');
 const args=['prepare-clips',file,'--out',out,'--plan',target],result=run(args);assert.equal(result.status,0,result.stderr);
 const actual=JSON.parse(await fs.readFile(target,'utf8'));assert.equal(path.resolve(path.dirname(target),actual.audio.path),path.join(input,'voice.wav'));
 assert.equal(path.resolve(path.dirname(target),actual.assets.still.path),path.join(input,'image.svg'));
 assert.equal(path.resolve(path.dirname(target),actual.assets.clip.path),path.join(out,'clip.mp4'));
 assert.deepEqual(await fs.readFile(video),original);
 const record=JSON.parse(await fs.readFile(path.join(out,'receipt.json'),'utf8')).records[0];assert.equal(record.after.nb_frames,record.before.nb_frames);assert.equal(record.after.profile,'High');assert.equal(record.after.color_range,'pc');
 const rgb=p=>spawnSync('ffmpeg',['-v','error','-i',p,'-frames:v','1','-f','rawvideo','-pix_fmt','rgb24','pipe:1']).stdout;
 const a=rgb(video),b=rgb(path.join(out,'clip.mp4'));assert.equal(a.length,b.length);assert.ok(a.every((v,i)=>Math.abs(v-b[i])<=5));
 assert.notEqual(run(args).status,0);
});

test('新内容初始化不带旧正文与旧素材，输入未填写时仍明确待准备',async()=>{
 const {root,run}=await fixture();const out=path.join(root,'new-content');const result=run(['init-content','--out',out]);assert.equal(result.status,0,result.stderr);
 const t=JSON.parse(await fs.readFile(path.join(out,'timeline.json'),'utf8'));assert.deepEqual(t.shots,[]);assert.deepEqual(t.assets,{});assert.equal(t.audio.path,'');assert.equal(t.title,'');
 assert.equal(JSON.parse(await fs.readFile(path.join(out,'reference.json'),'utf8')).status,'needs_inputs');assert.notEqual(run(['init-content','--out',out]).status,0);
});
