import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCanvas, GlobalFonts,loadImage } from '@napi-rs/canvas';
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
  const { validateScienceScene, scienceProjection, drawScienceScene } = await import('./science-scene.mjs');
  if (!Array.isArray(p.shots) || !p.shots.length || p.shots.length > 200) throw new Error('需要原理镜头');
  const font = p.captionFont ? mediaPath(base, p.captionFont) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../vendor/video/stickman/assets/fonts/NotoSans.ttf');
  if (!GlobalFonts.registerFromPath(font, 'VideoCaption')) throw new Error('字体注册失败');
  const canvas=createCanvas(p.width,p.height),ctx=canvas.getContext('2d'),images=new Map(),projections=new Map();
  let shotEnd=0;
  for(const shot of p.shots){
    number(shot.start,shotEnd,shotEnd+.002);number(shot.end,shot.start+.01,p.duration+.01);shotEnd=shot.end;
    validateScienceScene(shot,shot.end-shot.start);
    if(shot.layers!==undefined&&(!Array.isArray(shot.layers)||shot.layers.length>10))throw new Error('Invalid anatomy image layers');
    for(const layer of shot.layers??[]){
      if(layer.type!=='image')throw new Error('Anatomy only accepts local image layers');
      number(layer.x,0,p.width);number(layer.y,0,p.height);number(layer.w,.1,p.width);number(layer.h,.1,p.height);
      const file=mediaPath(base,layer.path);if(!images.has(file))images.set(file,await loadImage(file));
    }
    projections.set(shot,scienceProjection(shot,p.width,p.height));
  }
  if(shotEnd<duration-.05)throw new Error('原理镜头未覆盖旁白');
  const textLines=(value,size,maxWidth)=>{
    ctx.font=`${size}px VideoCaption`;const lines=[];let line='';
    for(const ch of value){if(line&&ctx.measureText(line+ch).width>maxWidth){lines.push(line);line='';}line+=ch;}if(line)lines.push(line);
    if(lines.length===2){let best;for(let i=1;i<value.length;i++){const a=value.slice(0,i),b=value.slice(i),wa=ctx.measureText(a).width,wb=ctx.measureText(b).width;if(Math.max(wa,wb)>maxWidth)continue;const cost=Math.abs(wa-wb)+(/[，。；！？]/.test(value[i-1])?0:maxWidth*.35);if(!best||cost<best.cost)best={cost,a,b};}if(best)return [best.a,best.b];}
    return lines;
  };
  function frame(t){
    ctx.fillStyle='#fbfbfa';ctx.fillRect(0,0,p.width,p.height);
    const shot=p.shots.find(s=>t>=s.start&&t<s.end)??p.shots.at(-1);
    for(const layer of shot.layers??[])ctx.drawImage(images.get(mediaPath(base,layer.path)),layer.x,layer.y,layer.w,layer.h);
    // Match the source's framed technical plate while preserving a subtitle-safe band.
    ctx.strokeStyle='#d4d4d6';ctx.lineWidth=1;ctx.strokeRect(p.width*.035,p.height*.035,p.width*.93,p.height*.78);
    const {labels,activeLabels}=drawScienceScene(ctx,shot,t-shot.start,projections.get(shot),p.width);
    const labelSize=Math.round(p.width/58),occupied=[];ctx.font=`${labelSize}px VideoCaption`;ctx.textAlign='center';ctx.textBaseline='middle';
    for(const l of labels.sort((a,b)=>a.at[1]-b.at[1])){
      const w=ctx.measureText(l.text).width+14,h=labelSize+8;let box;
      for(let row=0;row<12&&!box;row++)for(const dx of [0,-w-14,w+14]){
        const x=Math.max(8,Math.min(p.width-w-8,l.at[0]-w/2+dx)),y=Math.max(p.height*.23,Math.min(p.height*.79-h,l.at[1]-h-15+(row%2?-Math.ceil(row/2):row/2)*(h+5)));
        if(!occupied.some(b=>x<b.x+b.w+6&&x+w+6>b.x&&y<b.y+b.h+5&&y+h+5>b.y)){box={x,y,w,h};break;}
      }
      if(!box)throw new Error('科普标签过密，请减少标签');
      occupied.push(box);ctx.strokeStyle='#858d7a';ctx.beginPath();ctx.moveTo(...l.at);ctx.lineTo(box.x+box.w/2,box.y+box.h/2);ctx.stroke();ctx.fillStyle='#fbfbfa';ctx.fillRect(box.x,box.y,box.w,box.h);ctx.fillStyle='#57575a';ctx.fillText(l.text,box.x+box.w/2,box.y+box.h/2);
    }
    if(shot.title){ctx.font=`bold ${Math.round(p.width/32)}px VideoCaption`;ctx.fillStyle='#18181a';ctx.textAlign='center';ctx.fillText(String(shot.title).slice(0,100),p.width/2,p.height*.11);}
    if(activeLabels.length){const lines=textLines(activeLabels.join(' · '),Math.round(p.width/50),p.width*.86);if(lines.length>2)throw new Error('科普状态文字过密');ctx.fillStyle='#57575a';ctx.textAlign='center';lines.forEach((s,i)=>ctx.fillText(s,p.width/2,p.height*(.17+i*.04)));}
    const cue=p.captions.find(c=>t>=c.start&&t<c.end);
    if(cue){const size=Math.round(p.width/32),lines=textLines(cue.text,size,p.width*.9);if(lines.length>2)throw new Error('字幕超过两行');ctx.textAlign='center';ctx.textBaseline='bottom';lines.forEach((s,i)=>{const y=p.height-25-(lines.length-i-1)*size*1.3;ctx.strokeStyle='#fbfbfa';ctx.lineWidth=5;ctx.strokeText(s,p.width/2,y);ctx.fillStyle='#18181a';ctx.fillText(s,p.width/2,y);});}
    return canvas;
  }
  fs.writeFileSync(path.join(output,'cover.png'),frame(Math.min(duration/2,.8)).toBuffer('image/png'));
  const picture=await encodeFrames(p,frame,output,duration);
  await finishVideo(p,picture,output,fingerprint,duration,'Anatomy iso-kit bounded geometry and mechanism adapter');
} else throw new Error('Unsupported native renderer');
