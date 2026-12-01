import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {prepareWindowsVideo} from './windows-runtime-video.mjs';
const execute=promisify(execFile);
const repository=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const filtered=source=>!['__pycache__','.DS_Store'].includes(path.basename(source))&&!/\.(?:pyc|pyo)$/.test(source);
export const videoSourceFiles=Object.entries({
  'scripts/video':['controlled-render.ts','production-output.mjs','render-autopilot.mjs','render-common.mjs','render-handdraw.py','handdraw_notebook.py','render-native.mjs','render-material.mjs'],
  'tools/handdraw-production/assets':['ip-hand.png','ip-anchor.png','identity.png','style.png'],
  'skills/ip-handdraw-video':['SKILL.md','references/common-production.md','references/handdraw-notebook.md'],
  'vendor/video':['README.md','character-references.json','runtime-lock.json','upstream-lock.json'],
  'vendor/video/fonts':['LXGWWenKai-Regular.ttf','LXGWWenKai-Regular.ttf.OFL.txt','NotoSansSC-Regular.ttf','NotoSansSC-Regular.ttf.OFL.txt','manifest.json'],
  'vendor/video/handdraw':['LICENSE','assets/hands/catalog.json','assets/hands/navy.png','assets/hanzi/gb2312-strokes.json.xz','assets/hanzi/ARPHICPL.TXT','assets/hanzi/NOTICE.txt'],
  'vendor/video/handdraw/scripts':['aspect_ratio.py','caption_assets.py','fonts.py','hand_assets.py','handwriting.py','hosted_assets.py','illustration_layers.py','line_drawing.py','line_topology.py','lineart_gate.py','motion_profile.py','paint_motion.py','stroke_assets.py','stroke_paths.py','video_renderer.py','watermark_assets.py'],
  'vendor/video/stickman':['LICENSE','scripts/autopilot-core.mjs','scripts/autopilot-render.mjs'],
  'vendor/video/stickman/assets/b1':['LUCIDE-LICENSE.txt','calendar-crayon.png','camera-handdrawn.png','character-pose-sheet-v6.png','clapper-crayon.png','idea-bulb-crayon.png','idea-note-crayon.png','open-source-crayon.png','script-page-crayon.png','youtube-crayon.png'],
  'vendor/video/stickman/assets/fonts':['Caveat.ttf','NotoSans.ttf','OFL-Caveat.txt','OFL-NotoSans.txt']
}).flatMap(([directory,files])=>files.map(file=>`${directory}/${file}`)).sort();
export function validateVideoSourceEntries(entries){
  if(JSON.stringify([...entries].sort())!==JSON.stringify(videoSourceFiles))throw new Error('视频固定源码资源含缺项或清单外文件');
}
export async function verifyVideoSources(root){
  const files=[];
  async function walk(relative){
    const file=path.join(root,relative),stat=await fs.lstat(file);
    if(stat.isSymbolicLink())throw new Error('视频源码资源含符号链接');
    if(stat.isDirectory())for(const name of await fs.readdir(file)){if(filtered(name))await walk(`${relative}/${name}`);}
    else if(stat.isFile())files.push(relative);
    else throw new Error('视频源码资源不是普通文件');
  }
  for(const directory of ['scripts/video','vendor/video','tools/handdraw-production/assets','skills/ip-handdraw-video'])await walk(directory);
  validateVideoSourceEntries(files);
}

