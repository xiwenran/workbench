import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn,execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {compileTimeline} from './timeline.mjs';
import {archiveVisualInputs,generateVisualReview} from './visual-review.mjs';
const entry=fileURLToPath(new URL('./video.mjs',import.meta.url));
const hash=p=>createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const read=p=>JSON.parse(fs.readFileSync(p,'utf8'));
const library=fileURLToPath(new URL('../assets/scene-library/runtime.js',import.meta.url));
const catalogFile=fileURLToPath(new URL('../assets/scene-library/catalog.json',import.meta.url));
const catalog=()=>read(catalogFile);
export function createReferenceShot(id){
 const card=catalog().cards.find(c=>c.id===id&&c.template);
 if(!card)throw Error('没有已绑定的可编辑母版：'+id);
 if(hash(library)!==card.template.runtimeSha256)throw Error('母版实现已变化，需重新核对母版索引');
 const s=globalThis.IPSceneLibrary.referenceShot(id),t=card.template;
 return {...s,referenceIds:[t.reference.referenceId],referenceBinding:{templateId:id,implementationSha256:t.runtimeSha256,sourceSha256:t.sourceSha256,adaptationStatus:'awaiting_sample_review'},reviewStates:t.states.map(v=>({...v,referenceId:t.reference.referenceId}))};
}
function bindTemplateReferences(t,source,input){
 const cards=catalog().cards,refs=[];
 for(const s of t.shots){
  if(!s.referenceTemplate&&!s.referenceBinding)continue;
  const b=s.referenceBinding,card=cards.find(c=>c.id===b?.templateId&&c.template),tpl=card?.template;
  if(!tpl||s.referenceTemplate!==card.id||s.implementation!==card.id||b.implementationSha256!==hash(library)||b.implementationSha256!==tpl.runtimeSha256||b.sourceSha256!==tpl.sourceSha256)throw Error('母版绑定缺失或源码已变化：'+s.id);
  if(hash(path.resolve(path.dirname(catalogFile),tpl.source))!==tpl.sourceSha256)throw Error('母版原始实现摘要不符：'+s.id);
  if(!s.referenceIds.includes(tpl.reference.referenceId))throw Error('母版实际参考未绑定：'+s.id);
  refs.push({...tpl.reference,clip:path.resolve(path.dirname(catalogFile),tpl.reference.clip)});
 }
 if(!refs.length)return;
 const oldFile=t.visualReview?.referenceIndexPath?path.resolve(path.dirname(source),t.visualReview.referenceIndexPath):null;
 if(oldFile&&t.visualReview.referenceIndexSha256&&hash(oldFile)!==t.visualReview.referenceIndexSha256)throw Error('参考索引摘要不符');
 const old=oldFile?read(oldFile):{cues:[]};
 // Keep selected reference identities unique; a user index can add other reference windows.
 const cues=new Map((old.cues??[]).map(c=>[c.referenceId,{...c,...Object.fromEntries(['frame','clip'].filter(k=>c[k]).map(k=>[k,path.resolve(path.dirname(path.resolve(path.dirname(source),t.visualReview.referenceIndexPath)),c[k])]))}]));
 for(const r of refs){const prev=cues.get(r.referenceId);if(prev&&['clipSha256','start','end','clipStart'].some(k=>prev[k]!==r[k]))throw Error('参考编号发生冲突：'+r.referenceId);if(!prev)cues.set(r.referenceId,r);}
 const file=path.join(input,'resolved-reference-index.json');fs.writeFileSync(file,JSON.stringify({version:1,cues:[...cues.values()]},null,2)+'\n');
 t.visualReview={...t.visualReview,referenceIndexPath:file};delete t.visualReview.referenceIndexSha256;
}
function command(args){return new Promise((resolve,reject)=>{const p=spawn(process.execPath,[entry,...args],{stdio:'inherit'});p.on('error',reject);p.on('close',code=>code===0?resolve():reject(Error('视频步骤失败：'+args[0]+'，退出码 '+code)));});}

