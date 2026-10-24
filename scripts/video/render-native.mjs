import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCanvas, Path2D, GlobalFonts,loadImage } from '@napi-rs/canvas';
import * as anatomy from '../../vendor/video/anatomy/kit/iso-kit.mjs';
import { probe, mediaPath } from '../../vendor/video/stickman/scripts/autopilot-core.mjs';
import { run, encodeFrames, finishVideo } from './render-common.mjs';

const [manifest, output, fingerprint, preview] = process.argv.slice(2);
const p = JSON.parse(fs.readFileSync(manifest, 'utf8'));
const base = path.dirname(manifest);
const number = (x, min, max) => { if (!Number.isFinite(x) || x < min || x > max) throw new Error('Invalid numeric video parameter'); return x; };
for (const n of [p.width, p.height]) if (!Number.isInteger(n) || n % 2) throw new Error('Even video dimensions required');
number(p.width, 256, 3840); number(p.height, 256, 3840); number(p.fps, 12, 60);
if (!Number.isInteger(p.fps)) throw new Error('Integer fps required');
p.voicePath = mediaPath(base, p.voice.path);
const info = probe(p.voicePath);
if (!info.streams.some(s => s.codec_type === 'audio')) throw new Error('旁白文件没有音频流');
p.lead = number(p.voice.lead ?? 0, 0, 5);
p.duration = number(Number(info.format.duration), 0.01, 3600) + p.lead + number(p.voice.tail ?? 0, 0, 5);
const duration = preview ? Math.min(p.duration, number(Number(preview), 0.01, 600)) : p.duration;
let end = 0;
if (!Array.isArray(p.captions) || !p.captions.length) throw new Error('需要已对齐的字幕');
for (const cue of p.captions) {
  // FFprobe 的秒数保留六位小数，PCM 样本时间可能多出不足一微秒。
  number(cue.start, end, p.duration + 1e-6); number(cue.end, cue.start + 0.01, p.duration + 1e-6); end = cue.end;
  if (typeof cue.text !== 'string' || !cue.text.trim() || cue.text.length > 240) throw new Error('Invalid caption');
}
if (p.music) { p.music = { path: mediaPath(base, p.music.path), gain: number(p.music.gain, 0, 0.2) }; }
if (p.sfx?.length) throw new Error('此适配尚未接入独立音效');
if (p.style === 'HANDDRAW') {
  const here = path.dirname(fileURLToPath(import.meta.url));
  await run(process.env.VIDEO_PYTHON || (process.platform === 'win32' ? 'python' : 'python3'), [path.join(here, 'render-handdraw.py'), manifest, output, String(duration)]);
  await finishVideo(p, path.join(output, 'picture.mp4'), output, fingerprint, duration, 'sweety-handdraw draw-v2 bounded adapter');
} else if (p.style === 'ANATOMY') {
  if (!Array.isArray(p.shots) || !p.shots.length || p.shots.length > 200) throw new Error('需要原理镜头');
  const font = p.captionFont ? mediaPath(base, p.captionFont) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../vendor/video/stickman/assets/fonts/NotoSans.ttf');
  if (!GlobalFonts.registerFromPath(font, 'VideoCaption')) throw new Error('字体注册失败');
  const canvas = createCanvas(p.width, p.height), ctx = canvas.getContext('2d');
  const images=new Map();
  let shotEnd = 0;
  for (const shot of p.shots) {
    if(shot.layers!==undefined&&(!Array.isArray(shot.layers)||shot.layers.length>10))throw new Error('Invalid anatomy image layers');
    for(const layer of shot.layers??[]){
      if(layer.type!=='image')throw new Error('Anatomy only accepts local image layers');
      number(layer.x,0,p.width);number(layer.y,0,p.height);number(layer.w,.1,p.width);number(layer.h,.1,p.height);
      const file=mediaPath(base,layer.path);if(!images.has(file))images.set(file,await loadImage(file));
    }
    number(shot.start, shotEnd, shotEnd + .002); number(shot.end, shot.start + .01, p.duration + .01); shotEnd = shot.end;
    if(shot.links!==undefined&&(!Array.isArray(shot.links)||shot.links.length>100))throw new Error('Invalid anatomy links');
    for(const link of shot.links??[]){
      if(![link.from,link.to].every(i=>Number.isInteger(i)&&i>=0&&i<(shot.parts?.length??0)))throw new Error('Invalid anatomy link endpoint');
      number(link.start,0,shot.end-shot.start);number(link.end,link.start+.01,shot.end-shot.start);
      if(link.color&&!/^#[0-9a-f]{6}$/i.test(link.color))throw new Error('Invalid anatomy link color');
      if(link.label!==undefined&&(typeof link.label!=='string'||link.label.length>30))throw new Error('Invalid anatomy relation label');
    }
    if (!Array.isArray(shot.parts) || !shot.parts.length || shot.parts.length > 100) throw new Error('Invalid anatomy parts');
    for (const part of shot.parts) {
      if (!['box', 'cylinder'].includes(part.type)) throw new Error('原理适配仅支持声明式 box/cylinder');
      for (const key of ['x', 'y', 'z']) number(part[key] ?? 0, -1000, 1000);
      for (const key of part.type === 'box' ? ['w', 'd', 'h'] : ['radius', 'h']) number(part[key], .1, 1000);
      if (part.color && !/^#[0-9a-f]{6}$/i.test(part.color)) throw new Error('Invalid part color');
      if (part.label && (typeof part.label !== 'string' || part.label.length > 80)) throw new Error('Invalid part label');
      let last = -1;
      for (const key of part.keys ?? []) { number(key.t, 0, shot.end - shot.start); if (key.t <= last) throw new Error('Keyframes must increase'); last = key.t; for (const field of Object.keys(key)) if (field !== 't') { if (!['x', 'y', 'z'].includes(field)) throw new Error('Unsupported anatomy animation'); number(key[field], -1000, 1000); } }
    }
  }
  if (shotEnd < duration - .05) throw new Error('原理镜头未覆盖旁白');
  const caption = t => {
    const cue = p.captions.find(c => t >= c.start && t < c.end); if (!cue) return;
    ctx.font = `${Math.round(p.width / 30)}px VideoCaption`; ctx.textAlign = 'center'; ctx.textBaseline = 'bottom';
    const lines = []; let line = '';
    for (const ch of cue.text) { if (ctx.measureText(line + ch).width > p.width * .9 && line) { lines.push(line); line = ''; } line += ch; }
    if (line) lines.push(line); if (lines.length > 2) throw new Error('字幕超过两行');
    lines.forEach((s, i) => { const y = p.height - 25 - (lines.length - i - 1) * p.width / 25; ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 5; ctx.strokeText(s, p.width / 2, y); ctx.fillStyle = '#20242b'; ctx.fillText(s, p.width / 2, y); });
  };
  const projectionCache = new Map();
  function frame(t) {
    ctx.fillStyle = '#f7f9fa'; ctx.fillRect(0, 0, p.width, p.height);
    const shot = p.shots.find(s => t >= s.start && t < s.end) ?? p.shots.at(-1);
    const parts = shot.parts.map(part => {
      const state = { ...part };
      for (const field of ['x', 'y', 'z']) {
        const keys = (part.keys ?? []).filter(k => k[field] !== undefined), local = t - shot.start;
        if (!keys.length) continue;
        if (local <= keys[0].t) state[field] = keys[0][field];
        else if (local >= keys.at(-1).t) state[field] = keys.at(-1)[field];
        else { const i = keys.findIndex(k => k.t > local), a = keys[i - 1], b = keys[i], f = (local - a.t) / (b.t - a.t), ease = f * f * (3 - 2 * f); state[field] = a[field] + (b[field] - a[field]) * ease; }
      }
      return state;
    });
    for(const layer of shot.layers??[])ctx.drawImage(images.get(mediaPath(base,layer.path)),layer.x,layer.y,layer.w,layer.h);
    // Frame the complete animated structure once per shot, including every keyframe.
    // This keeps both source coordinates and motion inside the caption-safe content area.
    if(!projectionCache.has(shot)){
      const unit={origin:[0,0],scale:1,azimuth:45,elevation:30},bounds=[];
      for(const part of shot.parts){
        const xs=[part.x??0,...(part.keys??[]).filter(k=>k.x!==undefined).map(k=>k.x)],ys=[part.y??0,...(part.keys??[]).filter(k=>k.y!==undefined).map(k=>k.y)],zs=[part.z??0,...(part.keys??[]).filter(k=>k.z!==undefined).map(k=>k.z)];
        const r=part.type==='cylinder'?part.radius:0;
        for(const x of [Math.min(...xs)-r,Math.max(...xs)+(part.type==='box'?part.w:r)])for(const y of [Math.min(...ys)-r,Math.max(...ys)+(part.type==='box'?part.d:r)])for(const z of [Math.min(...zs),Math.max(...zs)+part.h])bounds.push(anatomy.iso([x,y,z],unit));
      }
      const xmin=Math.min(...bounds.map(v=>v[0])),xmax=Math.max(...bounds.map(v=>v[0])),ymin=Math.min(...bounds.map(v=>v[1])),ymax=Math.max(...bounds.map(v=>v[1]));
      const left=p.width*(shot.layers?.length ? .54 : .08),right=p.width*.92,top=p.height*(shot.links?.length ? .33 : .27),bottom=p.height*.76;
      const scale=Math.min((right-left)/Math.max(1,xmax-xmin),(bottom-top)/Math.max(1,ymax-ymin));
      projectionCache.set(shot,{...unit,scale,origin:[(left+right)/2-(xmin+xmax)/2*scale,(top+bottom)/2-(ymin+ymax)/2*scale]});
    }
    const projection = projectionCache.get(shot);
    // Links reference the original part order; depth sorting below must not mutate it.
    const links=(shot.links??[]).map(link=>({...link,a:parts[link.from],b:parts[link.to]}));
    for(const link of links){
      const local=t-shot.start;if(local<link.start)continue;
      const a=anatomy.iso([link.a.x,link.a.y,link.a.z+link.a.h/2],projection),b=anatomy.iso([link.b.x,link.b.y,link.b.z+link.b.h/2],projection);
      const f=Math.min(1,(local-link.start)/(link.end-link.start)),x=a[0]+(b[0]-a[0])*f,y=a[1]+(b[1]-a[1])*f,angle=Math.atan2(b[1]-a[1],b[0]-a[0]);
      ctx.strokeStyle=link.color??'#247a63';ctx.fillStyle=ctx.strokeStyle;ctx.lineWidth=Math.max(2,p.width/300);
      ctx.beginPath();ctx.moveTo(...a);ctx.lineTo(x,y);ctx.stroke();
      if(f>=.98){ctx.beginPath();ctx.moveTo(...b);ctx.lineTo(b[0]-14*Math.cos(angle-.5),b[1]-14*Math.sin(angle-.5));ctx.lineTo(b[0]-14*Math.cos(angle+.5),b[1]-14*Math.sin(angle+.5));ctx.closePath();ctx.fill();}
      if(f<1){ctx.beginPath();ctx.arc(x,y,Math.max(4,p.width/160),0,Math.PI*2);ctx.fill();}
    }
    // Active relations have one dedicated status band; completed edges keep only arrows.
    const activeLabels=[...new Set(links.filter(link=>t-shot.start>=link.start&&t-shot.start<link.end&&link.label).map(link=>link.label))];
    if(activeLabels.length){
      ctx.font=`${Math.round(p.width/45)}px VideoCaption`;ctx.textAlign='center';ctx.textBaseline='middle';ctx.fillStyle='#247a63';
      const lines=[];let line='';
      for(const ch of activeLabels.join(' + ')){
        if(line&&ctx.measureText(line+ch).width>p.width*.88){lines.push(line);line='';}line+=ch;
      }
      if(line)lines.push(line);if(lines.length>2)throw new Error('科普状态信息过密，请错开动作或缩短关系标签');
      lines.forEach((line,i)=>ctx.fillText(line,p.width/2,p.height*(.19+i*.045)));
    }
    const labels=[];
    for (const part of parts.sort((a, b) => anatomy.depthOf([a.x ?? 0, a.y ?? 0, a.z ?? 0], projection) - anatomy.depthOf([b.x ?? 0, b.y ?? 0, b.z ?? 0], projection))) {
      const x = part.x ?? 0, y = part.y ?? 0, z = part.z ?? 0;
      const shape = part.type === 'box' ? anatomy.slabOf({ x, y, w: part.w, d: part.d, r: 2 }, z, part.h, projection) : anatomy.cylinder(x, y, part.radius, z, part.h, projection);
      ctx.fillStyle = part.color ?? '#8ccdb1'; ctx.fill(new Path2D(shape.fill));
      for (let i = 0; i < shape.shades.length; i++) { ctx.fillStyle = `rgba(0,0,0,${.05 + i * .045})`; ctx.fill(new Path2D(shape.shades[i])); }
      ctx.strokeStyle = '#253841'; ctx.lineWidth = Math.max(1, p.width / 700); ctx.stroke(new Path2D(shape.outline));
      if(part.label)labels.push({text:part.label,at:anatomy.iso([x,y,z+part.h],projection)});
    }
    const occupied=[],labelSize=Math.round(p.width/38);ctx.font=`${labelSize}px VideoCaption`;ctx.textAlign='center';ctx.textBaseline='middle';
    for(const label of labels.sort((a,b)=>a.at[1]-b.at[1])){
      const w=ctx.measureText(label.text).width+12,h=labelSize+8;
      let box;
      const baseY=Math.max(p.height*(shot.links?.length ? .29 : .18),Math.min(p.height*.8-h,label.at[1]-h-12));
      for(let row=0;row<10&&!box;row++)for(const dx of [0,-w-12,w+12,-2*(w+12),2*(w+12)]){
        const offset=(row%2?-Math.ceil(row/2):row/2)*(h+6);
        const x=Math.max(8,Math.min(p.width-w-8,label.at[0]-w/2+dx)),y=Math.max(p.height*(shot.links?.length ? .29 : .18),Math.min(p.height*.8-h,baseY+offset));
        const candidate={x,y,w,h};
        if(!occupied.some(b=>x<b.x+b.w+6&&x+w+6>b.x&&y<b.y+b.h+6&&y+h+6>b.y)){box=candidate;break;}
      }
      if(!box)throw new Error('科普标签过密，请减少构件或缩短标签');
      occupied.push(box);ctx.strokeStyle='#657780';ctx.lineWidth=1;ctx.beginPath();ctx.moveTo(label.at[0],label.at[1]);ctx.lineTo(box.x+box.w/2,box.y+box.h);ctx.stroke();
      ctx.fillStyle='rgba(247,249,250,.94)';ctx.fillRect(box.x,box.y,box.w,box.h);ctx.fillStyle='#253841';ctx.fillText(label.text,box.x+box.w/2,box.y+box.h/2);
    }
    ctx.textBaseline='alphabetic';
    if (shot.title) { ctx.font = `bold ${Math.round(p.width / 26)}px VideoCaption`; ctx.textAlign = 'center'; ctx.fillStyle = '#253841'; ctx.fillText(String(shot.title).slice(0, 100), p.width / 2, p.height * .12); }
    caption(t); return canvas;
  }
  fs.writeFileSync(path.join(output, 'cover.png'), frame(Math.min(duration / 2, .8)).toBuffer('image/png'));
  const picture = await encodeFrames(p, frame, output, duration);
  await finishVideo(p, picture, output, fingerprint, duration, 'Anatomy iso-kit deterministic box/cylinder adapter');
} else throw new Error('Unsupported native renderer');
