import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';

const sha=file=>createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const local=(base,file)=>path.resolve(base,file);
const json=file=>JSON.parse(fs.readFileSync(file,'utf8'));
const ffmpeg=args=>execFileSync('ffmpeg',['-nostdin','-v','error',...args],{timeout:60000,stdio:['ignore','pipe','pipe']});

// Preserve design intent independently from the timed layers. Findings require review;
// matching JSON is never evidence that the actual image or animation looks correct.
export function designDifferences(design,timeline){
 const findings=[];
 for(const actual of design?timeline.shots:[]){
  const expected=design.shots?.find(s=>s.id===actual.id);
  if(!expected){findings.push({shot:actual.id,kind:'missing-design'});continue;}
  for(const layer of expected.layers??[]){
   const rendered=actual.layers.find(l=>l.id===layer.id);
   if(!rendered){findings.push({shot:expected.id,layer:layer.id,kind:'missing-layer'});continue;}
   for(const field of ['text','fontPx','color','fontFamily','fontWeight','gradient','gradientWidth','rect']){
    if(Object.hasOwn(layer,field)&&JSON.stringify(layer[field])!==JSON.stringify(rendered[field]))findings.push({shot:expected.id,layer:layer.id,kind:'style-change',field,expected:layer[field],actual:rendered[field]??null});
   }
  }
  for(const event of (expected.events??[]).filter(e=>!['enter','exit'].includes(e.kind))){
   if(!actual.events?.some(e=>e.kind===event.kind&&e.target===event.target))findings.push({shot:expected.id,kind:'missing-action',action:event.kind,target:event.target??null});
  }
 }
 return findings;
}

export function visualFramePlan(timeline,encodedFrames){
 if(!Number.isSafeInteger(encodedFrames)||encodedFrames<1)throw Error('最终视频缺少实际帧数');
 const fps=timeline.frame?.fps??30;
 return timeline.shots.map((s,i)=>{
  if(!/^[A-Za-z0-9_-]+$/.test(s.id)||!s.referenceIds.every(id=>/^[A-Za-z0-9_-]+$/.test(id)))throw Error('镜头或参考 ID 含有无效字符');
  const wanted=new Set(s.reviewFrames??[s.startFrame,Math.floor((s.startFrame+s.endFrame)/2),s.endFrame-1]);
  const add=f=>wanted.add(Math.max(s.startFrame,Math.min(s.endFrame-1,Math.round(f))));
  const layerEntries=(s.layers??[]).filter(l=>Number.isFinite(l.enter)&&Number.isFinite(l.enterDuration));
  for(const l of layerEntries){add(s.startFrame+l.enter*fps);add(s.startFrame+(l.enter+l.enterDuration/2)*fps);add(s.startFrame+(l.enter+l.enterDuration)*fps);}
  for(const e of s.events??[]){add(e.startFrame-1);add((e.startFrame+e.endFrame)/2);add(e.endFrame);}
  const stateIds=new Set();
  for(const state of s.reviewStates??[]){
   if(!/^[A-Za-z0-9_-]+$/.test(state.id)||stateIds.has(state.id)||!Number.isSafeInteger(state.frame)||state.frame<s.startFrame||state.frame>=s.endFrame||!s.referenceIds.includes(state.referenceId)||!Number.isFinite(state.referenceSeconds)||state.referenceSeconds<0)throw Error('语义检查状态或参考时点无效：'+s.id);
   stateIds.add(state.id);add(state.frame);
  }
  for(const a of s.animations??[])for(const [j,k] of a.keyframes.entries()){add(k.frame);if(j)add((a.keyframes[j-1].frame+k.frame)/2);}
  const frames=[...wanted].sort((a,b)=>a-b).map(f=>({requestedFrame:f,encodedFrame:Math.min(f,encodedFrames-1),path:'frames/'+s.id+'-'+Math.min(f,encodedFrames-1)+'.png'}));
  const entries=(s.events??[]).filter(e=>['enter','exit'].includes(e.kind));
  const actions=(s.events??[]).filter(e=>!['enter','exit'].includes(e.kind));
  const entryEnds=[...entries.map(e=>e.endFrame),...layerEntries.map(l=>s.startFrame+(l.enter+l.enterDuration)*fps)];
  const lastContentFrame=Math.max(s.startFrame,...entryEnds,...actions.map(e=>e.endFrame),...(s.animations??[]).flatMap(a=>a.keyframes.map(k=>k.frame)));
  const next=timeline.shots[i+1],transition=s.transitionOut??{type:'cut',durationFrames:0};
  return {id:s.id,startFrame:s.startFrame,endFrame:s.endFrame,purpose:s.purpose,voiceText:s.voiceText,referenceIds:s.referenceIds,checkFrames:[...wanted].sort((a,b)=>a-b),frames,visual:'未验证',audio:'未验证',
   layers:s.layers,events:s.events??[],animations:s.animations??[],referenceBinding:s.referenceBinding??null,reviewStates:s.reviewStates??[],statePairs:[],
   motion:{durationSeconds:(s.endFrame-s.startFrame)/fps,entryEndsAfterSeconds:entryEnds.length?(Math.max(...entryEnds)-s.startFrame)/fps:null,entryTimingSource:layerEntries.length?'图层局部进入时点及时间轴事件':entries.length?'时间轴事件':'未登记',contentActionCount:actions.length,animationCount:s.animations?.length??0,secondsAfterLastRegisteredChange:Math.max(0,s.endFrame-lastContentFrame)/fps,assessment:'待结合旁白与实际连续画面判断'},
   transition:next?{to:next.id,type:transition.type,startFrame:Math.max(s.startFrame,s.endFrame-18),endFrame:Math.min(encodedFrames,next.endFrame,s.endFrame+transition.durationFrames+24),path:'transitions/'+s.id+'-'+next.id+'.mp4'}:null};
 });
}