// Compiler validation is completed before any source file is copied into the delivery project.
export function prepareProject(source,output){
 const out=path.resolve(output);if(fs.existsSync(out))throw Error('完整工程输出已存在，请使用新目录');
 const generated=path.join(out,'generated');const receipt=compileTimeline(source,generated);
 const t=JSON.parse(fs.readFileSync(path.join(generated,'timeline.json'),'utf8'));
 const plan=JSON.parse(fs.readFileSync(path.join(generated,'project.json'),'utf8'));
 const input=path.join(out,'input');fs.mkdirSync(input);
 bindTemplateReferences(t,source,input);
 archiveVisualInputs(t,source,input);
 if(t.compositionPath)fs.copyFileSync(path.join(input,'compositions.html'),path.join(generated,'compositions.html'));
 if(t.compositionPath||t.visualReview?.fonts?.length)for(const s of plan.scenes)s.fingerprint=createHash('sha256').update(JSON.stringify([s.fingerprint,t.compositionSha256,t.visualReview?.fonts?.map(f=>f.sha256)])).digest('hex');
 const copy=(name,file)=>{const target=path.join(input,name);fs.copyFileSync(file,target);return '../input/'+name;};
 plan.audio.path=copy('narration'+path.extname(t.audio.path),path.resolve(generated,t.audio.path));t.audio.path=plan.audio.path;
 if(t.music){plan.music.path=copy('music'+path.extname(t.music.path),path.resolve(generated,t.music.path));t.music.path=plan.music.path;}
 fs.copyFileSync(source,path.join(input,'original-timeline.json'));
 fs.writeFileSync(path.join(input,'approved-copy.txt'),t.shots.map(s=>s.voiceText).join('\n\n')+'\n');
 fs.writeFileSync(path.join(generated,'timeline.json'),JSON.stringify(t,null,2)+'\n');
 fs.writeFileSync(path.join(generated,'timeline.js'),'window.TIMELINE='+JSON.stringify(t).replace(/</g,'\\u003c')+';\n');
 fs.writeFileSync(path.join(generated,'project.json'),JSON.stringify(plan,null,2)+'\n');
 const editable=structuredClone(t);editable.audio.path=t.audio.path.replace('../','');editable.audio.wordsPath='generated/words.json';
  if(editable.fonts)for(const f of editable.fonts)f.path='generated/'+f.path;
 if(editable.compositionPath)editable.compositionPath=editable.compositionPath.replace('../','');
 if(editable.visualReview)for(const key of ['designPath','referenceIndexPath'])if(editable.visualReview[key])editable.visualReview[key]=editable.visualReview[key].replace('../','');
 if(editable.visualReview?.fonts)for(const f of editable.visualReview.fonts)if(f.path)f.path='generated/'+f.path;
 if(editable.music)editable.music.path=t.music.path.replace('../','');
 if(editable.music?.cues)for(const c of editable.music.cues)c.path='generated/'+c.path;
 for(const a of Object.values(editable.assets))a.path='generated/'+a.path;
 fs.writeFileSync(path.join(out,'timeline.json'),JSON.stringify(editable,null,2)+'\n');
 const inputs={audio:{path:editable.audio.path,sha256:t.audio.sha256},words:{path:editable.audio.wordsPath,sha256:t.audio.wordsSha256},assets:Object.fromEntries(Object.entries(editable.assets).map(([k,a])=>[k,{path:a.path,sha256:a.sha256,source:a.source,sourceKind:a.sourceKind}]))};
 if(editable.music)inputs.music={path:editable.music.path,sha256:editable.music.sha256,cues:editable.music.cues};
 if(editable.compositionPath)inputs.composition={path:editable.compositionPath,sha256:editable.compositionSha256};
 if(editable.visualReview?.fonts?.length)inputs.fonts=editable.visualReview.fonts;
  if(editable.fonts?.length)inputs.renderFonts=editable.fonts;
 fs.writeFileSync(path.join(input,'input-index.json'),JSON.stringify({sourceTimelineSha256:hash(source),inputs},null,2)+'\n');
 fs.writeFileSync(path.join(out,'brief.md'),`# ${t.title}\n\n本工程由已提供的时间轴及锁定声音生成。唯一编辑入口为根目录 timeline.json，generated 为派生文件。\n\n旁白、计时与原始素材已保存到工程内，费用授权与用户认可仍按原制作简报核对。\n`);
 return {out,generated,timeline:t,receipt};
}
export function reviewChecks(timeline,encodedFrames){
 if(!Number.isSafeInteger(encodedFrames)||encodedFrames<1)throw Error('最终视频缺少实际帧数');
 return timeline.shots.map(s=>({id:s.id,startFrame:s.startFrame,endFrame:s.endFrame,checkFrames:s.reviewFrames??[s.startFrame,Math.floor((s.startFrame+s.endFrame)/2),s.endFrame-1],visual:'未验证',audio:'未验证',referenceIds:s.referenceIds,frames:[]})).map(s=>({...s,frames:s.checkFrames.map(frame=>({requestedFrame:frame,encodedFrame:Math.min(frame,encodedFrames-1),path:'frames/'+s.id+'-'+Math.min(frame,encodedFrames-1)+'.png'}))}));
}
export async function buildTimeline(source,output,{reuseDirectory,run=command}={}){
 const start=Date.now();const p=prepareProject(source,output);const stages=[];let exportedVideoSha256=null;
 const step=async(name,args)=>{await run(args);stages.push(name);};
 const manifest=path.join(p.generated,'project.json'),scenes=path.join(p.generated,'scenes'),render=path.join(p.out,'project-render.json'),final=path.join(p.out,'output');
 try{
  await step('web',['render-web',manifest,'--html',path.join(p.generated,'compositions.html'),'--out',scenes,...(reuseDirectory?['--reuse',path.resolve(reuseDirectory)]:[])]);
  await step('compatible',['prepare-clips',manifest,'--out',path.join(p.out,'assets/prepared'),'--plan',render]);
  await step('validate',['validate',render]);
  await step('video',['render',render,'--out',final]);
  const result=JSON.parse(fs.readFileSync(path.join(final,'receipt.json'),'utf8'));
  if(result.status!=='rendered'||result.decode!=='passed'||hash(path.join(final,'video.mp4'))!==result.videoSha256)throw Error('最终视频回执或文件摘要不符');
  exportedVideoSha256=result.videoSha256;
  const frame=p.timeline.delivery?.coverShot??p.timeline.shots[0].id,index=p.timeline.shots.findIndex(s=>s.id===frame);
  if(index<0)throw Error('封面镜头不存在：'+frame);
  fs.copyFileSync(path.join(final,'frames',String(index+1).padStart(2,'0')+'.png'),path.join(final,'cover.png'));
  const d=p.timeline.delivery??{};
  fs.writeFileSync(path.join(final,'publish-copy.md'),`# ${d.title??p.timeline.title}\n\n${d.body??'发布正文尚未确认，当前仅供审阅'}\n\n${(d.tags??[]).map(s=>'#'+s.replace(/^#/,'' )).join(' ')}\n`);
  const review=generateVisualReview({timelineFile:path.join(p.out,'timeline.json'),videoPath:path.join(final,'video.mp4'),output:path.join(p.out,'review')});stages.push('visual-review');
  const receipt={status:'exported_review_pending',stages,videoSha256:result.videoSha256,sourceTimelineSha256:p.receipt.sourceSha256,elapsedSeconds:(Date.now()-start)/1000,output:'output/video.mp4',preview:'output/preview.html',visualReview:'review/index.html',designDifferences:review.designDifferences.length,cover:'output/cover.png',copy:'output/publish-copy.md',portableProject:true,paidCalls:0,independentNewTopicReview:'未验证'};
  fs.writeFileSync(path.join(p.out,'receipt.json'),JSON.stringify(receipt,null,2)+'\n');return receipt;
 }catch(e){const exported=Boolean(exportedVideoSha256);fs.writeFileSync(path.join(p.out,'receipt.json'),JSON.stringify({status:exported?'exported_review_failed':'failed',videoStatus:exported?'exported_decode_passed':'incomplete_or_unverified',reviewStatus:'failed',videoSha256:exportedVideoSha256,completedStages:stages,error:e.message,paidCalls:0},null,2)+'\n');throw e;}
}

