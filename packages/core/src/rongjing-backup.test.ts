import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {RongjingBackupService,rongjingPreferencesSHA,type RongjingBackupPreferences} from './rongjing-backup.js';
import {SettingsStore} from './settings-store.js';
import {IntegrationSettingsService} from './integration-settings.js';

test('归档偏好只读白名单，不读取凭据；恢复只改白名单且拒绝陈旧状态',async()=>{
  const base=path.resolve('.tmp/rongjing-four-20261018/prefs');await fs.mkdir(base,{recursive:true});const root=await fs.mkdtemp(path.join(base,'run-'));
  const store=new SettingsStore({appDataDir:root});let keyReads=0;
  const service=new IntegrationSettingsService(store,{available:async()=>true,has:async()=>true,write:async()=>{throw new Error('不应写凭据');},readRuntime:async()=>{keyReads++;throw new Error('不应读凭据');}});
  await service.update('rongjing',{ai:{baseUrl:'https://example.invalid/v1?auth=fixture-only',model:'original-model'},cache:{autoCleanup:false,retentionDays:30}});
  const before=await service.readRongjingBackupPreferences();assert.deepEqual(before,{cache:{autoCleanup:false,retentionDays:30},ai:{model:'original-model'}});
  assert.equal(JSON.stringify(before).includes('example.invalid'),false);assert.equal(keyReads,0);
  const after:RongjingBackupPreferences={cache:{autoCleanup:true,retentionDays:7},ai:{model:'restored-model'}};
  await service.applyRongjingBackupPreferences(rongjingPreferencesSHA(before),after);
  assert.deepEqual(await service.readRongjingBackupPreferences(),after);
  assert.equal((await service.read('rongjing')).ai.baseUrl,'https://example.invalid/v1?auth=fixture-only');
  await assert.rejects(service.applyRongjingBackupPreferences(rongjingPreferencesSHA(before),after),/发生变化/);
  assert.equal(keyReads,0);
});

test('确认恢复前必须明确确认且空闲，偏好写失败时只请求回滚',async()=>{
  const before:RongjingBackupPreferences={cache:{autoCleanup:false,retentionDays:30},ai:{model:'model-a'}};
  const after:RongjingBackupPreferences={cache:{autoCleanup:true,retentionDays:7},ai:{model:'model-b'}};
  const calls:string[]=[];let busy=false;
  const service=new RongjingBackupService(()=>{throw new Error('未使用');},()=>busy,async action=>{
    calls.push(action);
    if(action==='backup-apply')return {transactionId:'fixture',preferences:after,counts:{templates:1,backgrounds:1,collages:0}};
    if(action==='backup-rollback')return {transactionId:'fixture',status:'rolled_back',counts:{templates:1,backgrounds:1,collages:0}};
    throw new Error('未知动作');
  });
  service.setPreferences({read:async()=>before,apply:async()=>{throw new Error('隔离偏好写入失败');}});
  await assert.rejects(service.commit({planId:'fixture',confirm:false,otherInstancesClosed:false}),/确认/);assert.deepEqual(calls,[]);
  await assert.rejects(service.commit({planId:'fixture',confirm:true,otherInstancesClosed:false}),/退出其它工作台/);assert.deepEqual(calls,[]);
  busy=true;await assert.rejects(service.commit({planId:'fixture',confirm:true,otherInstancesClosed:true}),/仍在使用/);assert.deepEqual(calls,[]);
  busy=false;assert.equal((await service.commit({planId:'fixture',confirm:true,otherInstancesClosed:true})).status,'rolled_back');assert.deepEqual(calls,['backup-apply','backup-rollback']);
});

test('恢复补偿失败时保留明确待恢复状态，缓存天数与确认值严格校验',async()=>{
  const prefs:RongjingBackupPreferences={cache:{autoCleanup:false,retentionDays:30},ai:{model:'fixture'}};
  const calls:string[]=[];
  const service=new RongjingBackupService(()=>{throw new Error('未使用');},()=>false,async action=>{
    calls.push(action);
    if(action==='backup-apply')return {transactionId:'fixture',preferences:prefs,counts:{templates:0,backgrounds:0,collages:0}};
    throw new Error('补偿不可用');
  });
  let reads=0;
  service.setPreferences({read:async()=>{if(reads++)throw new Error('设置不可读');return prefs;},apply:async()=>{throw new Error('写入不可用');}});
  const result=await service.commit({planId:'fixture',confirm:true,otherInstancesClosed:true});
  assert.equal(result.status,'recovery_required');assert.equal(result.recoveryId,'fixture');assert.deepEqual(calls,['backup-apply']);
  for(const days of [NaN,0,366,1.5]){assert.throws(()=>service.cacheStats(days),/保留天数/);assert.throws(()=>service.cachePreview(days),/保留天数/);}
  assert.throws(()=>service.cacheCommit({planId:'fixture',confirm:'true' as unknown as boolean}),/确认/);
  assert.deepEqual(calls,['backup-apply']);
});
