import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {desktopBuildMode} from './protection-config.mjs';
import {copySocialResearchRuntime} from './prepare-social-research-runtime.mjs';

test('采集资源仅接受 macOS 完整构建的规范绝对入口',()=>{
 const root=process.cwd(),source=path.join(root,'.tmp/research-runtime-input');
 assert.equal(desktopBuildMode(root,['darwin','arm64','--research-runtime-root='+source]).researchRuntimeRoot,source);
 assert.throws(()=>desktopBuildMode(root,['darwin','arm64','--research-runtime-root=relative']),/规范绝对路径/);
 assert.throws(()=>desktopBuildMode(root,['win32','x64','--research-runtime-root='+source]),/仅用于/);
});
test('未核验的源拒绝复制，不改已有目标',async()=>{
 await fs.mkdir('.tmp/research-runtime-copy-tests',{recursive:true});const root=await fs.mkdtemp(path.resolve('.tmp/research-runtime-copy-tests/case-'));
 const output=path.join(root,'output');await fs.mkdir(output);await fs.writeFile(path.join(output,'keep'),'original');
 await assert.rejects(copySocialResearchRuntime({sourceResourceRoot:path.join(root,'missing'),resourceRoot:output,platform:'darwin',arch:'arm64'}),/组件缺失/);
 assert.deepEqual(await fs.readdir(output),['keep']);assert.equal(await fs.readFile(path.join(output,'keep'),'utf8'),'original');
});