/** Build only the local video resources; never install global dependencies. */
export async function prepareVideoRuntime({sourceRoot=repository,dependencyRoot=repository,resourceRoot,platform=process.platform,arch=process.arch,pythonExecutable,pythonForExtraction='python3',cacheRoot=path.join(repository,'.tmp/video-runtime-downloads'),reuseTools=false}){
  if(!path.isAbsolute(resourceRoot)||path.resolve(resourceRoot)===path.resolve(sourceRoot))throw new Error('视频运行资源须使用独立绝对目录');
  await verifyVideoSources(sourceRoot);
  const lock=JSON.parse(await fs.readFile(path.join(sourceRoot,'vendor/video/runtime-lock.json'),'utf8'));
  const target=`${platform}-${arch}`,configuration=lock.targets[target];
  const marker=path.join(resourceRoot,'video/runtime-manifest.json');
  try{await fs.access(marker);throw new Error('视频运行资源目录已有清单，请验证或使用新的构建目录');}catch(error){if(error.code!=='ENOENT')throw error;}
  await fs.cp(path.join(sourceRoot,'scripts/video'),path.join(resourceRoot,'scripts/video'),{recursive:true,filter:filtered});
  await fs.cp(path.join(sourceRoot,'vendor/video'),path.join(resourceRoot,'vendor/video'),{recursive:true,filter:filtered});
  for(const directory of ['tools/handdraw-production/assets','skills/ip-handdraw-video'])await fs.cp(path.join(sourceRoot,directory),path.join(resourceRoot,directory),{recursive:true,filter:filtered});
  await fs.mkdir(path.dirname(marker),{recursive:true});
  if(!configuration){await fs.writeFile(marker,JSON.stringify({version:1,target,available:false,reason:'视频组件尚未准备此系统版本'},null,2)+'\n',{flag:'wx'});return;}
  if(target==='win32-x64')return prepareWindowsVideo({resourceRoot,dependencyRoot,configuration,lock,cacheRoot,pythonForExtraction});
  if(platform!==process.platform||arch!==process.arch)throw new Error('当前视频运行资源须在目标系统准备');
  const python=pythonExecutable??path.join(resourceRoot,configuration.pythonSource);
  const version=await execute(python,['-I','-B','-c','import platform;print(platform.python_version())'],{timeout:10000});
  if(version.stdout.trim()!==configuration.pythonVersion)throw new Error('视频 Python 与固定版本不一致');
  const canvas=JSON.parse(await fs.readFile(path.join(dependencyRoot,'node_modules/@napi-rs/canvas/package.json'),'utf8'));
  if(canvas.version!==lock.canvasVersion)throw new Error('视频 Canvas 与固定版本不一致');
  for(const name of ['canvas',`canvas-${target}`])await fs.cp(path.join(dependencyRoot,'node_modules/@napi-rs',name),path.join(resourceRoot,'node_modules/@napi-rs',name),{recursive:true,filter:filtered});
  await fs.mkdir(cacheRoot,{recursive:true});await fs.mkdir(path.join(resourceRoot,'bin'),{recursive:true});
  async function download(name,url,expected){
    const file=path.join(cacheRoot,name);let bytes;
    try{bytes=await fs.readFile(file);}catch(error){if(error.code!=='ENOENT')throw error;}
    if(!bytes){const response=await fetch(url,{signal:AbortSignal.timeout(180000)});if(!response.ok)throw new Error(`视频资源下载失败：HTTP ${response.status}`);bytes=Buffer.from(await response.arrayBuffer());if(sha(bytes)!==expected)throw new Error('视频资源下载摘要不一致');await fs.writeFile(file,bytes,{flag:'wx'});}
    if(sha(bytes)!==expected)throw new Error('视频资源缓存摘要不一致');return file;
  }
  for(const [name,tool] of Object.entries(configuration.tools)){
    const output=path.join(resourceRoot,'bin',name);
    if (!reuseTools) {
      const archive=await download(`${name}-${tool.archiveSha256}.zip`,tool.url,tool.archiveSha256);
      const script="import sys,zipfile,pathlib; z=zipfile.ZipFile(sys.argv[1]); i=z.getinfo(sys.argv[2]); assert i.file_size<200*1024*1024; pathlib.Path(sys.argv[3]).write_bytes(z.read(i))";
      await execute(python,['-I','-B','-c',script,archive,tool.entry,output],{timeout:30000});
    } else if (await fs.realpath(output) !== output) {
      throw new Error('已有视频程序指向随包目录外');
    }
    if(sha(await fs.readFile(output))!==tool.binarySha256)throw new Error('视频程序解包摘要不一致');await fs.chmod(output,0o755);
    const {stdout}=await execute(output,['-L'],{timeout:10000,maxBuffer:65536});await fs.writeFile(path.join(resourceRoot,'video',`${name}-LICENSE.txt`),stdout);
  }
  const wheels=[];
  for(const wheel of configuration.pythonWheels)wheels.push(await download(wheel.filename,wheel.url,wheel.sha256));
  const packages=path.join(resourceRoot,'video/python-packages');await fs.mkdir(packages,{recursive:true});
  await execute(python,['-I','-B','-m','pip','--isolated','--disable-pip-version-check','--no-cache-dir','install','--no-index','--no-deps','--no-compile','--target',packages,...wheels],{timeout:180000,maxBuffer:1024*1024});
  for(const entry of await fs.readdir(packages))if(entry.endsWith('.dist-info')){
    const file=path.join(packages,entry,'direct_url.json');let value;
    try{value=JSON.parse(await fs.readFile(file,'utf8'));}catch(error){if(error.code==='ENOENT')continue;throw error;}
    const original=configuration.pythonWheels.find(w=>value.url?.endsWith('/'+w.filename));
    if(!original)throw new Error('视频依赖来源元数据无法匹配固定下载');
    await fs.writeFile(file,JSON.stringify({url:original.url,archive_info:{hash:`sha256=${original.sha256}`}}));
  }
  const probe="import sys;sys.path.insert(0,sys.argv[1]);import PIL,numpy,scipy,fontTools,requests;print('video-python-ready')";
  const checked=await execute(python,['-I','-B','-c',probe,packages],{timeout:30000,env:{...process.env,PYTHONDONTWRITEBYTECODE:'1'}});
  if(checked.stdout.trim()!=='video-python-ready')throw new Error('视频 Python 组件未就绪');
  const files={};
  async function inventory(relative){for(const entry of (await fs.readdir(path.join(resourceRoot,relative),{withFileTypes:true})).sort((a,b)=>a.name.localeCompare(b.name))){const rel=`${relative}/${entry.name}`;if(!filtered(rel))continue;if(entry.isSymbolicLink())throw new Error('视频资源含符号链接');if(entry.isDirectory())await inventory(rel);else if(entry.isFile())files[rel]=sha(await fs.readFile(path.join(resourceRoot,rel)));}}
  for(const directory of ['scripts/video','vendor/video','tools/handdraw-production/assets','skills/ip-handdraw-video','node_modules/@napi-rs','video/python-packages','bin'])await inventory(directory);
  for(const name of ['ffmpeg','ffprobe']){const relative=`video/${name}-LICENSE.txt`;files[relative]=sha(await fs.readFile(path.join(resourceRoot,relative)));}
  const bundledPython = path.relative(resourceRoot, python);
  const pythonInManifest = !path.isAbsolute(bundledPython) && !bundledPython.split(path.sep).includes('..')
    ? bundledPython.split(path.sep).join('/') : configuration.pythonSource;
  await fs.writeFile(marker,JSON.stringify({version:1,target,available:true,python:pythonInManifest,lockSha256:sha(JSON.stringify(lock)),files},null,2)+'\n',{flag:'wx'});
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  await prepareVideoRuntime({resourceRoot:path.resolve(process.argv[2]),pythonExecutable:process.argv[3]});
}