// Archive selected reference media with their own index; the original index stays
// beside it for provenance. Only ordinary local files explicitly named by the plan are read.
export function archiveVisualInputs(timeline,source,inputDirectory){
 const base=path.dirname(path.resolve(source));
 if(timeline.compositionPath){
  const file=local(base,timeline.compositionPath),digest=sha(file);
  if(timeline.compositionSha256&&timeline.compositionSha256!==digest)throw Error('自定义画面源码摘要不符');
  fs.copyFileSync(file,path.join(inputDirectory,'compositions.html'));
  timeline.compositionPath='../input/compositions.html';timeline.compositionSha256=digest;
 }
 if(!timeline.visualReview)return;
 const r=timeline.visualReview;
 if(r.fonts?.some(f=>f.path)){
  const folder=path.resolve(inputDirectory,'../generated/fonts');fs.mkdirSync(folder);
  for(const f of r.fonts){
   if(!f.path)continue;
   const file=local(base,f.path),ext=path.extname(file).toLowerCase(),digest=sha(file);
   if(!['.ttf','.otf','.ttc','.woff','.woff2'].includes(ext))throw Error('字体文件格式无效');
   if(f.sha256&&f.sha256!==digest)throw Error('字体文件摘要不符：'+f.family);
   const name=digest.slice(0,16)+ext;fs.copyFileSync(file,path.join(folder,name));f.path='fonts/'+name;f.sha256=digest;
  }
 }
 if(r.designPath){const file=local(base,r.designPath),digest=sha(file);if(r.designSha256&&r.designSha256!==digest)throw Error('独立设计摘要不符');r.designSha256=digest;fs.copyFileSync(file,path.join(inputDirectory,'visual-design.json'));r.designPath='../input/visual-design.json';}
 if(r.referenceIndexPath){
  const file=local(base,r.referenceIndexPath),index=json(file),folder=path.join(inputDirectory,'references');fs.mkdirSync(folder);
  const digest=sha(file);if(r.referenceIndexSha256&&r.referenceIndexSha256!==digest)throw Error('参考索引摘要不符');r.referenceIndexSha256=digest;
  fs.copyFileSync(file,path.join(inputDirectory,'original-reference-index.json'));
  const ids=new Set(timeline.shots.flatMap(s=>s.referenceIds)),cues=[];
  for(const cue of index.cues??[]){
   if(!ids.has(cue.referenceId))continue;
   const copy={...cue};
   for(const kind of ['frame','clip'])if(cue[kind]){
    const media=local(path.dirname(file),cue[kind]),digest=sha(media);
    if(cue[kind+'Sha256']&&cue[kind+'Sha256']!==digest)throw Error('参考媒体摘要不符：'+cue.referenceId+' '+kind);
    const name=cue.referenceId+'-'+kind+path.extname(media);fs.copyFileSync(media,path.join(folder,name));copy[kind]=name;copy[kind+'Sha256']=digest;
   }
   cues.push(copy);
  }
  fs.writeFileSync(path.join(folder,'index.json'),JSON.stringify({version:1,originalIndexSha256:sha(file),cues},null,2)+'\n');r.referenceIndexPath='../input/references/index.json';r.referenceIndexSha256=sha(path.join(folder,'index.json'));
 }
}

