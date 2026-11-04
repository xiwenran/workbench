import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {tsImport} from 'tsx/esm/api';
const {researchInventory,sameResearchFiles,researchBundleRelative,resolveResearchRuntimeBundle}=await tsImport('../packages/core/src/social-research/runtime-bundle.ts',import.meta.url);
const {YOUTUBE_TOOL_SHA256,YOUTUBE_LICENSE_SHA256}=await tsImport('../packages/core/src/social-research/runtime-pins.ts',import.meta.url);
const repository=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const browserFiles=['runtime.mjs','runtime-dependencies.mjs','network-preflight.mjs','isolation.mjs','artifact-audit.mjs','request-contract.mjs','upstream-worker.py','python-lock.json','upstream-lock.json'];
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const cleanSource=relative=>!relative.split('/').some(part=>['.git','.venv','__pycache__','Volume','Temp','Data'].includes(part))&&!relative.endsWith('.pyc');
const cleanPackages=relative=>cleanSource(relative)&&relative.split('/')[0]!=='bin';

async function resourceDirectory(directory){
 if(!path.isAbsolute(directory)||path.resolve(directory)!==directory||directory===path.parse(directory).root)throw Error('资源根须为具体的规范绝对路径');
 const parent=path.dirname(directory);if(await fs.realpath(parent)!==parent)throw Error('资源根父目录含外部链接');
 try{await fs.mkdir(directory)}catch(error){if(error.code!=='EEXIST')throw error}
 if(!(await fs.lstat(directory)).isDirectory()||await fs.realpath(directory)!==directory)throw Error('资源根含外部链接');
}
async function bundleParent(resourceRoot){
 let directory=resourceRoot;
 for(const part of ['social-research','runtime']){
  directory=path.join(directory,part);
  try{await fs.mkdir(directory)}catch(error){if(error.code!=='EEXIST')throw error}
  const info=await fs.lstat(directory);if(!info.isDirectory()||info.isSymbolicLink()||await fs.realpath(directory)!==directory)throw Error('采集组件父目录含外部链接');
 }
}

export async function verifySocialResearchSource({sourceResourceRoot,sourceRoot=repository,platform=process.platform,arch=process.arch}){
 const implementation=await tsImport(path.join(sourceRoot,'packages/core/src/social-research/runtime-bundle.ts'),import.meta.url);
 const bundle=await implementation.resolveResearchRuntimeBundle(sourceResourceRoot,platform,arch);
 for(const name of browserFiles){
  const [current,candidate]=await Promise.all([fs.readFile(path.join(sourceRoot,'tools/social-research-browser',name)),fs.readFile(path.join(bundle.root,'browser',name))]);
  if(!current.equals(candidate))throw Error('采集候选与本次源码不一致，请重新准备候选：'+name);
 }
 return bundle;
}

/** 复制固定组件到桌面资源根；已有副本只在完整校验后复用。 */
export async function copySocialResearchRuntime({sourceResourceRoot,resourceRoot,sourceRoot=repository,platform=process.platform,arch=process.arch}){
 const source=await verifySocialResearchSource({sourceResourceRoot,sourceRoot,platform,arch});
 await resourceDirectory(resourceRoot);await bundleParent(resourceRoot);
 const destination=path.join(resourceRoot,researchBundleRelative(`${platform}-${arch}`));
 let reused=false;
 try{await fs.lstat(destination);reused=true}catch(error){if(error.code!=='ENOENT')throw error}
 if(!reused)await fs.cp(source.root,destination,{recursive:true,force:false,errorOnExist:true,dereference:false,verbatimSymlinks:true,mode:constants.COPYFILE_FICLONE});
 const verified=await verifySocialResearchSource({sourceResourceRoot:resourceRoot,sourceRoot,platform,arch});
 await verifySocialResearchSource({sourceResourceRoot,sourceRoot,platform,arch});
 return {available:true,target:`${platform}-${arch}`,manifestSha256:verified.manifestSha256,fileCount:verified.fileCount,reused};
}

