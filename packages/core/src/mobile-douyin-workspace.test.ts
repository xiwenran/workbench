import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { MobileDouyinWorkspaceService, type MobileDouyinOptions } from './mobile-douyin-workspace.js';
import { installMobileDouyinSkill } from './codex-runtime.js';

const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jG1sAAAAASUVORK5CYII=','base64');
async function fixture(context: {after(callback:()=>Promise<void>):void}, overrides:Partial<MobileDouyinOptions>={}) {
  const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'mobile-douyin-test-')));context.after(()=>fs.rm(root,{recursive:true,force:true}));
  const source=path.join(root,'project/笔记');await fs.mkdir(source,{recursive:true});
  await fs.writeFile(path.join(source,'0.png'),png);await fs.writeFile(path.join(source,'1.png'),png);
  let workerCalls=0;let trashCalls=0;
  const runWorker:NonNullable<MobileDouyinOptions['runWorker']>=async(action,input,dataRoot)=>{
    workerCalls++;
    const folder=path.join(dataRoot,'states');await fs.mkdir(folder,{recursive:true});const statePath=path.join(folder,input.run_id+'.json');
    const save=async(value:unknown)=>{await fs.writeFile(statePath+'.tmp',JSON.stringify(value));await fs.rename(statePath+'.tmp',statePath);};
    if(action==='approve') { const value=JSON.parse(await fs.readFile(statePath,'utf8'));value.status='verified';value.verification.cover=true;value.verification.music_retained=true;await save(value);return; }
    const screenshot=path.join(folder,input.run_id+'.png');await fs.writeFile(screenshot,png);
    const files=await fs.readdir(String(input.source));const images=await Promise.all(files.sort().map(async file=>({sha256:createHash('sha256').update(await fs.readFile(path.join(String(input.source),file))).digest('hex')})));
    await save({status:'content_verified',images,music_selection:{name:'测试音乐',seconds:19},verification:{title:true,tags:true,image_count:2,editor_screenshot:screenshot,editor_sha256:createHash('sha256').update(png).digest('hex')}});
  };
  const service=new MobileDouyinWorkspaceService({appDataDir:path.join(root,'app'),resourceRoot:path.join(root,'resources'),codexHome:path.join(root,'codex'),projectRoot:async id=>{if(id!=='p')throw new Error('not found');return path.join(root,'project');},runWorker,
    trash:async targets=>{trashCalls++;const trash=path.join(root,'trash');await fs.mkdir(trash,{recursive:true});for(const target of targets)await fs.rename(target,path.join(trash,path.basename(target)));},...overrides});
  const note=await service.addNote('p',{sourceDirectory:source});
  const input={noteId:note.id,title:'测试标题',tags:['一','二','三','四','五'],coverText:'测试'};
  return {root,source,service,note,input,workerCalls:()=>workerCalls,trashCalls:()=>trashCalls};
}
async function settled(service:MobileDouyinWorkspaceService,noteId:string) {
  for(let i=0;i<100;i++) { const value=await service.execute('p','status',{noteId}) as {status:string};if(value.status!=='running')return value;await new Promise(resolve=>setTimeout(resolve,5)); }
  throw new Error('worker did not settle');
}
test('登记去重，验收截图绑定后统一移入废纸篓，重复批准不再执行',async t=>{
  const f=await fixture(t);assert.equal((await f.service.addNote('p',{sourceDirectory:f.source})).id,f.note.id);
  await f.service.start('p',f.input);await settled(f.service,f.note.id);
  const preview=await f.service.review('p',f.note.id);
  await assert.rejects(f.service.approve('p',{noteId:f.note.id,screenshotSha256:preview.screenshotSha256,visualConfirmed:false}),/查看/);
  assert.equal(f.trashCalls(),0);
  const value=await f.service.approve('p',{noteId:f.note.id,screenshotSha256:preview.screenshotSha256,visualConfirmed:true});
  assert.equal(value.status,'completed');assert.equal(f.trashCalls(),1);await assert.rejects(fs.access(path.join(f.source,'0.png')));await fs.access(f.source);
  await f.service.approve('p',{noteId:f.note.id});assert.equal(f.trashCalls(),1);
  assert.equal((await f.service.preview('p',f.note.id)).bytes.equals(png),true);
});
test('原图或截图变化时保留源文件，不清理',async t=>{
  const f=await fixture(t);await f.service.start('p',f.input);await settled(f.service,f.note.id);
  const review=await f.service.review('p',f.note.id);
  await fs.writeFile(path.join(f.source,'1.png'),Buffer.concat([png,Buffer.from('changed')]));
  await assert.rejects(f.service.approve('p',{noteId:f.note.id,visualConfirmed:true,screenshotSha256:review.screenshotSha256}),/变化/);
  assert.equal(f.trashCalls(),0);await fs.access(f.source);
  await fs.writeFile(review.screenshot,'changed');await assert.rejects(f.service.review('p',f.note.id),/截图已经变化/);
});
test('不接受额外文件、缺号图片、链接或跨项目成品',async t=>{
  const f=await fixture(t);await fs.writeFile(path.join(f.source,'保留.txt'),'original');
  await assert.rejects(f.service.start('p',f.input),/其他文件/);assert.equal(f.workerCalls(),0);
  const folder=path.join(f.root,'project/缺号');await fs.mkdir(folder);await fs.writeFile(path.join(folder,'1.png'),png);
  await assert.rejects(f.service.addNote('p',{sourceDirectory:folder}),/连续编号/);
  await assert.rejects(f.service.addNote('p',{imagePaths:[path.join(f.root,'outside.png')]}),/附加素材/);
  const link=path.join(f.root,'project/link.png');await fs.symlink(path.join(f.source,'0.png'),link);
  await assert.rejects(f.service.addNote('p',{imagePaths:[link]}),/链接/);
});
test('清理结果未知时保留断点，不重复移动或存稿',async t=>{
  const f=await fixture(t,{trash:async()=>{throw new Error('interrupted');}});
  await f.service.start('p',f.input);await settled(f.service,f.note.id);const review=await f.service.review('p',f.note.id);
  await assert.rejects(f.service.approve('p',{noteId:f.note.id,visualConfirmed:true,screenshotSha256:review.screenshotSha256}),/结果需核对/);
  await assert.rejects(f.service.resume('p',f.note.id),/原图移动已有结果/);await fs.access(f.source);
});
test('已有任务不重复start，恢复仍使用同一runId，跨项目查不到任务',async t=>{
  const f=await fixture(t);const first=await f.service.start('p',f.input);await settled(f.service,f.note.id);
  const again=await f.service.start('p',f.input);assert.equal(again.runId,first.runId);assert.equal(f.workerCalls(),1);
  await assert.rejects(f.service.execute('wrong','status',{noteId:f.note.id}));
  await f.service.resume('p',f.note.id);await settled(f.service,f.note.id);assert.equal((await f.service.workspace('p')).notes[0]!.runId,first.runId);
});
test('常用音乐保存默认选择，实例之间不共享可变种子',async t=>{
  const f=await fixture(t);const before=await f.service.preferences();
  const result=await f.service.updateMusic({add:{name:'指定歌曲',artist:'指定作者'}});
  assert.equal(result.music.length,before.music.length+1);assert.equal(result.music.at(-1)!.id,result.selectedMusicId);
  assert.equal((await f.service.preferences()).selectedMusicId,result.selectedMusicId);
  await assert.rejects(f.service.updateMusic({selectedMusicId:'missing'}),/不存在/);
});
test('标题话题不合格时不触碰手机',async t=>{
  const f=await fixture(t);
  await assert.rejects(f.service.start('p',{...f.input,title:'一'.repeat(21)}),/20/);
  await assert.rejects(f.service.start('p',{...f.input,tags:['一','一','三','四','五']}),/五个/);
  assert.equal(f.workerCalls(),0);
});
test('手机任务期间登记另一篇不会丢失队列记录',async t=>{
  let release!:()=>void;const waiting=new Promise<void>(resolve=>{release=resolve;});
  const f=await fixture(t,{runWorker:async()=>waiting});await f.service.start('p',f.input);
  const other=path.join(f.root,'project/另一篇');await fs.mkdir(other);await fs.writeFile(path.join(other,'0.png'),png);
  const second=await f.service.addNote('p',{sourceDirectory:other});
  await assert.rejects(f.service.start('p',{...f.input,noteId:second.id}),/已有手机任务/);
  assert.equal((await f.service.workspace('p')).notes.length,2);release();
});
test('固定技能只安装到工作台引擎目录，拒绝重定向资源',async t=>{
  const f=await fixture(t);const resources=path.join(f.root,'resources');const source=path.join(resources,'mobile-douyin');await fs.mkdir(source,{recursive:true});await fs.writeFile(path.join(source,'SKILL.md'),'fixed');
  const home=path.join(f.root,'engine');await installMobileDouyinSkill(resources,home);
  assert.equal(await fs.readFile(path.join(home,'skills/mobile-douyin/SKILL.md'),'utf8'),'fixed');
  await fs.symlink(f.source,path.join(source,'linked'));await assert.rejects(installMobileDouyinSkill(resources,home),/重定向/);
});
test('清理仅选择登记图片，最后时刻新增的其他资料仍保留',async t=>{
  let actual:string[]=[];let source='';
  const f=await fixture(t,{trash:async targets=>{
    actual=targets;await fs.writeFile(path.join(source,'新资料.txt'),'保留');
    const trash=path.join(path.dirname(source),'trash');await fs.mkdir(trash);
    for(const target of targets)await fs.rename(target,path.join(trash,path.basename(target)));
  }});source=f.source;
  await f.service.start('p',f.input);await settled(f.service,f.note.id);const review=await f.service.review('p',f.note.id);
  await f.service.approve('p',{noteId:f.note.id,visualConfirmed:true,screenshotSha256:review.screenshotSha256});
  assert.deepEqual(actual,f.note.images.map(image=>image.path));
  assert.equal(await fs.readFile(path.join(source,'新资料.txt'),'utf8'),'保留');
});
test('AppleDouble随图片移动，不再次提交附属文件，仍检查其原位置',async t=>{
  let actual:string[]=[];
  const f=await fixture(t,{trash:async targets=>{
    actual=targets;const destination=path.join(path.dirname(path.dirname(targets[0]!)), 'trash');await fs.mkdir(destination);
    for(const target of targets){
      await fs.rename(target,path.join(destination,path.basename(target)));
      const sidecar=path.join(path.dirname(target),'._'+path.basename(target));
      await fs.rename(sidecar,path.join(destination,path.basename(sidecar)));
    }
  }});
  for(const image of f.note.images)await fs.writeFile(path.join(f.source,'._'+path.basename(image.path)),Buffer.from('0005160700000000','hex'));
  await f.service.start('p',f.input);await settled(f.service,f.note.id);const review=await f.service.review('p',f.note.id);
  const result=await f.service.approve('p',{noteId:f.note.id,visualConfirmed:true,screenshotSha256:review.screenshotSha256});
  assert.equal(result.status,'completed');assert.deepEqual(actual,f.note.images.map(image=>image.path));
  assert.deepEqual(await fs.readdir(f.source),[]);
});
test('会话附件与独立路径行只授权当前项目的明确素材',async t=>{
  const f=await fixture(t);const outside=path.join(f.root,'本地素材');await fs.mkdir(outside);
  const cover=path.join(outside,'封面.png'),other=path.join(f.root,'其他.png');await fs.writeFile(cover,png);await fs.writeFile(other,png);
  await assert.rejects(f.service.addNote('p',{imagePaths:[cover]}),/附加素材/);
  await f.service.prepareInput('p',{attachments:[{path:cover}]});
  assert.equal((await f.service.addNote('p',{imagePaths:[cover]})).images.length,1);
  await assert.rejects(f.service.addNote('p',{imagePaths:[other]}),/附加素材/);
  await f.service.prepareInput('p',{text:JSON.stringify(other)});
  assert.equal((await f.service.addNote('p',{imagePaths:[other]})).images.length,1);
  const link=path.join(f.root,'链接.png');await fs.symlink(other,link);
  await assert.rejects(f.service.prepareInput('p',{attachments:[{path:link}]}),/链接/);
  await assert.rejects(f.service.prepareInput('p',{text:os.homedir()}),/受保护/);
});
test('内置融景完成后才加入本次笔记，重复查询不重复制作或登记',async t=>{
  let starts=0,done=false;let project='';
  const f=await fixture(t,{production:{
    listTemplates:async()=>({available:true,templates:[],capabilities:{} as any}),
    uploadSource:async()=>({sourceId:'source',width:1,height:1,previewUrl:''}),
    uploadAsset:async()=>{throw new Error('本用例不导出Office');},operation:async()=>{throw new Error('本用例不导出Office');},
    start:async()=>{starts++;return {id:'job-one',projectId:'p',status:'running',total:1,completed:0,results:[]};},
    readJob:async()=>({id:'job-one',projectId:'p',status:done?'completed':'running',total:1,completed:done?1:0,results:done?[{id:'image',groupId:'note',templateKey:'模板',artifactId:'artifact',imagePath:'成品.png',previewUrl:''}]:[]}),
    resultFile:async()=>path.join(project,'成品.png')
  }});project=path.join(f.root,'project');await fs.writeFile(path.join(project,'成品.png'),png);
  const input={name:'新实拍笔记',sourcePaths:[path.join(f.source,'1.png')],coverPath:path.join(f.source,'0.png'),templateKey:'模板'};
  const before=(await f.service.workspace('p')).notes.length;
  await f.service.makeNote('p',input);await f.service.makeNote('p',input);assert.equal(starts,1);
  assert.equal((await f.service.workspace('p')).notes.length,before);
  done=true;const result=await f.service.productionStatus('p','job-one');assert.equal(result.note?.images.length,2);
  await f.service.productionStatus('p','job-one');assert.equal((await f.service.workspace('p')).notes.length,before+1);
  assert.equal(f.workerCalls(),0);assert.equal(f.trashCalls(),0);
  await assert.rejects(f.service.productionStatus('p','other-project-job'),/本项目/);
  await f.service.start('p',{...f.input,noteId:result.note!.id});await settled(f.service,result.note!.id);
  const review=await f.service.review('p',result.note!.id);
  await f.service.approve('p',{noteId:result.note!.id,visualConfirmed:true,screenshotSha256:review.screenshotSha256});
  await fs.access(input.coverPath);await fs.access(path.join(f.source,'1.png'));
  assert.equal((await f.service.productionStatus('p','job-one')).note?.status,'completed');
});
test('制作缺少内置资源或素材范围时明确停止',async t=>{
  const f=await fixture(t);await assert.rejects(f.service.makeNote('p',{}),/融景制作资源/);
  await assert.rejects(f.service.execute('p','add_note',{imagePaths:[path.join(f.root,'未附加.png')]}),/附加素材/);
  assert.equal(f.workerCalls(),0);
});
