import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {validatePlan} from '../../../tools/material-video/manifest.mjs';
import '../assets/scene-library/runtime.js';

const library = fileURLToPath(new URL('../assets/scene-library/runtime.js', import.meta.url));
const sha = b => createHash('sha256').update(b).digest('hex');
const check = (ok, message) => { if (!ok) throw Error(message); };
const finite = n => typeof n === 'number' && Number.isFinite(n);
const integer = n => Number.isSafeInteger(n) && n >= 0;
const text = s => typeof s === 'string' && s.trim().length > 0;
const id = s => typeof s === 'string' && /^[A-Za-z0-9_-]+$/.test(s) && !['__proto__','constructor','prototype'].includes(s);
const rect = r => r && ['x','y','w','h'].every(k => finite(r[k])) && r.x >= 0 && r.y >= 0 && r.w > 0 && r.h > 0 && r.x+r.w <= 1.000001 && r.y+r.h <= 1.000001;
const range = (r, start, end) => integer(r.startFrame) && integer(r.endFrame) && r.startFrame >= start && r.endFrame <= end && r.endFrame > r.startFrame;
const canonical = s => s.normalize('NFKC').replace(/[\p{P}\p{Z}\p{S}\s]/gu,'').toLowerCase();

export function validateTimeline(input) {
  const t = structuredClone(input);
  check(t.version === 1 && t.kind === 'ip-material-timeline', '需要 version 1 的 ip-material-timeline');
  check(text(t.title), '缺少标题');
  check(t.frame?.width === 1920 && t.frame?.height === 1080 && t.frame?.fps === 30, '当前执行器仅支持 1920×1080、30fps');
  check(integer(t.durationFrames) && t.durationFrames > 0, '总帧数无效');
  check(t.audio?.startFrame === 0 && text(t.audio.path) && text(t.audio.wordsPath), '需提供从零开始的旁白及实际词级计时');
  check([t.audio.sha256,t.audio.wordsSha256].every(s => /^[a-f0-9]{64}$/.test(s)), '需锁定旁白和计时摘要');
  check(Array.isArray(t.shots) && t.shots.length, '缺少镜头');
  t.assets ??= {}; t.captions ??= [];
  t.fonts ??= [];
  check(Array.isArray(t.fonts),'字体清单无效');
  const fontKeys=new Set();
  for(const f of t.fonts){
    const key=f.family+':'+(f.weight??400);
    check(typeof f.family==='string'&&/^[\w -]+$/.test(f.family)&&text(f.path)&&/^[a-f0-9]{64}$/.test(f.sha256)&&[400,500,600].includes(Number(f.weight??400))&&!fontKeys.has(key),'字体文件、摘要或字重无效');fontKeys.add(key);
  }
  if(t.stylePreset!==undefined)check(Object.hasOwn(globalThis.IPSceneLibrary.registry.presets,t.stylePreset),'未知视觉风格');
  for (const [key,a] of Object.entries(t.assets)) {
    check(id(key) && ['image','video'].includes(a.kind) && text(a.path) && text(a.source) && text(a.sourceKind) && /^[a-f0-9]{64}$/.test(a.sha256), '素材登记不完整：'+key);
    if (a.kind === 'video') check(finite(a.start ?? 0) && (a.start ?? 0) >= 0, '录像起点无效：'+key);
  }
  let end = 0; const ids = new Set();
  for (const s of t.shots) {
    s.stylePreset??=t.stylePreset;
    if(s.stylePreset){
      check(Object.hasOwn(globalThis.IPSceneLibrary.registry.presets,s.stylePreset),'未知镜头风格：'+s.id);
      globalThis.IPSceneLibrary.layoutSlots(s);
      if(s.stylePreset==='handdraw')check(fontKeys.has('Video WenKai:400'),'手绘风格需登记文楷字体文件');
    }
    check(id(s.id) && !ids.has(s.id), '镜头 ID 缺失或重复'); ids.add(s.id);
    check(range(s,0,t.durationFrames) && s.startFrame === end, '镜头不连续：'+s.id); end = s.endFrame;
    check(text(s.purpose) && text(s.voiceText) && Array.isArray(s.referenceIds) && s.referenceIds.length && s.referenceIds.every(text), '镜头需填写目的、旁白与参考：'+s.id);
    check(globalThis.IPSceneLibrary.registry.implementations.includes(s.implementation), '未知构图：'+s.implementation);
    check(Array.isArray(s.layers) && s.layers.length, '缺少图层：'+s.id);
    const layers = new Set();
    for (const l of s.layers) {
      check(id(l.id) && !layers.has(l.id), '图层 ID 缺失或重复：'+s.id); layers.add(l.id);
      check(['title','subtitle','body','hero','side','detail','item','label','result'].includes(l.role), '图层角色无效：'+l.id);
      check(text(l.text) || Object.hasOwn(t.assets,l.assetId), '图层缺少文字或素材：'+l.id);
      if (l.assetId !== undefined) check(Object.hasOwn(t.assets,l.assetId), '未知素材：'+l.assetId);
      for (const key of ['rect','crop']) if (l[key]) check(rect(l[key]), '图层区域越界：'+l.id+'.'+key);
      if (l.fontPx !== undefined) check(finite(l.fontPx) && l.fontPx > 0, '字号无效');
      if (l.fit !== undefined) check(['contain','cover'].includes(l.fit), '素材适配无效');
    }
    if(s.reviewFrames!==undefined)check(Array.isArray(s.reviewFrames)&&s.reviewFrames.length>0&&s.reviewFrames.every(f=>integer(f)&&f>=s.startFrame&&f<s.endFrame),'检查帧超出镜头：'+s.id);
    s.events ??= []; s.animations ??= [];
    const events = new Set();
    for (const e of s.events) {
      check(id(e.id) && !events.has(e.id), '事件 ID 重复或缺失'); events.add(e.id);
      check(['enter','reveal','gather','focus','advance','highlight','exit'].includes(e.kind) && range(e,s.startFrame,s.endFrame), '事件时间或类型无效：'+e.id);
      check(e.target === undefined || layers.has(e.target), '事件目标不存在：'+e.id);
    }
    for (const a of s.animations) {
      check(['opacity','x','y','scale','rotation','camera'].includes(a.property), '动画属性无效');
      check(a.property === 'camera' ? a.target === 'scene' : layers.has(a.target), '动画目标不存在');
      check(a.easing === undefined || ['linear','ease-in-out','ease-out'].includes(a.easing), '缓动名称无效');
      check(Array.isArray(a.keyframes) && a.keyframes.length > 0, '动画缺少关键帧');
      let previous = -1;
      for (const k of a.keyframes) {
        check(integer(k.frame) && k.frame >= s.startFrame && k.frame <= s.endFrame && k.frame > previous, '关键帧越界或未递增'); previous = k.frame;
        if (a.property === 'camera') check(finite(k.scale) && k.scale > 0 && Array.isArray(k.focus) && k.focus.length === 2 && k.focus.every(v=>finite(v)&&v>=0&&v<=1), '运镜参数无效');
        else check(finite(k.value) && (a.property !== 'opacity' || k.value >= 0 && k.value <= 1) && (a.property !== 'scale' || k.value > 0), '关键帧数值无效');
      }
    }
    s.transitionOut ??= {type:'cut',durationFrames:0};
    check(['cut','whip','zoom','iris','wipe','dissolve'].includes(s.transitionOut.type) && integer(s.transitionOut.durationFrames), '转场无效');
    check(s.transitionOut.type === 'cut' ? s.transitionOut.durationFrames === 0 : s.transitionOut.durationFrames > 0, '转场时长与类型不符');
  }
  check(end === t.durationFrames, '镜头未覆盖完整音轨');
  check(t.shots.at(-1).transitionOut.durationFrames === 0, '末镜没有后继转场');
  if(t.delivery){const d=t.delivery;check(typeof d==='object'&&(!d.title||text(d.title))&&(!d.body||text(d.body))&&(!d.tags||Array.isArray(d.tags)&&d.tags.every(text))&&(!d.coverShot||ids.has(d.coverShot)), '交付标题、正文、标签或封面镜头无效');}
  let cueEnd = 0;
  for (const c of t.captions) {
    check(range(c,0,end) && c.startFrame >= cueEnd && text(c.text) && ['caption','primary'].includes(c.role ?? 'caption'), '字幕重叠、越界或无效'); cueEnd = c.endFrame;
    const overlap=t.shots.filter(s=>c.startFrame<s.endFrame&&c.endFrame>s.startFrame);
    const carries=s=>s.layers.some(l=>text(l.text)&&canonical(l.text)===canonical(c.text));
    check(c.role === 'primary' ? overlap.every(carries) : !overlap.some(carries), '主画面原句与字幕分工不符：'+c.text);
  }
  const plan = {version:1,title:t.title,duration:end/30,audio:{path:t.audio.path,start:0},assets:{},scenes:[],subtitles:t.captions.filter(c=>c.role!=='primary').map(c=>({start:c.startFrame/30,end:c.endFrame/30,text:c.text}))};
  if (t.music) { check(/^[a-f0-9]{64}$/.test(t.music.sha256), '配乐需登记摘要'); plan.music=t.music; }
  t.shots.forEach((s,i)=>{
    const asset='scene'+i; plan.assets[asset]={kind:'video',path:'scenes/clip-'+s.id+'.mp4'};
    const tr=i?t.shots[i-1].transitionOut:{type:'cut',durationFrames:0};
    plan.scenes.push({id:s.id,start:s.startFrame/30,end:s.endFrame/30,layout:'media',asset,fullBleed:true,title:s.layers.find(l=>l.role==='title')?.text || s.purpose,transition:{type:tr.type,duration:tr.durationFrames/30}});
  });
  return {timeline:t,plan:validatePlan(plan)};
}