function referenceMedia(indexFile,ids,output){
 if(!indexFile)return [];
 const result=[],index=json(indexFile),folder=path.join(output,'references');fs.mkdirSync(folder,{recursive:true});
 for(const cue of index.cues??[]){
  if(!ids.has(cue.referenceId))continue;
  const copy={referenceId:cue.referenceId,start:cue.start,end:cue.end,still:cue.still,clipStart:cue.clipStart??0};
  for(const kind of ['frame','clip'])if(cue[kind]){
   const source=local(path.dirname(indexFile),cue[kind]),digest=sha(source);
   if(cue[kind+'Sha256']&&cue[kind+'Sha256']!==digest)throw Error('参考媒体摘要不符：'+cue.referenceId+' '+kind);
   const name=cue.referenceId+'-'+kind+path.extname(source);fs.copyFileSync(source,path.join(folder,name));copy[kind]='references/'+name;copy[kind+'Sha256']=sha(path.join(folder,name));if(copy[kind+'Sha256']!==digest)throw Error('参考复制期间文件变化：'+cue.referenceId);
  }
  result.push(copy);
 }
 return result;
}

export function pairReviewStates(shots,references,output,fps){
 for(const s of shots)for(const state of s.reviewStates){
  const ref=references.find(r=>r.referenceId===state.referenceId),actual=s.frames.find(f=>f.requestedFrame===state.frame);
  const pair={...state,actual:actual?.path??null,status:'awaiting_review'};
  if(!ref){pair.status='missing_reference';s.statePairs.push(pair);continue;}
  if(state.referenceSeconds<ref.start||state.referenceSeconds>=ref.end)throw Error('参考检查状态超出观察窗：'+s.id+' '+state.id);
  if(ref.clip){
   const second=state.referenceSeconds-ref.start+(ref.clipStart??0),file='references/'+ref.referenceId+'-'+Math.round(second*fps)+'.png';
   if(!fs.existsSync(path.join(output,file)))ffmpeg(['-ss',String(second),'-i',path.join(output,ref.clip),'-frames:v','1',path.join(output,file)]);
   if(!fs.existsSync(path.join(output,file)))throw Error('参考检查状态未抽到实际画面：'+s.id+' '+state.id);
   pair.reference=file;pair.referenceSource='登记的实际视频';
  }else if(ref.frame&&Math.abs((ref.still??NaN)-state.referenceSeconds)<1/fps){pair.reference=ref.frame;pair.referenceSource='登记的实际代表帧';}
  else pair.status='missing_reference_state';
  s.statePairs.push(pair);
 }
}

