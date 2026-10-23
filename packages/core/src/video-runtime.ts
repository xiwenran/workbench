import { promises as fs } from 'node:fs';
import path from 'node:path';
import {createReadStream} from 'node:fs';
import {createHash} from 'node:crypto';

async function manifestFor(root:string){
  let raw:string;try{const file=path.join(root,'video/runtime-manifest.json'),stat=await fs.lstat(file);if(!stat.isFile()||stat.isSymbolicLink()||stat.size>8*1024*1024||await fs.realpath(file)!==path.join(await fs.realpath(root),'video/runtime-manifest.json'))throw new Error('视频运行资源清单路径或大小无效');raw=await fs.readFile(file,'utf8');}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return undefined;throw error;}
  const manifest=JSON.parse(raw);
  if(manifest.version!==1||manifest.target!==`${process.platform}-${process.arch}`||!manifest.available)throw new Error('视频运行组件尚未准备当前系统版本');
  return {raw,manifest};
}
export async function verifyVideoRuntime(root:string):Promise<string|undefined>{
  const prepared=await manifestFor(root);if(!prepared)return undefined;
  if(!prepared.manifest.files||typeof prepared.manifest.files!=='object')throw new Error('视频运行资源清单无效');
  const digest=createHash('sha256').update(prepared.raw);
  for(const [relative,expected] of Object.entries(prepared.manifest.files)){
    if(!relative||path.isAbsolute(relative)||relative.includes('\\')||relative.split('/').some(p=>p==='..'||p==='.'||!p)||typeof expected!=='string'||!/^[a-f0-9]{64}$/.test(expected))throw new Error('视频运行资源登记无效');
    const file=path.join(root,relative),real=await fs.realpath(file);if(real!==file||!(await fs.lstat(file)).isFile())throw new Error('视频运行资源路径不安全');
    const hash=createHash('sha256');for await(const chunk of createReadStream(file))hash.update(chunk);const actual=hash.digest('hex');
    if(actual!==expected)throw new Error(`视频运行资源摘要不符：${relative}`);digest.update(relative).update(actual);
  }
  return digest.digest('hex');
}

/** Locate trusted packaged tools first, then the host's normal executable locations. */
export async function resolveVideoTool(name: 'ffmpeg' | 'ffprobe' | 'python3', runtimeRoot: string): Promise<string> {
  const prepared=await manifestFor(runtimeRoot);
  if(prepared){
    const relative=name==='python3'?prepared.manifest.python:`bin/${name}${process.platform==='win32'?'.exe':''}`;
    if(typeof relative!=='string'||path.isAbsolute(relative)||relative.split(/[\\/]/).includes('..'))throw new Error('视频运行程序路径登记无效');
    const file=path.join(runtimeRoot,relative),real=await fs.realpath(file);
    if(!real.startsWith(path.resolve(runtimeRoot)+path.sep))throw new Error('视频运行程序路径越界');
    await fs.access(file,process.platform==='win32'?fs.constants.F_OK:fs.constants.X_OK);return file;
  }
  const basename = process.platform === 'win32' ? (name === 'python3' ? 'python.exe' : `${name}.exe`) : name;
  const directories = [path.join(runtimeRoot, 'bin'), ...(process.env.PATH ?? '').split(path.delimiter), ...(process.platform === 'darwin' ? ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'] : [])];
  for (const directory of directories) {
    if (!directory) continue;
    const file = path.join(directory, basename);
    try { await fs.access(file, process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK); if ((await fs.stat(file)).isFile()) return file; }
    catch (error) { if (!['ENOENT', 'ENOTDIR', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error; }
  }
  throw new Error(`未找到视频运行依赖 ${basename}，需在本机或视频资源 bin 目录提供该程序`);
}
