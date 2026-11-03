import {realpath,readFile,access} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {createHash} from 'node:crypto';
import path from 'node:path';

export async function runtimePython(upstream,portable,platform){
 if(portable===undefined){const executable=path.join(upstream,'.venv/bin/python');await access(executable);return {mode:'venv',executable,readPaths:[]}}
 if(!portable||typeof portable.root!=='string'||typeof portable.packages!=='string')throw Error('invalid_python_runtime');
 const root=await realpath(portable.root),packages=await realpath(portable.packages),executable=await realpath(path.join(root,'bin/python3'));
 if(!executable.startsWith(root+path.sep))throw Error('python_runtime_mismatch');
 const lock=JSON.parse(await readFile(new URL('./python-lock.json',import.meta.url),'utf8'));
 if(createHash('sha256').update(await readFile(new URL('./upstream-lock.json',import.meta.url))).digest('hex')!==lock.upstreamLockSha256)throw Error('dependency_manifest_mismatch');
 if(lock.target!==`${process.platform}-${process.arch}`)throw Error('python_runtime_mismatch');
 const sdk=platform==='xhs'?'XHS-Downloader':'DouK-Downloader';
 if(!Array.isArray(lock.sdkPackages[sdk]))throw Error('dependency_manifest_mismatch');
 return {mode:'portable',root,packages,executable,version:lock.python.version,expectedPackages:lock.sdkPackages[sdk].map(({name,version})=>({name,version})),readPaths:[root,packages]};
}

export async function runtimePlaywright(moduleRoot){
 const manifest=await realpath(path.join(moduleRoot,'playwright/package.json'));
 const require=createRequire(manifest);
 const entry=await realpath(require.resolve('playwright'));
 if(!entry.startsWith(path.dirname(manifest)+path.sep))throw Error('playwright_resource_mismatch');
 return require(entry);
}