export function visualReviewHtml(review,videoUrl){
 const media=(file,video=false)=>video?`<video controls preload="metadata" src="${esc(file)}"></video>`:`<a href="${esc(file)}"><img loading="lazy" src="${esc(file)}"></a>`;
 const sections=review.shots.map(s=>{
  const refs=review.references.filter(r=>s.referenceIds.includes(r.referenceId));
  const table=(s.layers??[]).filter(l=>l.text).map(l=>`<tr><td>${esc(l.id)}</td><td>${esc(l.text)}</td><td>${esc(l.fontFamily??'渲染端默认，待核实')}</td><td>${esc(l.fontPx??'默认')} / ${esc(l.fontWeight??'默认')}</td><td>${esc(l.color??(l.gradient?'渐变':'构图默认，需看实际帧'))}</td></tr>`).join('');
  const issues=review.designDifferences.filter(f=>f.shot===s.id);
  const pairs=(s.statePairs??[]).length?'<h3>相同语义阶段对照</h3>'+s.statePairs.map(p=>`<h4>${esc(p.label??p.id)}</h4><div class="pair"><figure>${p.reference?media(p.reference):'<p class="issue">缺少对应参考状态</p>'}<figcaption>原参考 ${esc(p.referenceId)} · ${p.referenceSeconds.toFixed(2)} 秒</figcaption></figure><figure>${p.actual?media(p.actual):'<p class="issue">缺少本片状态</p>'}<figcaption>本片 ${(p.frame/review.fps).toFixed(2)} 秒</figcaption></figure></div>`).join(''):'<p class="issue">未登记同阶段检查点，当前参考总览尚不能证明阶段配对。</p>';
  return `<section id="${esc(s.id)}"><h2>${esc(s.id)} · ${(s.startFrame/review.fps).toFixed(2)}–${(s.endFrame/review.fps).toFixed(2)} 秒</h2><p>${esc(s.purpose)}</p><blockquote>${esc(s.voiceText)}</blockquote>${pairs}<div class="pair"><div><h3>原参考</h3>${refs.length?refs.map(r=>`<p>${esc(r.referenceId)} · 原片 ${esc(r.start)}–${esc(r.end)} 秒</p>${r.frame?media(r.frame):''}${r.clip?media(r.clip,true):''}`).join(''):'<p class="issue">缺少实际参考配对，待补齐</p>'}</div><div><h3>实际编码画面</h3>${media(videoUrl+'#t='+s.startFrame/review.fps+','+s.endFrame/review.fps,true)}<div class="frames">${s.frames.map(f=>`<figure>${media(f.path)}<figcaption>${(f.encodedFrame/review.fps).toFixed(2)} 秒 · 帧 ${f.encodedFrame}</figcaption></figure>`).join('')}</div></div></div><details><summary>文字、颜色与动作安排</summary><table><tr><th>图层</th><th>文字</th><th>声明字体</th><th>字号 / 字重</th><th>字色</th></tr>${table}</table><pre>${esc(JSON.stringify({motion:s.motion,events:s.events,animations:s.animations},null,2))}</pre></details>${issues.length?`<p class="issue">设计到时间轴出现 ${issues.length} 项变化，逐项核对：</p><pre>${esc(JSON.stringify(issues,null,2))}</pre>`:''}${s.transition?`<h3>接 ${esc(s.transition.to)} · ${esc(s.transition.type)}</h3>${media(s.transition.path,true)}`:''}<p>待填写：字体与层级、主体尺度、重点字色、镜内变化、阅读节奏、转场连接、素材关联、听验与裁定。</p></section>`;
 }).join('');
 return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>参考与成片对照</title><style>body{margin:0 auto;padding:28px;max-width:1700px;background:#14151b;color:#eee;font:17px/1.7 -apple-system,sans-serif}h1,h2,h3{line-height:1.3}section{border-top:1px solid #444;padding:28px 0}.pair{display:grid;grid-template-columns:1fr 1.5fr;gap:24px}.frames{display:grid;grid-template-columns:repeat(3,1fr);gap:10px}img,video{width:100%;background:#000}figure{margin:0}figcaption{font-size:13px;color:#b6b6c4}a{color:#a1bdff}table{border-collapse:collapse;width:100%}td,th{padding:8px;border:1px solid #555;white-space:pre-wrap}pre{white-space:pre-wrap;overflow-wrap:anywhere;font-size:13px}.issue{color:#ffbd88}blockquote{border-left:3px solid #8470ff;padding-left:16px}@media(max-width:850px){.pair{grid-template-columns:1fr}.frames{grid-template-columns:repeat(2,1fr)}}</style><h1>原参考 · 分镜要求 · 实际成片</h1><p>所有成片帧与转场观察窗来自同一最终编码视频。抽取完成只代表证据已生成，视觉、动态、听验及用户认可仍待实际审阅。</p><p>视频 SHA-256：${esc(review.videoSha256)}<br>设计差异：${review.designDifferences.length} 项；未配对参考：${esc(review.missingReferenceIds.join('、')||'无')}。声明字体需结合真实渲染字体记录核对。</p><nav>${review.shots.map(s=>`<a href="#${esc(s.id)}">${esc(s.id)}</a>`).join(' · ')}</nav>${sections}</html>`;
}

export function generateVisualReview({timelineFile,videoPath,output,designPath,referenceIndexPath}){
 const t=json(timelineFile),base=path.dirname(path.resolve(timelineFile)),out=path.resolve(output),fps=t.frame?.fps??30;
 if(fs.existsSync(out))throw Error('对照输出目录已存在，请使用新目录');
 const probe=JSON.parse(execFileSync('ffprobe',['-v','error','-show_streams','-show_format','-of','json',videoPath],{encoding:'utf8',timeout:30000}));
 const stream=probe.streams.find(s=>s.codec_type==='video'),frames=Number(stream?.nb_frames);
 if(t.frame&&(stream?.width!==t.frame.width||stream?.height!==t.frame.height||Math.abs(Number(stream.r_frame_rate.split('/')[0])/Number(stream.r_frame_rate.split('/')[1])-fps)>.001))throw Error('编码画幅或帧率与时间轴不符');
 const checks=visualFramePlan(t,frames);
 const designFile=designPath??(t.visualReview?.designPath?local(base,t.visualReview.designPath):null);
 const refFile=referenceIndexPath??(t.visualReview?.referenceIndexPath?local(base,t.visualReview.referenceIndexPath):null);
 if(!referenceIndexPath&&refFile&&t.visualReview?.referenceIndexSha256&&sha(refFile)!==t.visualReview.referenceIndexSha256)throw Error('参考索引摘要不符');
 const design=designFile?json(designFile):null;
 if(!designPath&&designFile&&t.visualReview?.designSha256&&sha(designFile)!==t.visualReview.designSha256)throw Error('独立设计摘要不符');
 fs.mkdirSync(path.join(out,'frames'),{recursive:true});fs.mkdirSync(path.join(out,'transitions'));
 const videoDigest=sha(videoPath);
 for(const s of checks){
  for(const f of new Map(s.frames.map(f=>[f.path,f])).values())ffmpeg(['-ss',String(f.encodedFrame/fps),'-i',videoPath,'-frames:v','1',path.join(out,f.path)]);
  if(s.transition){const w=s.transition;ffmpeg(['-ss',String(w.startFrame/fps),'-i',videoPath,'-t',String((w.endFrame-w.startFrame)/fps),'-map','0:v:0','-map','0:a?','-c:v','libx264','-preset','veryfast','-crf','23','-pix_fmt','yuv420p','-c:a','aac','-movflags','+faststart',path.join(out,w.path)]);}
 }
 if(sha(videoPath)!==videoDigest)throw Error('抽帧期间原视频发生变化，请重新核对输入');
 const ids=new Set(t.shots.flatMap(s=>s.referenceIds)),references=referenceMedia(refFile,ids,out);
 pairReviewStates(checks,references,out,fps);
 const review={status:'awaiting_review',fps,videoSha256:videoDigest,timelineSha256:sha(timelineFile),designSha256:designFile?sha(designFile):null,designStatus:design?'已对照字段，实际画面待审':'缺少独立设计输入',referenceIds:[...ids],missingReferenceIds:[...ids].filter(id=>!references.some(r=>r.referenceId===id)),references,shots:checks,designDifferences:designDifferences(design,t),declaredFonts:t.visualReview?.fonts??[],fullWatching:'未验证',fullListening:'未验证',userApproval:'未确认'};
 fs.writeFileSync(path.join(out,'review.json'),JSON.stringify(review,null,2)+'\n');
 const url=path.relative(out,path.resolve(videoPath)).split(path.sep).map(part=>encodeURIComponent(part)).join('/');
 fs.writeFileSync(path.join(out,'index.html'),visualReviewHtml(review,url));
 return review;
}

if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const args=process.argv.slice(2),get=name=>{const i=args.indexOf(name);return i<0?undefined:args[i+1];};
 try{const timelineFile=get('--timeline'),videoPath=get('--video'),output=get('--out');if(!timelineFile||!videoPath||!output)throw Error('用法：node visual-review.mjs --timeline <时间轴> --video <成片> --out <新目录> [--design <独立设计>] [--reference-index <参考索引>]');const r=generateVisualReview({timelineFile,videoPath,output,designPath:get('--design'),referenceIndexPath:get('--reference-index')});process.stdout.write(JSON.stringify({status:r.status,shots:r.shots.length,designDifferences:r.designDifferences.length,overview:path.resolve(output,'index.html')})+'\n');}catch(e){process.stderr.write(e.message+'\n');process.exitCode=1;}
}
