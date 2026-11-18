import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { WorkbenchService } from './workbench-service.js';
import { imageDimensions } from './rongjing-worker.js';
import type { RongjingBatchInput } from './rongjing-workspace.js';
import {RongjingWorkspace} from './rongjing-workspace.js';
import type {RongjingWorker} from './rongjing-worker.js';
import {createHash} from 'node:crypto';

const worker=process.env.TUYAN_TEST_RONGJING_WORKER ?? path.resolve('../rongjing/agent_tools/tuyan_worker.py');
test('常用文字保存到本机文件，新工作区实例仍可读取',async()=>{
  const root=await fs.mkdtemp(path.resolve('.tmp/rongjing-texts-'));
  const fake={dataRoot:root} as RongjingWorker;
  const make=()=>new RongjingWorkspace(fake,async()=>root,async()=>{throw new Error('未使用');});
  assert.deepEqual(await make().commonTexts(),{texts:[]});
  await make().saveCommonTexts(['  常用文字\n第二行  ','课程资料']);
  assert.deepEqual(await make().commonTexts(),{texts:['常用文字\n第二行','课程资料']});
  await assert.rejects(make().saveCommonTexts(['x'.repeat(201)]),/二百字/);
  await assert.rejects(make().saveCommonTexts(['']),/二百字/);
});
test('内置背景出图不读取独立API密钥，图片进入现有任务和历史',async()=>{
  const root=await fs.mkdtemp(path.resolve('.tmp/rongjing-native-background-'));
  const project=path.join(root,'project');await fs.mkdir(project);
  const actions:string[]=[];
  const fake={dataRoot:path.join(root,'data'),run:async(command:string,args:string[],_signal?:AbortSignal,request?:{payload?:any})=>{
    if(command==='list-templates')return {workspace_version:4,templates:[]};
    const action=args[args.indexOf('--action')+1];actions.push(action);
    if(action==='collage'){
      assert.equal(request?.payload.template.outputWidth,100);assert.equal(request?.payload.template.outputHeight,100);
      const file=path.join(args[args.indexOf('--output')+1]!,'converted.png');await fs.writeFile(file,canvas.toBuffer('image/png'));return {artifacts:[{path:file,kind:'image'}]};
    }
    return {artifacts:[]};
  }} as unknown as RongjingWorker;
  const workspace=new RongjingWorkspace(fake,async()=>project,async()=>{throw new Error('未使用');});
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6Xs8AAAAASUVORK5CYII=','base64');
  const {createCanvas}=await import('@napi-rs/canvas');const canvas=createCanvas(100,100);canvas.getContext('2d').fillRect(0,0,100,100);const webp=canvas.toBuffer('image/webp');
  let generated=0;
  workspace.setImageCredentialsReader(async()=>{throw new Error('内置出图不应读取旧API密钥');});
  workspace.setImageGenerator(async(id,input,signal)=>{assert.equal(id,'project');assert.equal(input.aspectRatio,'3:4');assert.equal(signal.aborted,false);generated++;return generated===2?{binary:webp,extension:'webp',mimeType:'image/webp'}:{binary:png,extension:'png',mimeType:'image/png'};});
  const job=await workspace.operation('project',{kind:'ai-background',target:'教室',device:'大屏',scene:'教室',greenscreen:true,decor:'',light:'自然光',angle:'正面',extra:'',aspectRatio:'3:4',count:2});
  for(let i=0;i<100&&workspace.job('project',job.id).status==='running';i++)await new Promise(resolve=>setTimeout(resolve,5));
  const result=await workspace.readJob('project',job.id);assert.equal(result.status,'completed');assert.equal(result.results.length,2);assert.equal(generated,2);assert.ok(!actions.includes('ai-background'));
  assert.deepEqual(await fs.readFile(path.join(project,result.results[0].imagePath)),png);
  assert.deepEqual(imageDimensions(await fs.readFile(path.join(project,result.results[1].imagePath))),{width:100,height:100,extension:'png'});
  const out=path.join(root,'external');await fs.mkdir(out);
  const started=await workspace.operation('project',{kind:'ai-background',target:'教室',device:'大屏',scene:'教室',greenscreen:true,decor:'',light:'自然光',angle:'正面',extra:'',aspectRatio:'3:4',count:1,outputDirectory:out});
  await waitJob(workspace,'project',started.id);
  const direct=await workspace.readJob('project',started.id);
  assert.equal(direct.status,'completed',direct.error);
  assert.deepEqual((await workspace.readDirectBackground('project',direct.id,0))?.bytes,png);
  assert.ok((await workspace.useResultAsBackground('project',direct.id,0)).backgroundId);
  const directPath=path.join(out,direct.results[0]!.imagePath);
  await fs.rename(directPath,directPath+'.old');await fs.writeFile(directPath,png);
  await assert.rejects(workspace.readDirectBackground('project',direct.id,0),/已变化/);
});
test('拼图新增：高间距和背景任务参数透传，拒绝非有限间距、模糊和非受管背景',async()=>{
  const base=path.resolve('.tmp/rongjing-collage-20261018/tuyan');await fs.mkdir(base,{recursive:true});const root=await fs.mkdtemp(path.join(base,'dto-'));
  const dataRoot=path.join(root,'data'),project=path.join(root,'project');await fs.mkdir(path.join(dataRoot,'uploads'),{recursive:true});await fs.mkdir(path.join(project,'.rongjing','sources'),{recursive:true});
  const sourceId='11111111-1111-4111-8111-111111111111.png',backgroundId='22222222-2222-4222-8222-222222222222.png';
  await fs.writeFile(path.join(project,'.rongjing','sources',sourceId),'source');await fs.writeFile(path.join(dataRoot,'uploads',backgroundId),'background');
  const calls:any[]=[];let supported=true;
  const fake={dataRoot,run:async(command:string,args:string[],_signal?:AbortSignal,options?:{payload?:any})=>{
    if(command==='list-templates')return {workspace_version:4,templates:[],capabilities:supported?{collageBackground:true}:{}};if(command==='inspect-image')return {};
    const action=args[args.indexOf('--action')+1];if(action==='collage')calls.push(options?.payload);return {artifacts:[]};
  }} as unknown as RongjingWorker;
  const workspace=new RongjingWorkspace(fake,async()=>project,async()=>{throw new Error('未使用');});
  const template={name:'',layout:'grid' as const,rows:2,cols:2,gap:200,padding:0,backgroundColor:'#FFFFFF',cellAspectRatio:1,outputWidth:1920,outputHeight:0,outputCount:1};
  const input={kind:'collage' as const,sources:[{sourceId}],template,format:'PNG' as const,backgroundId,backgroundBlur:50};
  const job=await workspace.operation('project',input);for(let i=0;i<100&&workspace.job('project',job.id).status==='running';i++)await new Promise(resolve=>setTimeout(resolve,5));
  assert.equal(calls.length,1);assert.equal(calls[0].template.gap,200);assert.equal(calls[0].template.name,'拼图');assert.equal(template.name,'');assert.equal(calls[0].backgroundId,backgroundId);assert.equal(calls[0].backgroundBlur,50);assert.equal('background_image_path' in calls[0],false);
  for(const gap of [NaN,Infinity,-1,201,1.5])await assert.rejects(workspace.operation('project',{...input,template:{...template,gap}}),/间距/);
  await assert.rejects(workspace.operation('project',{...input,template:{...template,outputWidth:100}}),/输出宽度不足/);
  for(const backgroundBlur of [NaN,Infinity,-1,51,1.5])await assert.rejects(workspace.operation('project',{...input,backgroundBlur}),/模糊/);
  for(const id of ['/tmp/background.png','../background.png','not-managed.png',''])await assert.rejects(workspace.operation('project',{...input,backgroundId:id}),/标识/);
  supported=false;assert.equal((await workspace.listTemplates()).capabilities.collageBackground,false);
  await assert.rejects(workspace.operation('project',input),/不支持拼图背景/);
  assert.equal(calls.length,1);
});
test('独立预览保持项目归属、派生缓存和取消隔离，不登记正式成品',async()=>{
  const base=path.resolve('.tmp/rongjing-four-20261018/preview');await fs.mkdir(base,{recursive:true});const root=await fs.mkdtemp(path.join(base,'run-'));
  const project=path.join(root,'project'),dataRoot=path.join(root,'data');await fs.mkdir(path.join(project,'.rongjing','sources'),{recursive:true});await fs.mkdir(dataRoot);
  const sourceId='11111111-1111-4111-8111-111111111111.png',source=path.join(project,'.rongjing','sources',sourceId),bytes=Buffer.from('fixture-image');await fs.writeFile(source,bytes);
  const actions:string[]=[];let pending=false;
  const fake={dataRoot,run:async(command:string,args:string[],signal?:AbortSignal,options?:{payload?:any})=>{
    if(command==='list-templates')return {workspace_version:4,templates:[],capabilities:{dewatermarkPreview:true}};
    if(command==='inspect-image')return {};
    const action=args[args.indexOf('--action')+1]!;actions.push(action);
    if(action.startsWith('activity-'))return {expiresAt:Date.now()+90000};
    assert.equal(action,'dewatermark-preview');
    if(pending){await new Promise((_resolve,reject)=>{if(signal?.aborted)reject(new Error('取消'));else signal?.addEventListener('abort',()=>reject(new Error('取消')),{once:true});});}
    const output=args[args.indexOf('--output')+1]!;await fs.mkdir(output,{recursive:true});
    const artifacts=[];for(const name of ['original.png','preview.png']){const file=path.join(output,name);await fs.writeFile(file,bytes);artifacts.push({path:file,width:1,height:1,sha256:createHash('sha256').update(bytes).digest('hex')});}
    assert.equal(options?.payload.sources.length,1);return {artifacts};
  }} as unknown as RongjingWorker;
  const workspace=new RongjingWorkspace(fake,async id=>{if(id!=='project')throw new Error('项目不存在');return project;},async()=>{throw new Error('未使用');});
  const wait=async(id:string)=>{for(let i=0;i<100;i++){const job=workspace.previewJob('project',id);if(job.status!=='running')return job;await new Promise(resolve=>setTimeout(resolve,5));}throw new Error('预览未结束');};
  const uploaded=await workspace.uploadSource('project',tinyPng);
  const first=await workspace.startPreview('project',{kind:'dewatermark',source:{sourceId:uploaded.sourceId},strength:'low'});
  assert.throws(()=>workspace.previewJob('other',first.previewId),/当前项目/);
  const result=await wait(first.previewId);assert.equal(result.status,'completed',result.error);
  assert.equal(await workspace.previewFile(first.previewId,'original'),path.join(dataRoot,'derived-previews',first.previewId,'original.png'));
  assert.equal(await fs.readFile(source,'utf8'),'fixture-image');assert.equal(await fs.stat(path.join(project,'visuals')).then(()=>true,()=>false),false);
  pending=true;const second=await workspace.startPreview('project',{kind:'dewatermark',source:{sourceId},strength:'high'});await workspace.cancelPreview('project',second.previewId);
  assert.equal((await wait(second.previewId)).status,'cancelled');assert.equal(workspace.previewJob('project',first.previewId).status,'completed');assert.equal(actions.filter(action=>action==='activity-end').length,1);
  assert.equal((JSON.parse(await fs.readFile(path.join(dataRoot,'derived-previews',first.previewId,'manifest.json'),'utf8'))).version,2);
  assert.deepEqual(await fs.readdir(path.join(dataRoot,'preview-work')),[]);
  await workspace.stop();
});
test('新版自动缓存清理沿用统一计划及确认动作，不绕过 worker 的占用与归属检查',async()=>{
  const base=path.resolve('.tmp/rongjing-four-20261018/cache-routing');await fs.mkdir(base,{recursive:true});const dataRoot=await fs.mkdtemp(path.join(base,'run-'));
  const calls:{action:string;payload:unknown}[]=[];
  const fake={dataRoot,run:async(command:string,args:string[],_signal?:AbortSignal,options?:{payload?:unknown})=>{
    if(command==='list-templates')return {workspace_version:4,templates:[]};
    const action=args[args.indexOf('--action')+1]!;calls.push({action,payload:options?.payload});
    if(action==='cache-plan')return {planId:'fixture',stats:{rejectedCount:1}};
    if(action==='cache-commit')return {removedCount:2,removedBytes:80,retainedCount:1,errors:[]};
    throw new Error('未知动作');
  }} as unknown as RongjingWorker;
  const workspace=new RongjingWorkspace(fake,async()=>{throw new Error('未使用');},async()=>{throw new Error('未使用');});
  workspace.setCachePreferencesReader(async()=>({autoCleanup:true,retentionDays:7}));
  assert.deepEqual(await workspace.cleanupDerivedPreviews(),{removed:2,retained:1});
  assert.deepEqual(calls,[{action:'cache-plan',payload:{days:7}},{action:'cache-commit',payload:{planId:'fixture',confirm:true}}]);
});
test('1920 分辨率沿用原批处理等比规则且不修改模板尺寸',{skip:!existsSync(worker)},async()=>{
  const base=path.resolve('.tmp/ui-migration-20261017/rongjing-bridge'); await fs.mkdir(base,{recursive:true});
  const root=await fs.mkdtemp(path.join(base,'resolution-'));
  const python=process.env.TUYAN_TEST_PYTHON ?? (await promisify(execFile)('which',['python3'])).stdout.trim();
  await promisify(execFile)(python,['-c',"from PIL import Image; import sys; Image.new('RGB',(160,120),'#abc123').save(sys.argv[1])",path.join(root,'image.png')]);
  const data=`data:image/png;base64,${(await fs.readFile(path.join(root,'image.png'))).toString('base64')}`;
  const service=new WorkbenchService({appDataDir:path.join(root,'app'),projectsRoot:path.join(root,'projects'),rongjing:{python,worker,dataRoot:path.join(root,'data')}});
  try {
    const ws=service.rongjingWorkspace,bg=await ws.uploadBackground(data);
    const {template}=await ws.saveTemplate({backgroundId:bg.backgroundId,name:'宽度验收',points:[[10,10],[150,10],[150,110],[10,110]],templateType:'screen',outputWidth:96,outputHeight:72});
    const project=await service.createProject({name:'1920验收',primaryLanguage:'zh'}),source=await ws.uploadSource(project.id,data);
    const started=await ws.start(project.id,{groups:[{id:'one',name:'单图',sources:[{sourceId:source.sourceId}],templateKeys:[template.key]}],format:'PNG',fit:'contain',maxWidth:1920,realismEnabled:false,realismStrength:0});
    let job=ws.job(project.id,started.id);
    for(let count=0;count<500&&job.status==='running';count++){await new Promise(r=>setTimeout(r,20));job=ws.job(project.id,started.id);}
    assert.equal(job.status,'completed',job.error);
    assert.deepEqual(imageDimensions(await fs.readFile(await ws.resultFile(project.id,job.id,0))),{width:1920,height:1440,extension:'png'});
    assert.equal((await ws.listTemplates()).templates[0]!.outputWidth,96);
    await fs.writeFile(path.join(root,'evidence.json'),JSON.stringify({job,width:1920,height:1440,templateOutputWidth:96},null,2));
    console.log(`RESOLUTION_EVIDENCE_DIR=${root}`);
  } finally {await service.dispose();}
});
test('真实两图：全局模板创建编辑、JPEG批量与历史、任务取消和路径边界',{skip:!existsSync(worker)},async()=>{
  const base=path.resolve('.tmp/ui-migration-20261017/rongjing-bridge');
  await fs.mkdir(base,{recursive:true});
  const root=await fs.mkdtemp(path.join(base,'run-'));
  const python=process.env.TUYAN_TEST_PYTHON ?? (await promisify(execFile)('which',['python3'])).stdout.trim();
  await promisify(execFile)(python,['-c',"from PIL import Image; import sys; from pathlib import Path; p=Path(sys.argv[1]); Image.new('RGB',(160,120),'#abc123').save(p/'bg.png'); Image.new('RGB',(80,40),'red').save(p/'a.png'); Image.new('RGB',(40,80),'blue').save(p/'b.png')",root]);
  const data=async(name:string)=>`data:image/png;base64,${(await fs.readFile(path.join(root,name))).toString('base64')}`;
  const service=new WorkbenchService({appDataDir:path.join(root,'app'),projectsRoot:path.join(root,'projects'),rongjing:{python,worker,dataRoot:path.join(root,'data')}});
  try {
    const workspace=service.rongjingWorkspace;
    const background=await workspace.uploadBackground(await data('bg.png'));
    const input={backgroundId:background.backgroundId,name:'课堂',category:'教室场景',templateType:'screen' as const,points:[[10,10],[150,10],[150,110],[10,110]],outputWidth:96,outputHeight:72};
    const created=await workspace.saveTemplate(input);
    const updated=await workspace.saveTemplate({...input,name:'教室新模板'},created.template.key);
    assert.equal(updated.template.key,created.template.key);
    assert.equal(updated.template.name,'教室新模板');
    assert.equal((await workspace.listTemplates()).templates.length,1);
    assert.equal((await fs.readFile(await workspace.templateBackground(created.template.key))).length,(await fs.readFile(path.join(root,'bg.png'))).length);
    assert.equal(JSON.stringify(await workspace.listTemplates()).includes(root),false);
    await assert.rejects(workspace.saveTemplate({...input,points:[[0,0],[1,1],[2,2],[3,3]]}),/角点|失败/);
    const project=await service.createProject({name:'图片批量验收',primaryLanguage:'zh'});
    const sources=await Promise.all(['a.png','b.png'].map(async file=>workspace.uploadSource(project.id,await data(file))));
    const batch:RongjingBatchInput={groups:[{id:'group-1',name:'第一组',sources:sources.map(s=>({sourceId:s.sourceId})),templateKeys:[created.template.key]}],format:'JPEG',fit:'cover',maxWidth:0,realismEnabled:false,realismStrength:20};
    const started=await workspace.start(project.id,batch);
    await assert.rejects(workspace.saveTemplate(input,created.template.key),/正在用于/);
    assert.throws(()=>workspace.cancel('other-project',started.id),/不存在/);
    let job=workspace.job(project.id,started.id);
    for(let count=0;count<500&&job.status==='running';count++) {await new Promise(resolve=>setTimeout(resolve,20));job=workspace.job(project.id,started.id);}
    assert.equal(job.status,'completed',job.error);
    assert.equal(job.results.length,2);
    for(let i=0;i<job.results.length;i++) {
      const file=await workspace.resultFile(project.id,job.id,i),dimensions=imageDimensions(await fs.readFile(file));
      assert.deepEqual(dimensions,{width:96,height:72,extension:'jpg'});
      assert.equal(path.isAbsolute(job.results[i]!.imagePath),false);
    }
    assert.deepEqual(job.results.map(result=>result.imagePath),['visuals/第一组/教室新模板/1.jpg','visuals/第一组/教室新模板/2.jpg']);
    const cancelled=await workspace.start(project.id,{...batch,format:'PNG',fit:'stretch',realismEnabled:true});
    workspace.cancel(project.id,cancelled.id);
    for(let count=0;count<100&&workspace.job(project.id,cancelled.id).status==='running';count++) await new Promise(resolve=>setTimeout(resolve,20));
    assert.equal(workspace.job(project.id,cancelled.id).status,'cancelled');
    assert.equal(workspace.job(project.id,started.id).status,'completed');
    await assert.rejects(workspace.start(project.id,{...batch,groups:[{...batch.groups[0]!,templateKeys:['../../outside']}]}),/有效模板/);
    await assert.rejects(workspace.sourceFile(project.id,'../../outside.png'),/标识/);
    const link=path.join(project.path,'.rongjing','sources','abcdef.png');
    await fs.mkdir(path.dirname(link),{recursive:true});
    await fs.symlink(path.join(root,'a.png'),link);
    await assert.rejects(workspace.sourceFile(project.id,'abcdef.png'),/符号链接/);
    const invalid=await workspace.start(project.id,{...batch,groups:[{...batch.groups[0]!,sources:[{artifactId:'../outside',imageIndex:0}]}]});
    assert.equal(invalid.status,'failed');
    await fs.writeFile(path.join(root,'evidence.json'),JSON.stringify({created,updated,job,cancelled:workspace.job(project.id,cancelled.id),historyImages:2},null,2));
    console.log(`EVIDENCE_DIR=${root}`);
  } finally {await service.dispose();}
});
test('模板清单读取一次后复用，模板写入后重新读取',async()=>{
  const root=await fs.mkdtemp(path.resolve('.tmp/rongjing-listing-'));
  let lists=0,name='旧模板';
  const template=()=>({key:'k1',name,category:'教室',template_type:'screen',screen_points:[],background:{width:10,height:10},background_path:'k1.png'});
  const fake={dataRoot:path.join(root,'data'),run:async(command:string)=>{
    if(command==='list-templates'){lists++;return {workspace_version:4,templates:[template()]};}
    if(command==='workspace'){name='新模板';return {};}
    return {};
  }} as unknown as RongjingWorker;
  const workspace=new RongjingWorkspace(fake,async()=>root,async()=>{throw new Error('未使用');});
  assert.equal((await workspace.listTemplates()).templates[0]?.name,'旧模板');
  await Promise.all([workspace.templateBackground('k1').catch(()=>undefined),workspace.templateBackground('k1').catch(()=>undefined),workspace.listTemplates()]);
  assert.equal(lists,1);
  await (workspace as any).action('save-template',{});
  assert.equal((await workspace.listTemplates()).templates[0]?.name,'新模板');
  assert.equal(lists,2);
});
test('成品复制到所选导出文件夹，同名文件不覆盖',async()=>{
  const root=await fs.mkdtemp(path.resolve('.tmp/rongjing-copy-out-'));
  const project=path.join(root,'project'),out=path.join(root,'out');
  await fs.mkdir(path.join(project,'visuals','rongjing'),{recursive:true});await fs.mkdir(out);
  await fs.writeFile(path.join(project,'visuals','rongjing','a.png'),'new');await fs.writeFile(path.join(out,'a.png'),'old');
  const workspace=new RongjingWorkspace({dataRoot:path.join(root,'data')} as RongjingWorker,async()=>project,async()=>{throw new Error('未使用');});
  const job={id:'job-1',projectId:'p1',status:'completed',total:1,completed:1,results:[{id:'r1',groupId:'g',templateKey:'',artifactId:'a',imagePath:'visuals/rongjing/a.png',previewUrl:''}]};
  (workspace as any).jobs.set('job-1',{job,controller:new AbortController(),keys:new Set()});
  const result=await workspace.copyResults('p1','job-1',out);
  assert.deepEqual(result.files.map(file=>path.basename(file)),['a_2.png']);
  assert.equal(await fs.readFile(path.join(out,'a.png'),'utf8'),'old');
  assert.equal(await fs.readFile(path.join(out,'a_2.png'),'utf8'),'new');
  await assert.rejects(workspace.copyResults('p1','job-1','relative/dir'),/请选择导出文件夹/);
  await assert.rejects(workspace.copyResults('p1','job-1',path.join(root,'missing')),/导出文件夹不存在/);
});


