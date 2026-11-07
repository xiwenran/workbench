import fs from 'node:fs';import path from 'node:path';import {fileURLToPath,pathToFileURL} from 'node:url';import {createHash} from 'node:crypto';import {spawn} from 'node:child_process';

// Resolve the real source before relative lookups: user/global Skill symlinks
// and a different conversation cwd must lead to the same project tools.
const script=fs.realpathSync(fileURLToPath(import.meta.url)),skill=path.resolve(path.dirname(script),'..'),repo=path.resolve(skill,'../..');
const tools=path.join(repo,'tools/material-video');
const profiles={narrative:'narrative-reference',keynote:'keynote-reference'};
function referenceFor(args){const i=args.indexOf('--profile'),name=i<0?'narrative':args[i+1];if(!Object.hasOwn(profiles,name))throw Error('样例类型仅支持 narrative 或 keynote');return path.join(skill,'assets',profiles[name])}
const sha=b=>createHash('sha256').update(b).digest('hex');
function initProject(output,reference){
 const manifest=JSON.parse(fs.readFileSync(path.join(reference,'baseline.json'),'utf8'));
 for(const f of manifest.files){const p=path.resolve(reference,f.path);if(!p.startsWith(reference+path.sep)||sha(fs.readFileSync(p))!==f.sha256)throw Error('已认可基线缺失或变化：'+f.path)}
 const out=path.resolve(output);if(fs.existsSync(out))throw Error('项目目录已存在，请使用新目录');
 fs.mkdirSync(out,{recursive:true});for(const f of manifest.files.filter(f=>f.copy)){const dest=path.join(out,f.path);fs.mkdirSync(path.dirname(dest),{recursive:true});fs.copyFileSync(path.join(reference,f.path),dest)}
 fs.writeFileSync(path.join(out,'reference.json'),JSON.stringify({mode:'approved_example',approval:manifest.approval,acceptedVideoSha256:manifest.acceptedVideoSha256},null,2));
 return out;
}
function run(file,args){return new Promise((resolve,reject)=>{const proc=spawn(process.execPath,[file,...args],{stdio:'inherit',env:process.env});proc.on('error',reject);proc.on('close',code=>code?reject(Error('制作命令退出码：'+code)):resolve())})}
function mediaCommand(name,args,capture=false){return new Promise((resolve,reject)=>{const proc=spawn(name,args,{stdio:['ignore',capture?'pipe':'inherit','inherit']});let output='';if(capture)proc.stdout.on('data',b=>output+=b);proc.on('error',reject);proc.on('close',code=>code?reject(Error(name+' 退出码：'+code)):resolve(output))})}
async function prepareClips(source,output,planOutput){
 const file=fs.realpathSync(source),base=path.dirname(file),out=path.resolve(output),target=path.resolve(planOutput);
 const {validatePlan}=await import(pathToFileURL(path.join(tools,'manifest.mjs')));
 const raw=fs.readFileSync(file),plan=validatePlan(JSON.parse(raw));
 if(fs.existsSync(out)||fs.existsSync(target))throw Error('兼容片段和输出清单必须使用新路径');
 if(path.extname(target)!=='.json'||target===path.join(out,'receipt.json'))throw Error('新渲染清单应为独立 JSON 文件，不能占用兼容回执路径');
 const protectedPath=p=>/(?:^|\/)(?:\.git|\.ssh|\.env[^/]*|[^/]*(?:credentials|secrets)[^/]*)(?:\/|$)|\.(?:key|pem)$/i.test(p);
 const resolved={};for(const [id,a]of Object.entries(plan.assets)){const p=fs.realpathSync(path.resolve(base,a.path));if(protectedPath(p)||!['.png','.jpg','.jpeg','.webp','.svg','.mp4','.webm'].includes(path.extname(p).toLowerCase()))throw Error('素材路径或格式无效：'+id);resolved[id]=p}
 const audio=fs.realpathSync(path.resolve(base,plan.audio.path));if(protectedPath(audio))throw Error('受保护文件不能用作配音');
 fs.mkdirSync(out,{recursive:true});const records=[];
 const probe=async p=>JSON.parse(await mediaCommand('ffprobe',['-v','error','-select_streams','v:0','-show_entries','stream=profile,width,height,pix_fmt,color_range,r_frame_rate,nb_frames,duration','-of','json',p],true)).streams[0];
 for(const [id,a]of Object.entries(plan.assets)){
  const src=resolved[id];if(a.kind!=='video'){a.path=path.relative(path.dirname(target),src);continue}
  const dest=path.join(out,id+'.mp4'),before=await probe(src);
  await mediaCommand('ffmpeg',['-v','error','-i',src,'-an','-vf','scale=in_range=auto:out_range=full','-c:v','libx264','-profile:v','high','-preset','veryfast','-qp','1','-g','15','-keyint_min','15','-sc_threshold','0','-bf','0','-pix_fmt','yuv420p','-color_range','pc','-movflags','+faststart',dest]);
  const after=await probe(dest);
  if(['width','height','r_frame_rate'].some(k=>before[k]!==after[k])||(before.nb_frames&&after.nb_frames!==before.nb_frames)||Math.abs(+before.duration-+after.duration)>.001||after.profile!=='High'||after.color_range!=='pc')throw Error('兼容片段身份或时长不符：'+id);
  a.path=path.relative(path.dirname(target),dest);records.push({id,source:src,sourceSha256:sha(fs.readFileSync(src)),cacheSha256:sha(fs.readFileSync(dest)),before,after});
 }
 if(plan.music){
  const music=fs.realpathSync(path.resolve(base,plan.music.path));
  if(protectedPath(music))throw Error('受保护文件不能用作配乐');
  plan.music.path=path.relative(path.dirname(target),music);
 }
 plan.audio.path=path.relative(path.dirname(target),audio);fs.mkdirSync(path.dirname(target),{recursive:true});fs.writeFileSync(target,JSON.stringify(plan,null,2)+'\n',{flag:'wx'});
 fs.writeFileSync(path.join(out,'receipt.json'),JSON.stringify({sourcePlanSha256:sha(raw),recipe:'H.264 High, full range, GOP15, no B frames, QP1',records},null,2));console.log('兼容片段准备完成：'+records.length+' 项；渲染清单：'+target);
}
try{
 const [command,...args]=process.argv.slice(2);
 const additions=[...(fs.existsSync(path.join(repo,'bundle.json'))?[path.resolve(repo,'../bin')]:[]),path.dirname(process.execPath),...(process.platform==='darwin'?['/opt/homebrew/bin','/usr/local/bin']:[])].filter(p=>fs.existsSync(p));
 process.env.PATH=[...additions,process.env.PATH||''].join(path.delimiter);
 if(command==='init-content'){
  const i=args.indexOf('--out');if(i<0||!args[i+1])throw Error('init-content --out 新项目目录');
  const out=path.resolve(args[i+1]);if(fs.existsSync(out))throw Error('项目目录已存在，请使用新目录');
  fs.mkdirSync(out,{recursive:true});
  for(const name of ['input','audio','assets/originals','review'])fs.mkdirSync(path.join(out,name),{recursive:true});
  fs.copyFileSync(path.join(skill,'templates/production-brief.md'),path.join(out,'brief.md'));
  fs.writeFileSync(path.join(out,'timeline.json'),JSON.stringify({version:1,kind:'ip-material-timeline',title:'',frame:{width:1920,height:1080,fps:30},durationFrames:0,audio:{path:'',wordsPath:'',sha256:'',wordsSha256:'',startFrame:0},assets:{},shots:[],captions:[]},null,2)+'\n');
  fs.writeFileSync(path.join(out,'reference.json'),JSON.stringify({status:'needs_inputs',catalog:'skills/ip-material-video/references/layout-catalog.md',qualityReference:'docs/plans/video-reference-20261105/README.md'},null,2)+'\n');
  console.log('已建立空白内容工程，填写冻结文稿、实际音轨和时间轴后再编译：'+out);
 }else if(['doctor','validate','render','serve'].includes(command))await run(path.join(tools,'cli.mjs'),[command,...args]);
 else if(command==='render-web'){
  const html=args.indexOf('--html'),out=args.indexOf('--out');if(!args[0]||html<0||out<0)throw Error('render-web project.json --html 本地网页 --out 新片段目录 [--stills-only]');
  const {renderWeb}=await import(pathToFileURL(path.join(tools,'render-web.mjs')));const reuse=args.indexOf('--reuse');if(reuse>=0&&!args[reuse+1])throw Error('--reuse 缺少旧片段目录');const r=await renderWeb(args[0],args[html+1],args[out+1],args.includes('--stills-only'),{reuseDirectory:reuse<0?undefined:args[reuse+1]});console.log(JSON.stringify(r,null,2));
 }else if(command==='template-shot'){
  const o=args.indexOf('--out');if(!args[0]||o<0||!args[o+1])throw Error('template-shot opening|appfan --out 新镜头.json');
  const {createReferenceShot}=await import('./pipeline.mjs');const out=path.resolve(args[o+1]);fs.mkdirSync(path.dirname(out),{recursive:true});fs.writeFileSync(out,JSON.stringify(createReferenceShot(args[0]),null,2)+'\n',{flag:'wx'});console.log('已建立母版镜头，按本篇内容与实际声音适配：'+out);
 }else if(command==='sample-timeline'){
  const o=args.indexOf('--out'),a=args.indexOf('--from'),b=args.indexOf('--to');if(!args[0]||[o,a,b].some(i=>i<0||!args[i+1]))throw Error('sample-timeline timeline.json --from 起镜ID --to 止镜ID --out 新样段工程');
  const {buildSample}=await import('./pipeline.mjs');console.log(JSON.stringify(await buildSample(args[0],args[o+1],{fromShot:args[a+1],toShot:args[b+1]}),null,2));
 }else if(command==='review-timeline'){
  const o=args.indexOf('--out');if(!args[0]||o<0||!args[o+1])throw Error('review-timeline 完整输出工程 --out 新对照目录');
  const {reviewProject}=await import('./pipeline.mjs');console.log(JSON.stringify(reviewProject(args[0],args[o+1]),null,2));
 }else if(command==='build-timeline'){
  const o=args.indexOf('--out'),reuse=args.indexOf('--reuse');if(!args[0]||o<0||!args[o+1]||(reuse>=0&&!args[reuse+1]))throw Error('build-timeline timeline.json --out 新完整工程 [--reuse 旧网页片段目录]');
  const {buildTimeline}=await import('./pipeline.mjs');console.log(JSON.stringify(await buildTimeline(args[0],args[o+1],{reuseDirectory:reuse<0?undefined:args[reuse+1]}),null,2));
 }else if(command==='compile-timeline'){
  const o=args.indexOf('--out');if(!args[0]||o<0||!args[o+1])throw Error('compile-timeline timeline.json --out 新派生目录');
  const {compileTimeline}=await import('./timeline.mjs');console.log(JSON.stringify(compileTimeline(args[0],args[o+1]),null,2));
 }else if(command==='prepare-clips'){
  const o=args.indexOf('--out'),p=args.indexOf('--plan');if(!args[0]||o<0||!args[o+1]||p<0||!args[p+1])throw Error('prepare-clips project.json --out 新兼容片段目录 --plan 新渲染清单');
  await prepareClips(args[0],args[o+1],args[p+1]);
 }else if(command==='init'||command==='reproduce'){
  const i=args.indexOf('--out');if(i<0||!args[i+1])throw Error(command+' --out 新项目目录');
  const out=initProject(args[i+1],referenceFor(args));console.log('已创建已认可样例的独立副本：'+out+'；新选题请重新规划内容、分镜与图片。');
  if(command==='reproduce'){
   await run(script,['render-web',path.join(out,'project.json'),'--html',path.join(out,'compositions.html'),'--out',path.join(out,'scenes')]);
   await prepareClips(path.join(out,'project.json'),path.join(out,'compatible'),path.join(out,'project-render.json'));
   await run(script,['render',path.join(out,'project-render.json'),'--out',path.join(out,'final'),'--legacy-captions']);
  }
 }else if(command==='baseline')console.log(fs.readFileSync(path.join(referenceFor(args),'baseline.json'),'utf8'));
 else throw Error('命令：doctor | init --out 新项目 | reproduce --out 新项目 | init-content --out 新项目 | template-shot | sample-timeline | review-timeline | compile-timeline | build-timeline | render-web | prepare-clips | validate | render | serve | baseline');
}catch(e){console.error(e.message);process.exitCode=1}
