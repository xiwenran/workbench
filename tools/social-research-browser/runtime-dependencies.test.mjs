import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,symlink,realpath} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import {runtimePlaywright,runtimePython} from './runtime-dependencies.mjs';

test('运行依赖从指定资源目录加载，不被祖先目录同名包替代',async()=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'research-dependency-'));
 async function fixture(moduleRoot,marker){
  const folder=path.join(moduleRoot,'playwright');await mkdir(folder,{recursive:true});
  await writeFile(path.join(folder,'package.json'),JSON.stringify({name:'playwright',main:'index.cjs',exports:'./index.cjs'}));
  await writeFile(path.join(folder,'index.cjs'),`module.exports={chromium:{marker:${JSON.stringify(marker)}}};`);
 }
 await fixture(path.join(root,'node_modules'),'decoy');
 const supplied=path.join(root,'resources/browser-automation/node_modules');await fixture(supplied,'selected');
 assert.equal((await runtimePlaywright(supplied)).chromium.marker,'selected');
});

test('指定资源缺失时明确失败，不借源码祖先依赖掩盖缺口',async()=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'research-dependency-missing-'));
 await assert.rejects(runtimePlaywright(root),{code:'ENOENT'});
});

test('现有固定Playwright依赖可通过同一入口加载',async()=>{
 const library=await runtimePlaywright(path.resolve('node_modules'));
 assert.equal(library.chromium.name(),'chromium');
});

test('便携配置缺项或解释器越出所选资源时停止，不回退旧环境',async()=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'research-python-'));
 await assert.rejects(runtimePython(root,{root},'douyin'),/invalid_python_runtime/);
 await mkdir(path.join(root,'bin'));await mkdir(path.join(root,'packages'));
 await symlink(process.execPath,path.join(root,'bin/python3'));
 await assert.rejects(runtimePython(root,{root,packages:path.join(root,'packages')},'douyin'),/python_runtime_mismatch/);
});

test('便携依赖按当前平台单独选择并携带固定版本清单',{skip:process.platform!=='darwin'||process.arch!=='arm64'},async()=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'research-portable-paths-'));
 await mkdir(path.join(root,'bin'));await mkdir(path.join(root,'packages'));
 await writeFile(path.join(root,'bin/python3'),'fixture executable placeholder');
 const result=await runtimePython(root,{root,packages:path.join(root,'packages')},'xhs');
 assert.equal(result.mode,'portable');assert.equal(result.version,'3.13.17');
 assert.equal(result.expectedPackages.length,41);assert.deepEqual(result.readPaths,[await realpath(root),await realpath(path.join(root,'packages'))]);
});

test('便携配置错误由真实运行入口返回明确错误，不启动采集',{skip:process.platform!=='darwin'},async()=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'research-portable-invalid-'));
 const value=spawnSync(process.execPath,[path.resolve('tools/social-research-browser/runtime.mjs')],{encoding:'utf8',timeout:5000,input:JSON.stringify({request:{version:1,platform:'douyin',operation:'detail',url:'https://www.douyin.com/video/'+'0'.repeat(19),maxPages:1},upstreamRoot:root,moduleRoot:root,portablePython:{root}})});
 assert.equal(value.status,3);assert.equal(JSON.parse(value.stdout).errorCode,'invalid_python_runtime');
});
