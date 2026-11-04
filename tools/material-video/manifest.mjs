import {normalizeCaptionText} from '../../scripts/video/production-output.mjs';

const layouts=new Set(['hero','wave','media','focus','compare','quote']);
const motions=new Set(['cut','whip','zoom','iris','wipe','match','dissolve']);
const finite=x=>typeof x==='number'&&Number.isFinite(x);
const fail=s=>{throw Error(s)};
export function validatePlan(input,{legacyCaptions=false}={}){
 const p=structuredClone(input);
 if(p.version!==1)fail('version 必须为 1');
 if(!finite(p.duration)||p.duration<=0)fail('duration 必须为正数');
 if(!p.audio||typeof p.audio.path!=='string'||!p.audio.path.trim())fail('必须提供原配音 audio.path');
 p.audio.start??=0;if(!finite(p.audio.start)||p.audio.start<0)fail('audio.start 无效');
 if(p.music!==undefined){
  if(!p.music||typeof p.music.path!=='string'||!p.music.path.trim())fail('music.path 必须是独立 BGM 文件');
  p.music.gain??=.16;
  if(!finite(p.music.gain)||p.music.gain<0||p.music.gain>.2)fail('music.gain 应在 0—0.2 之间');
 }
 if(!Array.isArray(p.scenes)||!p.scenes.length)fail('至少提供一个分镜');
 p.assets??={};p.subtitles??=[];const ids=new Set();let end=0,previousMotion;
 for(const [i,s]of p.scenes.entries()){
  if(typeof s.id!=='string'||ids.has(s.id))fail('镜头 id 缺失或重复');ids.add(s.id);
  if(!finite(s.start)||!finite(s.end)||s.end<=s.start||Math.abs(s.start-end)>.001)fail(`镜头 ${s.id} 时间不连续或无效`);end=s.end;
  if(!layouts.has(s.layout))fail(`未知分镜类型 ${s.layout}`);
  if(typeof s.title!=='string'||!s.title.trim()||s.title.length>100)fail(`镜头 ${s.id} 标题缺失或超过100字，请拆分`);
  for(const key of ['subtitle','body'])if(s[key]!==undefined&&(typeof s[key]!=='string'||s[key].length>500))fail(`${s.id}.${key} 无效或过长`);
  if(['media','focus','compare'].includes(s.layout)){
   const names=s.layout==='compare'?s.assets:[s.asset];
   if(!Array.isArray(names)||names.length!==(s.layout==='compare'?2:1)||names.some(n=>!p.assets[n]))fail(`镜头 ${s.id} 素材缺失`);
  }
  if(s.asset!==undefined&&!p.assets[s.asset])fail(`镜头 ${s.id} 素材缺失`);
  if(s.fullBleed!==undefined&&(typeof s.fullBleed!=='boolean'||s.layout!=='media'))fail('fullBleed 只接受 media 镜头的布尔值');
  if(s.layout==='focus'){
   const r=s.focus;if(!r||!['x','y','w','h'].every(k=>finite(r[k]))||r.x<0||r.y<0||r.w<=0||r.h<=0||r.x+r.w>1.001||r.y+r.h>1.001)fail(`镜头 ${s.id} 聚焦区域应在 0—1 范围`);
  }
  s.transition??={type:'cut',duration:0};const tr=s.transition;
  if(!motions.has(tr.type))fail(`未知转场 ${tr.type}`);
  if(tr.origin!==undefined&&(!Array.isArray(tr.origin)||tr.origin.length!==2||tr.origin.some(x=>!finite(x)||x<0||x>1)))fail('遮罩中心 origin 应为两个 0—1 数值');
  tr.duration??=tr.type==='cut'?0:.8;
  if(!finite(tr.duration)||tr.duration<0||(tr.type!=='cut'&&tr.duration===0))fail('转场时长无效');
  if(i===0&&tr.type!=='cut')fail('首镜无需入场转场');
  if(i&&tr.duration>Math.min(s.end-s.start,p.scenes[i-1].end-p.scenes[i-1].start))fail(`镜头 ${s.id} 过短，容纳不下转场`);
  if(i&&tr.type!=='cut'&&previousMotion===tr.type)fail(`相邻转场连续重复 ${tr.type}，请更换动作`);
  if(i&&tr.type!=='cut')previousMotion=tr.type;
  if(tr.type==='match'&&(!s.asset||s.asset!==p.scenes[i-1]?.asset||!['media','focus'].includes(s.layout)||!['media','focus'].includes(p.scenes[i-1].layout)))fail('匹配剪辑要求前后使用共同素材，类型为 media/focus');
  if(tr.type==='match'&&p.assets[s.asset]?.kind!=='image')fail('匹配剪辑目前要求共同图片素材；视频请使用其他转场');
 }
 if(Math.abs(end-p.duration)>.001)fail('镜头总时长与 duration 不一致');
 let subEnd=0;
 for(const c of p.subtitles){
  if(!finite(c.start)||!finite(c.end)||c.start<subEnd-.001||c.end<=c.start||c.end>p.duration+.001||typeof c.text!=='string'||!c.text.trim()||c.text.length>70)fail('字幕时间重叠、越界或文字无效/过长');
  if(!legacyCaptions)c.text=normalizeCaptionText(c.text);
  if(!c.text||c.text.split('\n').length>2)fail('字幕需要正文且最多两行，请整理标点或拆句');
  subEnd=c.end;
 }
 for(const [key,a]of Object.entries(p.assets)){if(!/^[A-Za-z][A-Za-z0-9_-]*$/.test(key)||['constructor','prototype'].includes(key))fail('素材名称应为字母开头的简单标识');if(!a||typeof a.path!=='string'||!['image','video'].includes(a.kind))fail(`素材 ${key} 应含 path 与 kind(image/video)`);if(a.start!==undefined&&(!finite(a.start)||a.start<0))fail(`素材 ${key} start 无效`)}
 p.title??='素材解说视频';return p;
}