const tinyPng=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6Xs8AAAAASUVORK5CYII=','base64');
const screenTemplate={key:'room',name:'教室1',category:'教室',template_type:'screen',screen_points:[],background:{width:10,height:10},background_path:'room.png'};
async function waitJob(workspace:RongjingWorkspace,projectId:string,id:string){
  for(let i=0;i<4000;i++){const job=workspace.job(projectId,id);if(job.status!=='running')return job;await new Promise(resolve=>setTimeout(resolve,5));}
  throw new Error('任务未结束');
}
function fakeWorker(root:string,templates= [screenTemplate]) {
  return {dataRoot:path.join(root,'data'),run:async(command:string,args:string[],_signal?:AbortSignal,request?:{payload?:any})=>{
    if(command==='list-templates')return {workspace_version:4,templates};
    if(command==='inspect-image'||command==='inspect-asset')return {};
    const output=args.includes('--output')?args[args.indexOf('--output')+1]!:path.join(root,'out-fallback');
    await fs.mkdir(output,{recursive:true});
    const action=command==='workspace'?args[args.indexOf('--action')+1]:command;
    if(typeof action==='string'&&action.startsWith('activity-'))return {expiresAt:Date.now()+90000};
    const write=async(name:string)=>{const file=path.join(output,name);await fs.writeFile(file,tinyPng);return {path:file,kind:'image' as const};};
    if(action==='process'||command==='process')return {artifacts:[await write('out.jpg')]};
    if(action==='office')return {artifacts:[await write('1.png'),await write('2.png')]};
    if(action==='collage'||action==='dewatermark')return {artifacts:[await write(action==='collage'?'collage.jpg':'clean.jpg')]};
    return {artifacts:[]};
  }} as unknown as RongjingWorker;
}
test('整批制作副本按完成任务收尾，原课件和无关文件保留', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.resolve('.tmp/rongjing-production-release-')));
  const project = path.join(root, 'project'), out = path.join(root, 'out');
  await Promise.all([fs.mkdir(project), fs.mkdir(out)]);
  const workspace = new RongjingWorkspace(fakeWorker(root), async () => project, async () => { throw new Error('测试不使用项目附件'); });
  const original = path.join(root, '原始课件.pptx'), unrelated = path.join(out, '另外一批.png');
  const source = Buffer.from('原始课件内容');
  await fs.writeFile(original, source);
  await fs.writeFile(unrelated, tinyPng);
  try {
    const asset = await workspace.uploadAsset('p1', new Blob([new Uint8Array(source)]).stream(), 'office', '原始课件.pptx');
    const office = await workspace.operation('p1', { kind: 'office', assetIds: [asset.assetId], documentType: 'ppt', maxPages: 3, backend: 'auto' });
    await waitJob(workspace, 'p1', office.id);
    const copied = await workspace.copyResults('p1', office.id, out);
    assert.equal((await workspace.releaseUploadedProduction('p1', [office.id], [unrelated])).state, 'kept');
    assert.equal((await workspace.releaseUploadedProduction('p1', [], [copied.files[0]!])).state, 'kept');
    assert.equal((await workspace.releaseUploadedProduction('p1', [], copied.files, [copied.files[1]!])).state, 'kept');
    const released = await workspace.releaseUploadedProduction('p1', [], copied.files);
    assert.equal(released.state, 'released');
    assert.equal(released.removed.length, 5);
    assert.equal(released.removed.filter(file => file.endsWith('.pptx')).length, 1);
    for (const file of released.removed) await assert.rejects(fs.stat(file), /ENOENT/);
    assert.deepEqual(await fs.readFile(original), source);
    assert.deepEqual(await fs.readFile(unrelated), tinyPng);
  } finally { await workspace.stop(); }
});
test('整批制作副本顺着合成成品清理已用页图，保留未选页和原封面', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.resolve('.tmp/rongjing-production-chain-')));
  const project = path.join(root, 'project'), out = path.join(root, 'out');
  await Promise.all([fs.mkdir(project), fs.mkdir(out)]);
  let page: string;
  const workspace = new RongjingWorkspace(fakeWorker(root), async () => project, async () => page);
  try {
    const asset = await workspace.uploadAsset('p1', new Blob(['临时课件副本']).stream(), 'office', '原始课件.pptx');
    const office = await waitJob(workspace, 'p1', (await workspace.operation('p1', {
      kind: 'office', assetIds: [asset.assetId], documentType: 'ppt', maxPages: 2, backend: 'auto'
    })).id);
    assert.equal(office.status, 'completed');
    page = path.join(project, office.results[0]!.imagePath);
    const composition = await waitJob(workspace, 'p1', (await workspace.start('p1', {
      groups: [{ id: 'note', name: '测试笔记', sources: [{ artifactId: office.results[0]!.artifactId, imageIndex: 0 }], templateKeys: ['room'] }],
      format: 'JPEG', fit: 'stretch', realismEnabled: false, realismStrength: 0
    })).id);
    assert.equal(composition.status, 'completed');
    const cover = path.join(out, '原始封面.png');
    await fs.writeFile(cover, tinyPng);
    const final = await workspace.copyResults('p1', composition.id, out);
    const released = await workspace.releaseUploadedProduction('p1', [], [cover, ...final.files]);
    assert.equal(released.state, 'released');
    assert.equal(released.removed.length, 4);
    assert.equal(released.removed.filter(file => file.endsWith('.pptx')).length, 1);
    assert.ok((await fs.stat(path.join(project, office.results[1]!.imagePath))).isFile());
    assert.deepEqual(await fs.readFile(cover), tinyPng);
  } finally { await workspace.stop(); }
});
test('选定目录直接保存，输入和运行文件只在会话期间占用空间',async()=>{
  const root=await fs.realpath(await fs.mkdtemp(path.resolve('.tmp/rongjing-direct-')));
  const project=path.join(root,'project'),out=path.join(root,'out');
  await Promise.all([fs.mkdir(project),fs.mkdir(out)]);
  const workspace=new RongjingWorkspace(fakeWorker(root),async()=>project,async()=>{throw new Error('未使用');});
  const {sourceId}=await workspace.uploadSource('p1',tinyPng);
  const source=await workspace.sourceFile('p1',sourceId);
  await assert.rejects(workspace.sourceFile('p2',sourceId));
  try {
    const started=await workspace.start('p1',{
      groups:[{id:'g',name:'课件A',sources:[{sourceId}],templateKeys:['room']}],
      format:'JPEG',fit:'stretch',realismEnabled:false,realismStrength:0,outputDirectory:out
    });
    await waitJob(workspace,'p1',started.id);
    const job=await workspace.readJob('p1',started.id);
    assert.equal(job.status,'completed',job.error);
    assert.equal(job.cleanupWarning,undefined);
    assert.equal(job.outputDirectory,out);
    const result=path.join(out,'课件A','教室1','1.jpg');
    assert.deepEqual(await fs.readFile(result),tinyPng);
    assert.deepEqual((await workspace.copyResults('p1',job.id,out)).files,[result]);
    await assert.rejects(workspace.resultFile('p1',job.id,0),/保存目录/);
    assert.deepEqual(await fs.readdir(path.join(project,'.rongjing','jobs')),[]);
    await assert.rejects(fs.stat(path.join(project,'visuals')), /ENOENT/);
    await assert.rejects(fs.stat(path.join(project,'.rongjing','sources')), /ENOENT/);
    const reopened=new RongjingWorkspace(fakeWorker(root),async()=>project,async()=>{throw new Error('未使用');});
    assert.equal((await reopened.readJob('p1',job.id)).results[0]?.previewUrl,'');
  } finally { await workspace.stop(); }
  await assert.rejects(fs.stat(source), /ENOENT/);
});
test('批量导出按来源/模板/序号归档，再次导出使用 _2',async()=>{
  const root=await fs.mkdtemp(path.resolve('.tmp/rongjing-parity-batch-'));
  const project=path.join(root,'project');await fs.mkdir(path.join(project,'.rongjing','sources'),{recursive:true});
  const ids=['11111111-1111-4111-8111-111111111111.png','22222222-2222-4222-8222-222222222222.png','33333333-3333-4333-8333-333333333333.png'];
  for(const id of ids)await fs.writeFile(path.join(project,'.rongjing','sources',id),tinyPng);
  const workspace=new RongjingWorkspace(fakeWorker(root),async()=>project,async()=>{throw new Error('未使用');});
  const started=await workspace.start('p1',{groups:[
    {id:'g1',name:'课件A',sources:[{sourceId:ids[0]!},{sourceId:ids[1]!}],templateKeys:['room']},
    {id:'g2',name:'课件B',sources:[{sourceId:ids[2]!}],templateKeys:['room']},
  ],format:'JPEG',fit:'stretch',maxWidth:1920,realismEnabled:false,realismStrength:0});
  const job=await waitJob(workspace,'p1',started.id);
  assert.equal(job.status,'completed',job.error);
  assert.deepEqual(job.results.map(result=>result.imagePath),['visuals/课件A/教室1/1.jpg','visuals/课件A/教室1/2.jpg','visuals/课件B/教室1/1.jpg']);
  const out=path.join(root,'out');await fs.mkdir(out);
  const first=await workspace.copyResults('p1',job.id,out);
  assert.deepEqual(first.files.map(file=>path.relative(out,file)),['课件A/教室1/1.jpg','课件A/教室1/2.jpg','课件B/教室1/1.jpg']);
  const second=await workspace.copyResults('p1',job.id,out);
  assert.ok(second.files.every(file=>file.includes('课件A_2')||file.includes('课件B_2')));
});

