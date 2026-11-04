import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID,createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {XILI_HANDDRAW_PRESET as preset} from '../../packages/core/src/video-handdraw-preset.js';
import {renderVideo,validateVideoRenderInput} from '../../packages/core/src/video-renderer.js';
import {resolveVideoTool} from '../../packages/core/src/video-runtime.js';
import {VideoWorkspaceService} from '../../packages/core/src/video-workspace.js';
import {synthesizeVideoSpeech} from '../../packages/core/src/video-speech.js';
const execute=promisify(execFile),home=path.dirname(fileURLToPath(import.meta.url)),repo=path.resolve(home,'../..');
const [command,arg,...rest]=process.argv.slice(2);
const option=(name:string)=>{const i=rest.indexOf(name);return i<0?undefined:rest[i+1];};
const runtime=path.resolve(option('--runtime')??process.env.WORKBENCH_VIDEO_RUNTIME??repo);
const project=path.resolve(arg??'.');
const json=async(file:string)=>JSON.parse(await fs.readFile(file,'utf8'));
async function currentRuntime(){
 for(const file of ['render-handdraw.py','handdraw_notebook.py','render-native.mjs','render-common.mjs','render-autopilot.mjs','production-output.mjs']){
  const digest=(p:string)=>fs.readFile(p).then(b=>createHash('sha256').update(b).digest('hex'));
  if(await digest(path.join(runtime,'scripts/video',file))!==await digest(path.join(repo,'scripts/video',file)))throw Error('视频运行组件与当前源码不一致，请准备对应版本资源；不能直接使用旧安装包的渲染器');
 }
}
async function owned(base:string,relative:string){
 if(typeof relative!=='string'||path.isAbsolute(relative)||relative.includes('\\')||relative.split('/').some(s=>!s||s==='.'||s==='..'||/^(\.env.*|\.git|\.ssh|.*credentials.*|.*secrets.*)$/i.test(s)))throw Error('素材必须是项目内普通相对路径');
 let at=base;for(const part of relative.split('/')){at=path.join(at,part);if((await fs.lstat(at)).isSymbolicLink())throw Error('素材不可为符号链接');}
 const real=await fs.realpath(at);if(!real.startsWith((await fs.realpath(base))+path.sep)||(await fs.stat(real)).isDirectory())throw Error('素材越界或不是文件');return real;
}
async function script(name:string){
 await currentRuntime();
 const python=await resolveVideoTool('python3',runtime),ffmpeg=await resolveVideoTool('ffmpeg',runtime);
 const {stdout}=await execute(python,[path.join(home,name),project],{cwd:repo,timeout:180000,maxBuffer:4*1024*1024,env:{...process.env,PYTHONDONTWRITEBYTECODE:'1',VIDEO_PYTHON_PACKAGES:path.join(runtime,'video/python-packages'),VIDEO_RESOURCE_ROOT:repo,VIDEO_FFMPEG:ffmpeg}});process.stdout.write(stdout);
}
async function importWorkbench(){
 await currentRuntime();
 const workspace=path.resolve(rest[0]??''),projectId=option('--project-id');if(!rest[0]||!projectId)throw Error('import 需要工作台项目目录和 --project-id，编号应来自实际项目');
 const manifestPath=path.join(project,'manifest.json'),m=await json(manifestPath);await validateVideoRenderInput({projectRoot:project,manifestPath,runtimeRoot:runtime,renderer:'handdraw'});
 if(m.width!==preset.width||m.height!==preset.height||!Array.isArray(m.actions)||!m.actions.length||!Array.isArray(m.captions)||!m.captions.length||!m.hand?.path)throw Error('导入需要完整的1600×900统一手绘清单');
 const service=new VideoWorkspaceService({getProject:async(id)=>{if(id!==projectId)throw Error('项目编号不符');return {path:workspace};},runtimeRoot:runtime,fonts:{hand:await owned(project,m.font??m.captionFont),caption:await owned(project,m.captionFont)}});
 let d=await service.create(projectId,{title:m.title??'统一手绘视频',template:'handdraw',targetSeconds:Math.min(1800,m.captions.at(-1).end)});
 try{
  const files=new Set<string>([...m.actions.flatMap((a:any)=>[a.path,...(a.outlineMask?[a.outlineMask]:[])]),m.hand.path,...(m.overlays??[]).filter((l:any)=>l.kind==='image').map((l:any)=>l.path)]);const map=new Map<string,string>();
  for(const rel of files){d=await service.addAsset(projectId,d.id,{revision:d.revision,kind:'image',filename:path.basename(rel),bytes:await fs.readFile(await owned(project,rel))});map.set(rel,d.assets.at(-1)!.id);}
  const info=await fs.readFile(path.join(project,'project-info.json'),'utf8').then(JSON.parse).catch(e=>{if(e.code==='ENOENT')return null;throw e;});
  for(const rel of info?.references??[]){d=await service.addAsset(projectId,d.id,{revision:d.revision,kind:'image',filename:path.basename(rel),bytes:await fs.readFile(await owned(project,rel)),reference:true});}
  const audio=await owned(project,m.voice.path);if(m.voice.tail||m.voice.lead)throw Error('导入前请把片头/片尾留白写入真实音轨，避免估算时间');
  const probe=await resolveVideoTool('ffprobe',runtime),duration=Number(JSON.parse((await execute(probe,['-v','error','-show_entries','format=duration','-of','json',audio])).stdout).format.duration);
  d=await service.addAsset(projectId,d.id,{revision:d.revision,kind:'audio',filename:path.basename(audio),bytes:await fs.readFile(audio)});
  if(m.music){
   const music=await owned(project,m.music.path);
   d=await service.addAsset(projectId,d.id,{revision:d.revision,kind:'audio',filename:path.basename(music),bytes:await fs.readFile(music),music:true});
   if(m.music.gain!==undefined)d=await service.update(projectId,d.id,{revision:d.revision,music:{assetId:d.music!.assetId,gain:m.music.gain}});
  }
  const mapped=(file:string)=>{const id=map.get(file);if(!id)throw Error('素材未登记');return id;};
  for(const rel of new Set<string>((m.overlays??[]).filter((l:any)=>l.kind==='waveform').map((l:any)=>l.path))){d=await service.addAsset(projectId,d.id,{revision:d.revision,kind:'audio',filename:path.basename(rel),bytes:await fs.readFile(await owned(project,rel)),reference:true});map.set(rel,d.assets.at(-1)!.id);}
  const actions=m.actions.map((a:any,i:number)=>({...((a.settleFrame)?{settleFrame:a.settleFrame,settleEnd:a.settleEnd}:{}),id:a.id??`action-${i}`,assetId:mapped(a.path),...(a.title?{title:a.title}:{}),...(a.crop?{drawingSourceRect:a.crop}:{}),...(a.polygon?{drawingSourcePolygon:a.polygon}:{}),...(a.outlineMask?{outlineAssetId:mapped(a.outlineMask)}:{}),start:a.start,end:a.end,sceneEnd:a.sceneEnd,drawingFrame:{x:a.x/m.width,y:a.y/m.height,w:a.w/m.width,h:a.h/m.height},drawingParts:a.parts,drawingSpeed:a.drawingSpeed??preset.drawing.speed,drawingPlaybackRate:a.drawingPlaybackRate??preset.drawing.playbackRate}));
  const {path:handPath,...handCalibration}=m.hand;
  d=await service.update(projectId,d.id,{revision:d.revision,shots:[{id:randomUUID(),narration:m.captions.map((c:any)=>c.text).join(''),imagePrompt:'统一IP手绘情境',seconds:duration}],captions:m.captions,drawingActions:actions,drawingOverlays:(m.overlays??[]).map((l:any)=>{const {path:material,...value}=l;return {...value,...(material?{assetId:mapped(material)}:{})};}),drawingLabels:(m.labels??[]).map((l:any)=>({...l,x:l.x/m.width,y:l.y/m.height})),drawingStyle:{preset:preset.id,layout:m.layout,hand:{...handCalibration,assetId:mapped(handPath)}}});
  const reopened=await service.get(projectId,d.id);if(JSON.stringify(reopened.drawingStyle)!==JSON.stringify(d.drawingStyle))throw Error('保存重开预设不一致');
  const receipt={projectId,videoId:d.id,revision:d.revision,directory:path.join(workspace,'video',d.id),savedAndReopened:true};await fs.writeFile(path.join(project,'workbench-import.json'),JSON.stringify(receipt,null,2));console.log(JSON.stringify(receipt));
 }finally{await service.dispose();}
}
if(command==='init'){
 if(!arg)throw Error('init 需要新项目目录');await fs.mkdir(project,{recursive:false});await fs.mkdir(path.join(project,'assets'));
 for(const name of ['ip-hand.png','ip-anchor.png','identity.png','style.png'])await fs.copyFile(path.join(home,'assets',name),path.join(project,'assets',name));
 await fs.copyFile(path.join(repo,'vendor/video/fonts/NotoSansSC-Regular.ttf'),path.join(project,'assets/font.ttf'));
 await fs.copyFile(path.join(repo,'vendor/video/fonts/NotoSansSC-Regular.ttf.OFL.txt'),path.join(project,'assets/font.OFL.txt'));
 await fs.writeFile(path.join(project,'preset.json'),JSON.stringify(preset,null,2));await fs.writeFile(path.join(project,'narration.json'),'[[]]\n');await fs.writeFile(path.join(project,'scenes.json'),'[]\n');
 await fs.writeFile(path.join(project,'project-info.json'),JSON.stringify({version:1,title:option('--title')??'新手绘选题',references:['assets/ip-anchor.png','assets/identity.png','assets/style.png']},null,2));
 for(const file of ['README.md','prompt-template.md'])await fs.copyFile(path.join(home,file),path.join(project,file));
 console.log(JSON.stringify({status:'initialized_not_render_ready',directory:project,next:'按README补齐narration.json和scenes.json，先语音后画面'}));
}else if(command==='speech'){
 await currentRuntime();const groups=await json(path.join(project,'narration.json'));
 if(!Array.isArray(groups)||!groups.length||groups.some(p=>!Array.isArray(p)||!p.length))throw Error('旁白需要非空语义短语分组');
 const phrases=groups.flat().map((item:any)=>typeof item==='string'?{spoken:item,caption:item}:item);
 if(phrases.some((p:any)=>typeof p?.spoken!=='string'||!p.spoken.trim()||typeof p.caption!=='string'||!p.caption.trim()||p.caption.length>40))throw Error('每条旁白和字幕应为非空语义短语');
 const result=await synthesizeVideoSpeech({projectRoot:project,runtimeRoot:runtime,profile:preset.id,shots:phrases.map((p:any)=>({id:randomUUID(),narration:p.spoken,imagePrompt:'配音短语'})),captionOverrides:phrases.map((p:any)=>p.caption)});
 await fs.copyFile(result.audioPath,path.join(project,'voice.wav'));let cursor=0,index=0;const segments=groups.map((g:any[],i:number)=>{const start=cursor;for(const _ of g)cursor+=result.shotSeconds[index++]!;return {index:i+1,start,end:cursor};});
 await fs.writeFile(path.join(project,'speech.json'),JSON.stringify({...result,audioPath:'voice.wav',alignmentPath:path.relative(project,result.alignmentPath).split(path.sep).join('/'),segments,alignment:'core synthesized phrase PCM boundaries'},null,2));console.log(JSON.stringify({duration:result.duration,captions:result.captions.length,speechSettings:result.speechSettings}));
}
else if(command==='prepare'){await script('prepare.py');}
else if(command==='export'){
 if(!rest[0])throw Error('export 需要新的导出目录');const target=path.resolve(rest[0]);if(target===project||target.startsWith(project+path.sep))throw Error('导出目录应位于制作项目之外');
 const raw=await fs.readFile(await owned(project,'manifest.json')),m=JSON.parse(raw.toString('utf8'));if(m.style!=='HANDDRAW'||m.version!==1)throw Error('仅导出手绘制作项目');
 const files=new Set<string>(['manifest.json',m.voice.path,m.captionFont,...(m.music?[m.music.path]:[]),...(m.overlays??[]).filter((l:any)=>l.path).map((l:any)=>l.path),...(m.font?[m.font]:[]),...(m.hand?.path?[m.hand.path]:[]),...m.actions.flatMap((a:any)=>[a.path,...(a.outlineMask?[a.outlineMask]:[]),...(a.context?.path?[a.context.path]:[])])]);
 for(const rel of ['project-info.json','preset.json','narration.json','scenes.json','speech.json','README.md','prompt-template.md','font.OFL.txt','assets/font.OFL.txt','accepted-preview.mp4']){try{await fs.lstat(path.join(project,rel));files.add(rel);}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}}
 if(files.has('project-info.json'))for(const rel of (await json(await owned(project,'project-info.json'))).references??[])files.add(rel);
 const sources=new Map<string,string>();for(const rel of files)sources.set(rel,await owned(project,rel));await fs.mkdir(target);const hashes:Record<string,string>={};
 for(const [rel,source] of sources){const dest=path.join(target,rel);await fs.mkdir(path.dirname(dest),{recursive:true});await fs.copyFile(source,dest);hashes[rel]=createHash('sha256').update(await fs.readFile(dest)).digest('hex');if(hashes[rel]!==createHash('sha256').update(await fs.readFile(source)).digest('hex'))throw Error('导出时素材发生变化，请保持项目静止后换新目录重试');}
 if(!raw.equals(await fs.readFile(path.join(project,'manifest.json'))))throw Error('导出时清单发生变化，请保持项目静止后换新目录重试');
 await fs.writeFile(path.join(target,'checksums.json'),JSON.stringify({files:hashes,runtimeBundled:false,cachesIncluded:false},null,2));console.log(JSON.stringify({status:'portable_inputs_exported',directory:target,files:files.size,runtimeBundled:false,cachesIncluded:false}));
}
else if(command==='render'){
 await currentRuntime();
 const result=await renderVideo({projectRoot:project,manifestPath:path.join(project,'manifest.json'),runtimeRoot:runtime,renderer:'handdraw',runId:randomUUID(),...(option('--preview')?{previewSeconds:Number(option('--preview'))}:{})});
 await fs.writeFile(path.join(project,'latest-render.json'),JSON.stringify(result,null,2));console.log(JSON.stringify(result));
}else if(command==='import'){await importWorkbench();}
else if(command==='doctor'){
 await currentRuntime();
 const python=await resolveVideoTool('python3',runtime);await resolveVideoTool('ffmpeg',runtime);await resolveVideoTool('ffprobe',runtime);
 const {stdout}=await execute(python,['-B','-c',"import sys;sys.path.insert(0,sys.argv[1]);import PIL,numpy,scipy,fontTools,requests;print('dependencies-ready')",path.join(runtime,'video/python-packages')]);console.log(JSON.stringify({platform:process.platform,arch:process.arch,runtime,check:stdout.trim(),guarantee:'仅检查本机依赖，不代表其他系统实机通过'}));
}else throw Error('用法：node --import tsx tools/handdraw-production/cli.ts init|speech|prepare|render|import|export|doctor <项目目录> [--runtime 运行资源目录]');
