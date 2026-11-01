import fs from 'node:fs';import path from 'node:path';import {fileURLToPath,pathToFileURL} from 'node:url';import {createHash} from 'node:crypto';import {spawn} from 'node:child_process';

// Resolve the real source before relative lookups: user/global Skill symlinks
// and a different conversation cwd must lead to the same project tools.
const script=fs.realpathSync(fileURLToPath(import.meta.url)),skill=path.resolve(path.dirname(script),'..'),repo=path.resolve(skill,'../..');
const tools=path.join(repo,'tools/material-video'),reference=path.join(skill,'assets/keynote-reference');
const sha=b=>createHash('sha256').update(b).digest('hex');
function initProject(output){
 const manifest=JSON.parse(fs.readFileSync(path.join(reference,'baseline.json'),'utf8'));
 for(const f of manifest.files){const p=path.resolve(reference,f.path);if(!p.startsWith(reference+path.sep)||sha(fs.readFileSync(p))!==f.sha256)throw Error('已认可基线缺失或变化：'+f.path)}
 const out=path.resolve(output);if(fs.existsSync(out))throw Error('项目目录已存在，请使用新目录');
 fs.mkdirSync(out,{recursive:true});for(const f of manifest.files.filter(f=>f.copy)){const dest=path.join(out,f.path);fs.mkdirSync(path.dirname(dest),{recursive:true});fs.copyFileSync(path.join(reference,f.path),dest)}
 fs.writeFileSync(path.join(out,'reference.json'),JSON.stringify({mode:'approved_example',approval:manifest.approval,acceptedVideoSha256:manifest.acceptedVideoSha256},null,2));
 return out;
}
function run(file,args){return new Promise((resolve,reject)=>{const proc=spawn(process.execPath,[file,...args],{stdio:'inherit',env:process.env});proc.on('error',reject);proc.on('close',code=>code?reject(Error('制作命令退出码：'+code)):resolve())})}
try{
 const [command,...args]=process.argv.slice(2);
 const additions=[...(fs.existsSync(path.join(repo,'bundle.json'))?[path.resolve(repo,'../bin')]:[]),path.dirname(process.execPath),...(process.platform==='darwin'?['/opt/homebrew/bin','/usr/local/bin']:[])].filter(p=>fs.existsSync(p));
 process.env.PATH=[...additions,process.env.PATH||''].join(path.delimiter);
 if(['doctor','validate','render','serve'].includes(command))await run(path.join(tools,'cli.mjs'),[command,...args]);
 else if(command==='render-web'){
  const html=args.indexOf('--html'),out=args.indexOf('--out');if(!args[0]||html<0||out<0)throw Error('render-web project.json --html 本地网页 --out 新片段目录 [--stills-only]');
  const {renderWeb}=await import(pathToFileURL(path.join(tools,'render-web.mjs')));const r=await renderWeb(args[0],args[html+1],args[out+1],args.includes('--stills-only'));console.log(JSON.stringify(r,null,2));
 }else if(command==='init'||command==='reproduce'){
  const i=args.indexOf('--out');if(i<0||!args[i+1])throw Error(command+' --out 新项目目录');
  const out=initProject(args[i+1]);console.log('已创建已认可样例的独立副本：'+out+'；新选题请重新规划内容、分镜与图片。');
  if(command==='reproduce'){
   await run(script,['render-web',path.join(out,'project.json'),'--html',path.join(out,'compositions.html'),'--out',path.join(out,'scenes')]);
   await run(script,['render',path.join(out,'project.json'),'--out',path.join(out,'final')]);
  }
 }else if(command==='baseline')console.log(fs.readFileSync(path.join(reference,'baseline.json'),'utf8'));
 else throw Error('命令：doctor | init --out 新项目 | reproduce --out 新项目 | render-web | validate | render | serve | baseline');
}catch(e){console.error(e.message);process.exitCode=1}