test('图片批量组名与无 500 上限',async()=>{
  const root=await fs.mkdtemp(path.resolve('.tmp/rongjing-parity-cap-'));
  const project=path.join(root,'project');await fs.mkdir(path.join(project,'.rongjing','sources'),{recursive:true});
  const sources=[];
  for(let i=0;i<501;i++){
    const id=`${(i+1).toString(16).padStart(8,'0')}-1111-4111-8111-111111111111.png`;
    await fs.writeFile(path.join(project,'.rongjing','sources',id),tinyPng);
    sources.push({sourceId:id});
  }
  const workspace=new RongjingWorkspace(fakeWorker(root),async()=>project,async()=>{throw new Error('未使用');});
  const started=await workspace.start('p1',{groups:[{id:'batch',name:'图片批量',sources,templateKeys:['room']}],format:'JPEG',fit:'stretch',maxWidth:1920,realismEnabled:false,realismStrength:0});
  const job=await waitJob(workspace,'p1',started.id);
  assert.equal(job.status,'completed',job.error);
  assert.equal(job.results.length,501);
  assert.equal(job.results[0]?.imagePath,'visuals/图片批量/教室1/1.jpg');
  assert.equal(job.results[500]?.imagePath,'visuals/图片批量/教室1/501.jpg');
});

