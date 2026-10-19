import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {RongjingWorker,confinedFile} from './rongjing-worker.js';

export interface RongjingBackupPreferences {cache:{autoCleanup:boolean;retentionDays:number};ai:{model:string}}
export interface RongjingBackupCounts {templates:number;backgrounds:number;collages:number}
export interface RongjingBackupResult {backupId:string;downloadUrl:string;bytes:number;sha256:string;counts:RongjingBackupCounts;preferences:RongjingBackupPreferences}
export interface RongjingRestorePlan {planId:string;archiveSha256:string;targetSha256:string;expiresAt:number;mode:'merge'|'replace';changes:{added:string[];skipped:string[];replaced:string[];removed:string[]};preferences:{before:RongjingBackupPreferences;after:RongjingBackupPreferences};warnings:string[]}
export interface RongjingRestoreResult {transactionId:string;status:'restored'|'rolled_back'|'recovery_required';recoveryId?:string;counts:RongjingBackupCounts;error?:string}
export interface RongjingRestoreCommitInput {planId:string;confirm:boolean;otherInstancesClosed:boolean}
export interface RongjingCacheStats {totalCount:number;totalBytes:number;expiredCount:number;expiredBytes:number;activeCount:number;rejectedCount:number}
export interface RongjingCachePlan {planId:string;expiresAt:number;days:number;stats:RongjingCacheStats;entries:{id:string;bytes:number}[]}
export interface RongjingCacheResult {removedCount:number;removedBytes:number;retainedCount:number;errors:string[]}
export type RongjingBackupPreferencesAccess={read:()=>Promise<RongjingBackupPreferences>;apply:(expectedSha256:string,value:RongjingBackupPreferences)=>Promise<void>};
export const rongjingPreferencesSHA=(value:RongjingBackupPreferences)=>createHash('sha256').update(JSON.stringify({cache:{autoCleanup:value.cache.autoCleanup,retentionDays:value.cache.retentionDays},ai:{model:value.ai.model}})).digest('hex');

export class RongjingBackupService {
  private preferences?:RongjingBackupPreferencesAccess;
  constructor(private engine:()=>RongjingWorker,private busy:()=>boolean,private action:(name:string,payload:unknown)=>Promise<any>){}
  setPreferences(access:RongjingBackupPreferencesAccess){this.preferences=access;}
  private async prefs(){if(!this.preferences)throw new Error('当前入口尚未准备备份偏好设置');return this.preferences.read();}
  async export():Promise<RongjingBackupResult>{
    const result=await this.action('backup-export',{preferences:await this.prefs()});
    const file=await this.archiveFile(result.backupId,'backups');
    const hash=createHash('sha256');for await(const block of createReadStream(file))hash.update(block);
    if((await fs.stat(file)).size!==result.bytes||hash.digest('hex')!==result.sha256)throw new Error('备份文件校验失败');
    return {...result,downloadUrl:`/api/rongjing/backups/${result.backupId}/content`};
  }
  async archiveFile(id:string,folder:'backups'|'restore-uploads'){
    if(!/^[a-f0-9-]{36}$/.test(id))throw new Error('备份标识无效');
    const root=path.join(this.engine().dataRoot,folder);return confinedFile(root,path.join(root,`${id}.zip`));
  }
  async upload(body:ReadableStream<Uint8Array>|null,signal?:AbortSignal){
    if(!body)throw new Error('请选择备份 ZIP');
    const root=path.join(this.engine().dataRoot,'restore-uploads');await fs.mkdir(root,{recursive:true});if(await fs.realpath(root)!==root)throw new Error('备份上传目录包含符号链接');
    const archiveId=randomUUID(),file=path.join(root,`${archiveId}.zip`),handle=await fs.open(file,'wx',0o600),reader=body.getReader(),hash=createHash('sha256');let bytes=0;
    try{while(true){signal?.throwIfAborted();const next=await reader.read();if(next.done)break;bytes+=next.value.byteLength;if(bytes>512*1024*1024)throw new Error('备份 ZIP 最多 512 MB');hash.update(next.value);await handle.writeFile(next.value);}}catch(error){await reader.cancel();throw error;}finally{reader.releaseLock();await handle.close();}
    if(!bytes)throw new Error('备份文件为空');return {archiveId,bytes,sha256:hash.digest('hex')};
  }
  async preview(input:{archiveId:string;mode:'merge'|'replace'}):Promise<RongjingRestorePlan>{
    await this.archiveFile(input.archiveId,'restore-uploads');if(!['merge','replace'].includes(input.mode))throw new Error('恢复模式无效');
    return this.action('backup-preview',{...input,preferences:await this.prefs()});
  }
  async commit(input:RongjingRestoreCommitInput):Promise<RongjingRestoreResult>{
    if(input?.confirm!==true)throw new Error('请确认恢复预览中的变更');
    if(input.otherInstancesClosed!==true)throw new Error('请先退出其它工作台版本，并明确勾选已退出确认');
    if(this.busy())throw new Error('融景任务或预览仍在使用，请停止后恢复');
    const before=await this.prefs();const prepared=await this.action('backup-apply',{planId:input.planId,confirm:true,otherInstancesClosed:true,preferences:before});
    if(prepared.status==='rolled_back'||prepared.status==='recovery_required')return prepared;
    try{
      await this.preferences!.apply(rongjingPreferencesSHA(before),prepared.preferences);
      return await this.action('backup-finalize',{transactionId:prepared.transactionId});
    }catch(error){
      try {
        const current=await this.prefs();
        if(rongjingPreferencesSHA(current)===rongjingPreferencesSHA(prepared.preferences))return await this.action('backup-finalize',{transactionId:prepared.transactionId});
        if(rongjingPreferencesSHA(current)===rongjingPreferencesSHA(before))return await this.action('backup-rollback',{transactionId:prepared.transactionId});
      }catch {return {transactionId:prepared.transactionId,status:'recovery_required',recoveryId:prepared.transactionId,counts:prepared.counts,error:'恢复尚未结束，已保留恢复材料，请先检查恢复状态'};}
      return {transactionId:prepared.transactionId,status:'recovery_required',recoveryId:prepared.transactionId,counts:prepared.counts,error:'设置在恢复期间发生变化，已保留恢复副本，请先检查恢复状态'};
    }
  }
  private cacheDays(days:number){if(!Number.isInteger(days)||days<1||days>365)throw new Error('预览缓存保留天数须为 1 至 365');return days;}
  cacheStats(days:number):Promise<RongjingCacheStats>{return this.action('cache-stats',{days:this.cacheDays(days)});}
  cachePreview(days:number):Promise<RongjingCachePlan>{return this.action('cache-plan',{days:this.cacheDays(days)});}
  cacheCommit(input:{planId:string;confirm:boolean}):Promise<RongjingCacheResult>{if(input?.confirm!==true)throw new Error('请确认清理预览中的缓存');return this.action('cache-commit',input);}
}