function localFile(base, name, expected) {
  check(text(name) && !/^\w+:/.test(name), '只接受本地文件');
  const logical=path.resolve(base,name);
  const protectedPath=p=>/(?:^|\/)(?:\.git|\.ssh|\.env[^/]*|[^/]*(?:credentials|secrets)[^/]*)(?:\/|$)|\.(?:key|pem)$/i.test(p);
  check(!protectedPath(logical), '受保护路径不能作为素材');
  const real=fs.realpathSync(logical);
  check(!protectedPath(real) && fs.statSync(real).isFile(), '输入必须是普通媒体文件');
  const actual=sha(fs.readFileSync(real)); check(actual===expected, '输入摘要已变化：'+name);
  return real;
}
function probe(file) { return JSON.parse(execFileSync('ffprobe',['-v','error','-show_format','-show_streams','-of','json',file],{encoding:'utf8'})); }

export function compileTimeline(source, output) {
  const input=fs.realpathSync(source), raw=fs.readFileSync(input), base=path.dirname(input), out=path.resolve(output);
  check(!fs.existsSync(out), '派生输出目录已存在，请使用新路径');
  const {timeline:t,plan}=validateTimeline(JSON.parse(raw));
  const audio=localFile(base,t.audio.path,t.audio.sha256), wordsFile=localFile(base,t.audio.wordsPath,t.audio.wordsSha256);
  const media=probe(audio), duration=Number(media.format.duration);
  check(media.streams.some(s=>s.codec_type==='audio') && finite(duration) && Math.ceil(duration*30-1e-6)===t.durationFrames, '总帧数须按实际旁白向上取整');
  // Keep the exact audio duration in the seconds-based renderer; integer frames remain the visual schedule.
  plan.duration=duration;plan.scenes.at(-1).end=duration;
  for(const c of plan.subtitles)c.end=Math.min(c.end,duration);
  validatePlan(plan);
  const words=JSON.parse(fs.readFileSync(wordsFile,'utf8')); let last=0;
  check(Array.isArray(words)&&words.length, '实际词级计时为空');
  for (const w of words) { check(text(w.text)&&finite(w.start)&&finite(w.end)&&w.start>=last-.001&&w.end>w.start&&w.end<=duration+.001, '实际词级计时无效'); last=w.end; }
  check(canonical(t.shots.map(s=>s.voiceText).join(''))===canonical(words.map(w=>w.text).join('')), '逐镜旁白与实际计时原文不符');
  // Bind each spoken unit to its actual audio window before deriving any visual output.
  const spoken=words.filter(w=>canonical(w.text));let cursor=0;
  for(const s of t.shots) {
    const target=canonical(s.voiceText), first=cursor;let content='';
    while(cursor<spoken.length&&content.length<target.length) content+=canonical(spoken[cursor++].text);
    check(content===target&&cursor>first, '镜头旁白不能拆开实际词单元：'+s.id);
    check(spoken[first].start>=s.startFrame/30-1/30 && spoken[cursor-1].end<=s.endFrame/30+1/30, '镜头旁白超出真实词时序：'+s.id);
    s.voiceRange={firstUnit:spoken[first].id??'w'+(words.indexOf(spoken[first])+1),lastUnit:spoken[cursor-1].id??'w'+(words.indexOf(spoken[cursor-1])+1)};
  }
  const files={};
  const fontFiles=t.fonts.map(f=>{const file=localFile(base,f.path,f.sha256);check(/\.(ttf|otf|woff2?)$/i.test(file),'字体格式不支持');return file;});
  for (const [key,a] of Object.entries(t.assets)) {
    const file=localFile(base,a.path,a.sha256), extension=path.extname(file).toLowerCase();
    check((a.kind==='image'?['.png','.jpg','.jpeg','.webp']:['.mp4','.webm']).includes(extension), '素材格式不支持：'+key);
    if (a.kind==='video') {
      const info=probe(file), length=Number(info.format.duration);
      check(info.streams.some(s=>s.codec_type==='video')&&finite(length), '录像无有效视频流：'+key);
      for (const s of t.shots.filter(s=>s.layers.some(l=>l.assetId===key))) check((a.start??0)+(s.endFrame-s.startFrame+s.transitionOut.durationFrames/2)/30+2/30<=length, '录像缺少镜头及转场余量：'+key);
    }
    files[key]=file;
  }
  let music=t.music?localFile(base,t.music.path,t.music.sha256):null;
  if(music) check(music!==audio&&probe(music).streams.some(s=>s.codec_type==='audio'), '配乐须为独立音频');
  const musicCues=t.music?.cues;
  const cueFiles=[];
  if(musicCues!==undefined){
    check(Array.isArray(musicCues)&&musicCues.length>0,'配乐分段不能为空');
    for(const c of musicCues){
      check(range(c,0,t.durationFrames)&&finite(c.sourceStart??0)&&(c.sourceStart??0)>=0&&finite(c.gain??1)&&(c.gain??1)>=0&&(c.gain??1)<=1,'配乐分段时间或增益无效');
      for(const k of ['fadeInFrames','fadeOutFrames'])check(integer(c[k]??0)&&(c[k]??0)<=c.endFrame-c.startFrame,'配乐淡入淡出无效');
      const file=localFile(base,c.path,c.sha256),p=probe(file);
      check(p.streams.some(s=>s.codec_type==='audio')&&(c.sourceStart??0)+(c.endFrame-c.startFrame)/30<=Number(p.format.duration)+.001,'配乐分段超过实际音频');cueFiles.push(file);
    }
  }
  fs.mkdirSync(out,{recursive:true}); fs.mkdirSync(path.join(out,'assets'));
  if(fontFiles.length){fs.mkdirSync(path.join(out,'fonts'));fontFiles.forEach((file,i)=>{const name='fonts/'+i+path.extname(file).toLowerCase();fs.copyFileSync(file,path.join(out,name));t.fonts[i].path=name;});}
  if(musicCues){
    fs.mkdirSync(path.join(out,'music-inputs'));
    const filters=musicCues.map((c,i)=>{const length=(c.endFrame-c.startFrame)/30,fi=(c.fadeInFrames??0)/30,fo=(c.fadeOutFrames??0)/30;return `[${i}:a]atrim=start=${c.sourceStart??0}:duration=${length},asetpts=PTS-STARTPTS,volume=${c.gain??1},afade=t=in:st=0:d=${fi||.000001},afade=t=out:st=${length-fo}:d=${fo||.000001},adelay=${c.startFrame/30*1000}:all=1[m${i}]`;});
    filters.push(musicCues.map((_,i)=>`[m${i}]`).join('')+`amix=inputs=${musicCues.length}:normalize=0:duration=longest,apad=whole_dur=${duration},atrim=duration=${duration}[mix]`);
    music=path.join(out,'music.wav');execFileSync('ffmpeg',['-nostdin','-v','error',...cueFiles.flatMap(f=>['-i',f]),'-filter_complex',filters.join(';'),'-map','[mix]','-ar','32000','-ac','1','-c:a','pcm_s16le','-t',String(duration),music],{timeout:Math.max(30000,Math.ceil(duration*1000)),stdio:['ignore','pipe','pipe']});
    check(Math.abs(Number(probe(music).format.duration)-duration)<=1/32000,'混音长度与旁白不符');
    musicCues.forEach((c,i)=>{const name=String(i)+path.extname(cueFiles[i]);fs.copyFileSync(cueFiles[i],path.join(out,'music-inputs',name));c.path='music-inputs/'+name;});
    t.music.path='music.wav';t.music.sha256=sha(fs.readFileSync(music));
  }
  for(const [key,file] of Object.entries(files)) { const name=key+path.extname(file).toLowerCase();fs.copyFileSync(file,path.join(out,'assets',name)); t.assets[key].path='assets/'+name; }
  // Audio stays referenced: the output is a derived project, not an archive of private inputs.
  plan.audio.path=path.relative(out,audio); if(music){plan.music.path=path.relative(out,music);t.music.path=plan.music.path;}
  const runtimeHash=sha(fs.readFileSync(library)),playerHash=sha(fs.readFileSync(new URL('../assets/scene-library/player.js',import.meta.url)));
  for(const [i,s] of t.shots.entries()) plan.scenes[i].fingerprint=sha(JSON.stringify([s,runtimeHash,playerHash,t.fonts,s.layers.filter(l=>l.assetId).map(l=>t.assets[l.assetId])]));
  fs.copyFileSync(wordsFile,path.join(out,'words.json'));
  t.audio={...t.audio,path:plan.audio.path,wordsPath:'words.json'};
  fs.writeFileSync(path.join(out,'timeline.json'),JSON.stringify(t,null,2)+'\n');
  fs.copyFileSync(library,path.join(out,'scene-library.js'));
  fs.writeFileSync(path.join(out,'timeline.js'),'window.TIMELINE='+JSON.stringify(t).replace(/</g,'\\u003c')+';\n');
  fs.writeFileSync(path.join(out,'project.json'),JSON.stringify(plan,null,2)+'\n');
  fs.copyFileSync(new URL('../assets/scene-library/player.js',import.meta.url),path.join(out,'player.js'));
  const html='<!doctype html><html lang="zh-CN"><meta charset="utf-8"><style>html,body{margin:0;background:#06070b;color:#f5f5f7;font:16px sans-serif;overflow:hidden}canvas{display:block;width:100%;max-width:1920px}nav{padding:12px;display:flex;gap:12px;align-items:center}input{flex:1}</style><canvas width="1920" height="1080"></canvas><nav><button id="play">播放画面</button><input id="seek" type="range" min="0" max="'+t.durationFrames+'" value="0"><output id="clock">0.00 s</output></nav><script src="scene-library.js"></script><script src="timeline.js"></script><script src="player.js"></script></html>';
  fs.writeFileSync(path.join(out,'compositions.html'),html);
  fs.writeFileSync(path.join(out,'preview.html'),html.replace('<nav>','<nav style="position:fixed;bottom:0;left:0;right:0;background:#181923"><span>分镜画面预览（完整声画见合成输出）</span>'));
  const clean=s=>String(s).replace(/\|/g,'／').replace(/\n/g,' ');
  fs.writeFileSync(path.join(out,'storyboard.md'),`# ${t.title}\n\n| 镜头 | 秒数 | 旁白 | 画面目的 | 构图与参考 | 动作绝对帧 |\n|---|---|---|---|---|---|\n`+t.shots.map(s=>`| ${s.id} | ${s.startFrame/30}–${s.endFrame/30} | ${clean(s.voiceText)} | ${clean(s.purpose)} | ${s.implementation} / ${s.referenceIds.map(clean).join('、')} | ${s.events.map(e=>`${e.kind}:${e.startFrame}–${e.endFrame}`).join('，')} |`).join('\n')+'\n');
  const receipt={sourceSha256:sha(raw),runtimeSha256:sha(fs.readFileSync(library)),duration,frames:t.durationFrames,shots:t.shots.length,inputs:{audio:t.audio.sha256,words:t.audio.wordsSha256,assets:Object.fromEntries(Object.entries(t.assets).map(([k,a])=>[k,a.sha256]))},status:'compiled',qualityStatus:'未做完整片独立复验'};
  fs.writeFileSync(path.join(out,'compile-receipt.json'),JSON.stringify(receipt,null,2)+'\n'); return receipt;
}
