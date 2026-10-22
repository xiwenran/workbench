import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import type {RongjingWorker} from './rongjing-worker.js';
import {RongjingWorkspace} from './rongjing-workspace.js';

test('预览缓存默认保留；仅清理过期且精确归属的派生文件，异常与链接保留',async()=>{
  const base=path.resolve('.tmp/ui-migration-20261017/rongjing-bridge/cache');await fs.mkdir(base,{recursive:true});
  const root=await fs.mkdtemp(path.join(base,'run-')),data=path.join(root,'data');await fs.mkdir(data);
  const worker={dataRoot:data,run:async(command:string)=>{assert.equal(command,'list-templates');return {workspace_version:3,templates:[]};}} as unknown as RongjingWorker;
  const ws=new RongjingWorkspace(worker,async()=>root,async()=>{throw new Error('未使用');});
  const previewRoot=path.join(data,'derived-previews');await fs.mkdir(previewRoot);
  const bytes=Buffer.from('derived fixture'),digest=createHash('sha256').update(bytes).digest('hex');
  const create=async(options:{wrongHash?:boolean;extra?:boolean;recent?:boolean}={})=>{
    const id=randomUUID(),directory=path.join(previewRoot,id);await fs.mkdir(directory);await fs.writeFile(path.join(directory,'preview.png'),bytes);
    await fs.writeFile(path.join(directory,'manifest.json'),JSON.stringify({kind:'tuyan-rongjing-preview',id,createdAt:Date.now()-(options.recent?0:10*86400000),sha256:options.wrongHash?'0'.repeat(64):digest}));
    if(options.extra)await fs.writeFile(path.join(directory,'user-note.txt'),'preserve');return directory;
  };
  const owned=await create(),badHash=await create({wrongHash:true}),extra=await create({extra:true}),recent=await create({recent:true});
  const external=path.join(root,'external');await fs.mkdir(external);await fs.writeFile(path.join(external,'preview.png'),'outside preserve');await fs.symlink(external,path.join(previewRoot,randomUUID()));
  const legacy=path.join(root,'data-workspace-runs');await fs.mkdir(legacy);await fs.writeFile(path.join(legacy,'preview.png'),'old preserve');
  assert.deepEqual(await ws.cleanupDerivedPreviews(),{removed:0,retained:0});assert.ok(await fs.stat(owned));
  ws.setCachePreferencesReader(async()=>({autoCleanup:true,retentionDays:7}));
  assert.deepEqual(await ws.cleanupDerivedPreviews(),{removed:1,retained:3});
  await assert.rejects(fs.stat(owned),{code:'ENOENT'});
  for(const directory of [badHash,extra,recent])assert.ok(await fs.stat(path.join(directory,'preview.png')));
  assert.equal(await fs.readFile(path.join(external,'preview.png'),'utf8'),'outside preserve');
  assert.equal(await fs.readFile(path.join(legacy,'preview.png'),'utf8'),'old preserve');
  ws.setCachePreferencesReader(async()=>({autoCleanup:true,retentionDays:0}));await assert.rejects(ws.cleanupDerivedPreviews(),/设置无效/);
  await fs.writeFile(path.join(root,'evidence.json'),JSON.stringify({removedOwned:1,preserved:5,defaultCleanup:false,invalidPreferencesRejected:true}));
  console.log(`CACHE_EVIDENCE=${root}`);
});