export function prepareSample(source,output,{fromShot,toShot}={}){
 const out=path.resolve(output);if(fs.existsSync(out))throw Error('样段输入目录已存在，请使用新路径');
 // The full source is validated first, including actual words, media and source hashes.
 const receipt=compileTimeline(source,path.join(out,'validated'));
 const original=read(source),base=path.dirname(path.resolve(source)),compiled=read(path.join(out,'validated/timeline.json'));
 const a=original.shots.findIndex(s=>s.id===fromShot),b=original.shots.findIndex(s=>s.id===toShot);
 if(a<0||b<a)throw Error('样段必须选择存在且顺序正确的连续镜头');
 const fps=original.frame.fps,start=original.shots[a].startFrame,end=original.shots[b].endFrame;
 const startSeconds=start/fps,endSeconds=b===original.shots.length-1?receipt.duration:end/fps;
 const words=read(path.join(out,'validated/words.json'));
 if(words.some(w=>w.start<startSeconds-.000001&&w.end>startSeconds+.000001||w.start<endSeconds-.000001&&w.end>endSeconds+.000001))throw Error('样段边界切开实际词单元，请选择包含完整发音的镜头范围');
 const selected=words.filter(w=>w.start>=startSeconds-.000001&&w.end<=endSeconds+.000001).map(w=>({...w,start:Math.max(0,+(w.start-startSeconds).toFixed(9)),end:+(w.end-startSeconds).toFixed(9)}));
 if(!selected.length)throw Error('所选样段没有实际词时序');
 const trim=(file,dest)=>execFileSync('ffmpeg',['-nostdin','-v','error','-i',file,'-af',`atrim=start=${startSeconds}:end=${endSeconds},asetpts=PTS-STARTPTS`,'-c:a','pcm_s16le',dest],{timeout:60000,stdio:['ignore','pipe','pipe']});
 const audio=path.join(out,'narration.wav');trim(path.resolve(base,original.audio.path),audio);
 const actual=Number(JSON.parse(execFileSync('ffprobe',['-v','error','-show_format','-of','json',audio],{encoding:'utf8'})).format.duration),frames=Math.ceil(actual*fps-1e-6);
 fs.writeFileSync(path.join(out,'words.json'),JSON.stringify(selected,null,2)+'\n');
 const t=structuredClone(original);t.assets??={};t.captions??=[];t.durationFrames=frames;t.audio={...t.audio,path:audio,sha256:hash(audio),wordsPath:path.join(out,'words.json'),wordsSha256:hash(path.join(out,'words.json'))};
 for(const v of Object.values(t.assets))v.path=path.resolve(base,v.path);
 for(const f of t.fonts??[])f.path=path.resolve(base,f.path);
 if(t.compositionPath)t.compositionPath=path.resolve(base,t.compositionPath);
 if(t.visualReview){for(const k of ['designPath','referenceIndexPath'])if(t.visualReview[k])t.visualReview[k]=path.resolve(base,t.visualReview[k]);for(const f of t.visualReview.fonts??[])if(f.path)f.path=path.resolve(base,f.path);}
 if(t.music){const dest=path.join(out,'music.wav');trim(path.resolve(out,'validated',compiled.music.path),dest);t.music={...t.music,path:dest,sha256:hash(dest)};delete t.music.cues;}
 t.shots=t.shots.slice(a,b+1).map(s=>({...s,startFrame:s.startFrame-start,endFrame:s.endFrame-start,events:(s.events??[]).map(e=>({...e,startFrame:e.startFrame-start,endFrame:e.endFrame-start})),animations:(s.animations??[]).map(v=>({...v,keyframes:v.keyframes.map(k=>({...k,frame:k.frame-start}))})),...(s.reviewFrames?{reviewFrames:s.reviewFrames.map(f=>f-start)}:{}),...(s.reviewStates?{reviewStates:s.reviewStates.map(v=>({...v,frame:v.frame-start}))}:{})}));
 t.shots.at(-1).endFrame=frames;t.shots.at(-1).transitionOut={type:'cut',durationFrames:0};
 t.captions=t.captions.filter(c=>c.startFrame<end&&c.endFrame>start).map(c=>({...c,startFrame:Math.max(0,c.startFrame-start),endFrame:Math.min(frames,c.endFrame-start)}));
 if(t.delivery?.coverShot&&!t.shots.some(s=>s.id===t.delivery.coverShot))delete t.delivery.coverShot;
 t.sample={sourceTimelineSha256:hash(source),sourceAudioSha256:original.audio.sha256,sourceWordsSha256:original.audio.wordsSha256,fromShot,toShot,startFrame:start,endFrame:end,sourceStartSeconds:startSeconds,sourceEndSeconds:endSeconds,voice:'原音轨截取，未变速或重新配音'};
 const file=path.join(out,'timeline.json');fs.writeFileSync(file,JSON.stringify(t,null,2)+'\n');return {file,sample:t.sample,duration:actual};
}
export async function buildSample(source,output,{fromShot,toShot,run}={}){
 const out=path.resolve(output);if(fs.existsSync(out))throw Error('样段工程已存在，请使用新目录');
 const selection=prepareSample(source,path.join(out,'selection'),{fromShot,toShot});
 const result=await buildTimeline(selection.file,path.join(out,'project'),{run});
 const r={...result,kind:'continuous_sample',sample:selection.sample};for(const k of ['output','visualReview','preview','cover','copy'])r[k]='project/'+result[k];fs.writeFileSync(path.join(out,'receipt.json'),JSON.stringify(r,null,2)+'\n');return r;
}
export function reviewProject(project,output){
 const root=path.resolve(project),video=path.join(root,'output/video.mp4'),previous=read(path.join(root,'output/receipt.json'));
 if(previous.status!=='rendered'||previous.decode!=='passed'||previous.videoSha256!==hash(video))throw Error('已有成片导出回执或摘要不符');
 const r=generateVisualReview({timelineFile:path.join(root,'timeline.json'),videoPath:video,output});
 const recovery={status:'exported_review_pending',videoSha256:r.videoSha256,review:path.resolve(output,'index.html'),previousReceiptSha256:fs.existsSync(path.join(root,'receipt.json'))?hash(path.join(root,'receipt.json')):null,rerendered:false,paidCalls:0};
 fs.writeFileSync(path.join(output,'recovery-receipt.json'),JSON.stringify(recovery,null,2)+'\n');return recovery;
}