/** 只消费已核验的本机输入，不下载、不安装依赖，不更新应用。 */
export async function prepareSocialResearchRuntime({resourceRoot,pythonRoot,packages,upstreamRoot,youtubeTool,sourceRoot=repository}){
 const started=Date.now(),target=`${process.platform}-${process.arch}`;
 if(target!=='darwin-arm64')throw Error('当前只准备macOS arm64采集资源');
 await resourceDirectory(resourceRoot);await bundleParent(resourceRoot);
 const root=path.join(resourceRoot,researchBundleRelative(target));
 try{await fs.mkdir(root)}catch(error){if(error.code==='EEXIST')throw Error('候选已存在，请保留现场并使用新的资源目录');throw error}
 const before=await fs.statfs(resourceRoot),expected=Object.create(null);
 async function clone(source,prefix,filter){
  source=await fs.realpath(source);const snapshot=await researchInventory(source,filter);
  const destination=path.join(root,prefix);await fs.mkdir(path.dirname(destination),{recursive:true});
  await fs.cp(source,destination,{recursive:true,force:false,errorOnExist:true,dereference:false,verbatimSymlinks:true,mode:constants.COPYFILE_FICLONE,filter:file=>{const rel=path.relative(source,file).split(path.sep).join('/');return !rel||!filter||filter(rel)}});
  if(!sameResearchFiles(snapshot,await researchInventory(source,filter)))throw Error('复制期间输入发生变化，候选未接受');
  for(const [relative,entry] of Object.entries(snapshot))expected[`${prefix}/${relative}`]=entry;
 }
 await clone(pythonRoot,'python',cleanSource);
 await clone(packages.douyin,'packages/douyin',cleanPackages);
 await clone(packages.xhs,'packages/xhs',cleanPackages);
 for(const sdk of ['DouK-Downloader','XHS-Downloader'])await clone(path.join(upstreamRoot,sdk),`upstream/${sdk}`,cleanSource);
 const browser=path.join(root,'browser');await fs.mkdir(browser);
 for(const name of browserFiles){
  const source=path.join(sourceRoot,'tools/social-research-browser',name),bytes=await fs.readFile(source);
  await fs.copyFile(source,path.join(browser,name),constants.COPYFILE_EXCL);
  if(!bytes.equals(await fs.readFile(source)))throw Error('复制期间适配器输入发生变化');
  const info=await fs.stat(source);expected[`browser/${name}`]={kind:'file',sha256:hash(bytes),bytes:bytes.length,mode:info.mode&0o777};
 }
 if(youtubeTool){
  await fs.mkdir(path.join(root,'youtube'));
  for(const [name,sha256] of Object.entries({'yt-dlp':YOUTUBE_TOOL_SHA256,...YOUTUBE_LICENSE_SHA256})){
   const bytes=await fs.readFile(name==='yt-dlp'?youtubeTool:path.join(path.dirname(youtubeTool),name));
   if(hash(bytes)!==sha256)throw Error('YouTube 下载组件文件摘要不符：'+name);
   const relative=`youtube/${name}`,file=path.join(root,relative);
   await fs.writeFile(file,bytes,{flag:'wx',mode:0o644});
   expected[relative]={kind:'file',sha256,bytes:bytes.length,mode:(await fs.stat(file)).mode&0o777};
  }
 }
 const files=await researchInventory(root);if(!sameResearchFiles(expected,files))throw Error('资源副本与输入不一致');
 const lock=JSON.parse(await fs.readFile(path.join(browser,'python-lock.json'),'utf8'));
 if(lock.target!==target||lock.upstreamLockSha256!==hash(await fs.readFile(path.join(browser,'upstream-lock.json'))))throw Error('资源版本锁不一致');
 const manifest={schemaVersion:1,target,pythonVersion:lock.python.version,excludedBuildFiles:['SDK .git/.venv and runtime data','bytecode caches','dependency CLI entrypoints'],files};
 const bytes=Buffer.from(JSON.stringify(manifest)+'\n'),manifestSha256=hash(bytes);
 await fs.writeFile(path.join(root,'manifest.json'),bytes,{flag:'wx'});
 const bundle=await resolveResearchRuntimeBundle(resourceRoot,process.platform,process.arch,manifestSha256);
 const after=await fs.statfs(resourceRoot);
 return {resourceRoot,root,manifestSha256,fileCount:bundle.fileCount,logicalBytes:Object.values(files).reduce((sum,entry)=>sum+(entry.kind==='file'?entry.bytes:0),0),elapsedSeconds:(Date.now()-started)/1000,rssBytesAtCompletion:process.memoryUsage().rss,volumeAvailableBytesBefore:Number(before.bavail)*Number(before.bsize),volumeAvailableBytesAfter:Number(after.bavail)*Number(after.bsize),copyMode:'clone requested, filesystem may copy bytes; volume delta includes concurrent activity'};
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const config=JSON.parse(await fs.readFile(process.argv[2],'utf8'));
 const result=await prepareSocialResearchRuntime(config);console.log(JSON.stringify(result));
}
