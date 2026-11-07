import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn,execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {compileTimeline} from './timeline.mjs';
const entry=fileURLToPath(new URL('./video.mjs',import.meta.url));
const hash=p=>createHash('sha256').update(fs.readFileSync(p)).digest('hex');
function command(args){return new Promise((resolve,reject)=>{const p=spawn(process.execPath,[entry,...args],{stdio:'inherit'});p.on('error',reject);p.on('close',code=>code===0?resolve():reject(Error('视频步骤失败：'+args[0]+'，退出码 '+code)));});}

// Compiler validation is completed before any source file is copied into the delivery project.
export function prepareProject(source,output){
 const out=path.resolve(output);if(fs.existsSync(out))throw Error('完整工程输出已存在，请使用新目录');
 const generated=path.join(out,'generated');const receipt=compileTimeline(source,generated);
 const t=JSON.parse(fs.readFileSync(path.join(generated,'timeline.json'),'utf8'));
 const plan=JSON.parse(fs.readFileSync(path.join(generated,'project.json'),'utf8'));
 const input=path.join(out,'input');fs.mkdirSync(input);
 const copy=(name,file)=>{const target=path.join(input,name);fs.copyFileSync(file,target);return '../input/'+name;};
 plan.audio.path=copy('narration'+path.extname(t.audio.path),path.resolve(generated,t.audio.path));t.audio.path=plan.audio.path;
 if(t.music){plan.music.path=copy('music'+path.extname(t.music.path),path.resolve(generated,t.music.path));t.music.path=plan.music.path;}
 fs.copyFileSync(source,path.join(input,'original-timeline.json'));
 fs.writeFileSync(path.join(input,'approved-copy.txt'),t.shots.map(s=>s.voiceText).join('\n\n')+'\n');
 fs.writeFileSync(path.join(generated,'timeline.json'),JSON.stringify(t,null,2)+'\n');
 fs.writeFileSync(path.join(generated,'timeline.js'),'window.TIMELINE='+JSON.stringify(t).replace(/</g,'\\u003c')+';\n');
 fs.writeFileSync(path.join(generated,'project.json'),JSON.stringify(plan,null,2)+'\n');
 const editable=structuredClone(t);editable.audio.path=t.audio.path.replace('../','');editable.audio.wordsPath='generated/words.json';
 if(editable.music)editable.music.path=t.music.path.replace('../','');
 if(editable.music?.cues)for(const c of editable.music.cues)c.path='generated/'+c.path;
 for(const a of Object.values(editable.assets))a.path='generated/'+a.path;
 fs.writeFileSync(path.join(out,'timeline.json'),JSON.stringify(editable,null,2)+'\n');
 const inputs={audio:{path:editable.audio.path,sha256:t.audio.sha256},words:{path:editable.audio.wordsPath,sha256:t.audio.wordsSha256},assets:Object.fromEntries(Object.entries(editable.assets).map(([k,a])=>[k,{path:a.path,sha256:a.sha256,source:a.source,sourceKind:a.sourceKind}]))};
 if(editable.music)inputs.music={path:editable.music.path,sha256:editable.music.sha256,cues:editable.music.cues};
 fs.writeFileSync(path.join(input,'input-index.json'),JSON.stringify({sourceTimelineSha256:hash(source),inputs},null,2)+'\n');
 fs.writeFileSync(path.join(out,'brief.md'),`# ${t.title}\n\n本工程由已提供的时间轴及锁定声音生成。唯一编辑入口为根目录 timeline.json，generated 为派生文件。\n\n旁白、计时与原始素材已保存到工程内，费用授权与用户认可仍按原制作简报核对。\n`);
 return {out,generated,timeline:t,receipt};
}
export function reviewChecks(timeline,encodedFrames){
 if(!Number.isSafeInteger(encodedFrames)||encodedFrames<1)throw Error('最终视频缺少实际帧数');
 return timeline.shots.map(s=>({id:s.id,startFrame:s.startFrame,endFrame:s.endFrame,checkFrames:s.reviewFrames??[s.startFrame,Math.floor((s.startFrame+s.endFrame)/2),s.endFrame-1],visual:'未验证',audio:'未验证',referenceIds:s.referenceIds,frames:[]})).map(s=>({...s,frames:s.checkFrames.map(frame=>({requestedFrame:frame,encodedFrame:Math.min(frame,encodedFrames-1),path:'frames/'+s.id+'-'+Math.min(frame,encodedFrames-1)+'.png'}))}));
}
export async function buildTimeline(source,output,{reuseDirectory,run=command}={}){
 const start=Date.now();const p=prepareProject(source,output);const stages=[];
 const step=async(name,args)=>{await run(args);stages.push(name);};
 const manifest=path.join(p.generated,'project.json'),scenes=path.join(p.generated,'scenes'),render=path.join(p.out,'project-render.json'),final=path.join(p.out,'output');
 try{
  await step('web',['render-web',manifest,'--html',path.join(p.generated,'compositions.html'),'--out',scenes,...(reuseDirectory?['--reuse',path.resolve(reuseDirectory)]:[])]);
  await step('compatible',['prepare-clips',manifest,'--out',path.join(p.out,'assets/prepared'),'--plan',render]);
  await step('validate',['validate',render]);
  await step('video',['render',render,'--out',final]);
  const result=JSON.parse(fs.readFileSync(path.join(final,'receipt.json'),'utf8'));
  if(result.status!=='rendered'||result.decode!=='passed'||hash(path.join(final,'video.mp4'))!==result.videoSha256)throw Error('最终视频回执或文件摘要不符');
  const frame=p.timeline.delivery?.coverShot??p.timeline.shots[0].id,index=p.timeline.shots.findIndex(s=>s.id===frame);
  if(index<0)throw Error('封面镜头不存在：'+frame);
  fs.copyFileSync(path.join(final,'frames',String(index+1).padStart(2,'0')+'.png'),path.join(final,'cover.png'));
  const d=p.timeline.delivery??{};
  fs.writeFileSync(path.join(final,'publish-copy.md'),`# ${d.title??p.timeline.title}\n\n${d.body??'发布正文尚未确认，当前仅供审阅'}\n\n${(d.tags??[]).map(s=>'#'+s.replace(/^#/,'' )).join(' ')}\n`);
  const review=path.join(p.out,'review');fs.mkdirSync(review);fs.mkdirSync(path.join(review,'frames'));
  const checks=reviewChecks(p.timeline,Number(result.media.streams.find(s=>s.codec_type==='video')?.nb_frames));
  for(const s of checks)for(const sample of new Map(s.frames.map(f=>[f.path,f])).values()){
    const target=path.join(review,sample.path);
    execFileSync('ffmpeg',['-nostdin','-v','error','-ss',String(sample.encodedFrame/30),'-i',path.join(final,'video.mp4'),'-frames:v','1',target],{timeout:30000,stdio:['ignore','pipe','pipe']});
    if(!fs.existsSync(target))throw Error('检查帧未实际生成：'+sample.path);
  }
  fs.writeFileSync(path.join(review,'review.json'),JSON.stringify({status:'awaiting_review',referenceIds:[...new Set(p.timeline.shots.flatMap(s=>s.referenceIds))],shots:checks,fullWatching:'未验证',fullListening:'未验证',userApproval:'未确认'},null,2)+'\n');
  const receipt={status:'exported_review_pending',stages,videoSha256:result.videoSha256,sourceTimelineSha256:p.receipt.sourceSha256,elapsedSeconds:(Date.now()-start)/1000,output:'output/video.mp4',preview:'output/preview.html',cover:'output/cover.png',copy:'output/publish-copy.md',portableProject:true,paidCalls:0,independentNewTopicReview:'未验证'};
  fs.writeFileSync(path.join(p.out,'receipt.json'),JSON.stringify(receipt,null,2)+'\n');return receipt;
 }catch(e){fs.writeFileSync(path.join(p.out,'receipt.json'),JSON.stringify({status:'failed',completedStages:stages,error:e.message,paidCalls:0},null,2)+'\n');throw e;}
}