test('资料导出、拼图和去水印沿用原版命名',async()=>{
  const root=await fs.mkdtemp(path.resolve('.tmp/rongjing-parity-ops-'));
  const project=path.join(root,'project');await fs.mkdir(path.join(project,'.rongjing','sources'),{recursive:true});
  await fs.mkdir(path.join(project,'.rongjing','assets'),{recursive:true});
  const sourceId='11111111-1111-4111-8111-111111111111.png';
  await fs.writeFile(path.join(project,'.rongjing','sources',sourceId),tinyPng);
  await fs.writeFile(path.join(project,'.rongjing','sources',sourceId)+'.name.txt','photo.png');
  const assetId='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.pptx';
  await fs.writeFile(path.join(project,'.rongjing','assets',assetId),'ppt');
  await fs.writeFile(path.join(project,'.rongjing','assets',assetId)+'.json',JSON.stringify({assetId,name:'学期资料.pptx',kind:'office',bytes:3}));
  const workspace=new RongjingWorkspace(fakeWorker(root),async()=>project,async()=>{throw new Error('未使用');});
  const office=await waitJob(workspace,'p1',(await workspace.operation('p1',{kind:'office',assetIds:[assetId],documentType:'ppt',maxPages:17,backend:'auto'})).id);
  assert.equal(office.status,'completed',office.error);
  assert.deepEqual(office.results.map(result=>result.imagePath),['visuals/学期资料/1.png','visuals/学期资料/2.png']);
  const collage=await waitJob(workspace,'p1',(await workspace.operation('p1',{kind:'collage',sources:[{sourceId}],template:{name:'封面',layout:'grid',rows:1,cols:1,gap:0,padding:0,backgroundColor:'#fff',cellAspectRatio:1,outputWidth:100,outputHeight:100,outputCount:1},format:'JPEG',sourceName:'课件A'})).id);
  assert.equal(collage.status,'completed',collage.error);
  assert.equal(collage.results[0]?.imagePath,'visuals/课件A/拼图_1.jpg');
  const cleaned=await waitJob(workspace,'p1',(await workspace.operation('p1',{kind:'dewatermark',sources:[{sourceId}],strength:'medium',format:'original'})).id);
  assert.equal(cleaned.status,'completed',cleaned.error);
  assert.equal(cleaned.results[0]?.imagePath,'visuals/photo.jpg');
  const out=path.join(root,'out');await fs.mkdir(out);
  const copied=await workspace.copyResults('p1',office.id,out);
  assert.deepEqual(copied.files.map(file=>path.relative(out,file)),['学期资料/1.png','学期资料/2.png']);
  const collageOut=await workspace.copyResults('p1',collage.id,out);
  assert.ok(collageOut.files.some(file=>file.endsWith(`${path.sep}课件A${path.sep}拼图_1.jpg`)));
  const dw=await workspace.copyResults('p1',cleaned.id,out);
  assert.equal(path.basename(dw.files[0]!),'photo.jpg');
});
