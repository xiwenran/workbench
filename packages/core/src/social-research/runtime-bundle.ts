import fs from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {safeRelative,validateFiles} from '../runtime-component-catalog.js';
import type {RuntimeComponentFileEntry} from '../runtime-component-types.js';
import {RESEARCH_RUNTIME_PINS, RESEARCH_YOUTUBE_PINS, YOUTUBE_LICENSE_SHA256, YOUTUBE_TOOL_SHA256} from './runtime-pins.js';

export const researchBundleRelative = (target: string) => `social-research/runtime/${target}`;
export async function researchInventory(root: string, filter?: (relative: string) => boolean, skipManifest = false) {
  const files: Record<string, RuntimeComponentFileEntry> = Object.create(null);
  if (await fs.realpath(root) !== root) throw new Error('采集资源根不是规范目录');
  async function walk(directory: string) {
    for (const entry of (await fs.readdir(directory,{withFileTypes:true})).sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0)) {
      const file=path.join(directory,entry.name),relative=path.relative(root,file).split(path.sep).join('/');
      safeRelative(relative);
      if (skipManifest && relative==='manifest.json' || filter && !filter(relative)) continue;
      const info=await fs.lstat(file);
      if (info.isDirectory()) await walk(file);
      else if(info.isSymbolicLink()) {
        const resolved=await fs.realpath(file);
        if(!resolved.startsWith(root+path.sep)) throw new Error('采集资源含外部链接');
        files[relative]={kind:'symlink',target:await fs.readlink(file)};
      } else if(info.isFile()) {
        const hash=createHash('sha256');let bytes=0;
        for await(const block of createReadStream(file)){hash.update(block);bytes+=block.length}
        files[relative]={kind:'file',sha256:hash.digest('hex'),bytes,mode:info.mode&0o777};
      } else throw new Error('采集资源含不支持的文件类型');
    }
  }
  await walk(root);validateFiles(files,undefined,'darwin-arm64');return files;
}

export function sameResearchFiles(a: Record<string,RuntimeComponentFileEntry>,b:Record<string,RuntimeComponentFileEntry>) {
  const keys=Object.keys(a).sort();
  return JSON.stringify(keys)===JSON.stringify(Object.keys(b).sort())&&keys.every(key=>isDeepStrictEqual(a[key],b[key]));
}

export async function resolveResearchRuntimeBundle(resourceRoot: string, platform=process.platform, arch=process.arch, expected?: string) {
  const target=`${platform}-${arch}`;
  if(target!=='darwin-arm64') throw new Error('当前平台尚未准备独立采集组件');
  if(!path.isAbsolute(resourceRoot)||path.resolve(resourceRoot)!==resourceRoot)throw new Error('采集资源路径无效');
  const root=path.join(resourceRoot,researchBundleRelative(target)),manifestFile=path.join(root,'manifest.json');
  try {
    if(await fs.realpath(root)!==root||(await fs.lstat(manifestFile)).isSymbolicLink())throw new Error('采集组件含外部链接');
    const info=await fs.stat(manifestFile);
    if(!info.isFile()||info.size>8*1024*1024)throw new Error('采集组件清单无效');
    const bytes=await fs.readFile(manifestFile),digest=createHash('sha256').update(bytes).digest('hex');
    const pins=expected ? [expected] : [RESEARCH_RUNTIME_PINS[target],RESEARCH_YOUTUBE_PINS[target]];
    if(!pins.includes(digest))throw new Error('采集组件不属于当前已核验版本');
    const manifest=JSON.parse(bytes.toString());
    if(manifest.schemaVersion!==1||manifest.target!==target||manifest.pythonVersion!=='3.13.17')throw new Error('采集组件清单或版本不兼容');
    validateFiles(manifest.files,undefined,target);
    const required=['browser/runtime.mjs','browser/runtime-dependencies.mjs','browser/network-preflight.mjs','browser/isolation.mjs','browser/artifact-audit.mjs','browser/request-contract.mjs','browser/upstream-worker.py','browser/python-lock.json','browser/upstream-lock.json','python/bin/python3','packages/douyin/curl_cffi/__init__.py','packages/xhs/curl_cffi/__init__.py','upstream/DouK-Downloader/src/interface/detail.py','upstream/XHS-Downloader/source/application/app.py'];
    if(required.some(name=>!Object.hasOwn(manifest.files,name)))throw new Error('采集组件缺少必要文件');
    const actual=await researchInventory(root,undefined,true);
    const keys=Object.keys(actual).sort();
    if(!sameResearchFiles(actual,manifest.files))throw new Error('采集组件文件与清单不一致');
    const pythonLock=JSON.parse(await fs.readFile(path.join(root,'browser/python-lock.json'),'utf8'));
    const upstreamHash=createHash('sha256').update(await fs.readFile(path.join(root,'browser/upstream-lock.json'))).digest('hex');
    if(pythonLock.target!==target||pythonLock.python.version!==manifest.pythonVersion||pythonLock.upstreamLockSha256!==upstreamHash)throw new Error('采集组件依赖锁不匹配');
    const youtubeFile=actual['youtube/yt-dlp'];
    if(youtubeFile && (youtubeFile.kind!=='file'||youtubeFile.sha256!==YOUTUBE_TOOL_SHA256))throw new Error('YouTube 下载组件摘要不符');
    if(youtubeFile)for(const [name,sha256] of Object.entries(YOUTUBE_LICENSE_SHA256)){
      const license=actual[`youtube/${name}`];
      if(license?.kind!=='file'||license.sha256!==sha256)throw new Error('YouTube 下载组件缺少上游许可证');
    }
    return {root,manifestSha256:digest,fileCount:keys.length,entry:path.join(root,'browser/runtime.mjs'),upstreamRoot:path.join(root,'upstream'),moduleRoot:path.join(resourceRoot,'browser-automation/node_modules'),youtubeTool:youtubeFile?path.join(root,'youtube/yt-dlp'):undefined,portablePython:{root:path.join(root,'python'),packages:{douyin:path.join(root,'packages/douyin'),xhs:path.join(root,'packages/xhs')}}};
  } catch(error) {
      if((error as NodeJS.ErrnoException).code==='ENOENT')throw new Error('独立采集组件缺失，请使用包含采集组件的工作台版本');
    if(error instanceof SyntaxError)throw new Error('采集组件清单格式无效');
    throw error;
  }
}
