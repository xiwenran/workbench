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

const worker=process.env.TUYAN_TEST_RONGJING_WORKER ?? path.resolve('../rongjing/agent_tools/tuyan_worker.py');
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
    const history=await service.listProjectArtifacts(project.id);
    assert.equal(history.flatMap(a=>a.kind==='visual'?a.imagePaths:[]).filter(file=>path.basename(file).startsWith('rongjing-')).length,2);
    const cancelled=await workspace.start(project.id,{...batch,format:'PNG',fit:'stretch',realismEnabled:true});
    workspace.cancel(project.id,cancelled.id);
    for(let count=0;count<100&&workspace.job(project.id,cancelled.id).status==='running';count++) await new Promise(resolve=>setTimeout(resolve,20));
    assert.equal(workspace.job(project.id,cancelled.id).status,'cancelled');
    assert.equal(workspace.job(project.id,started.id).status,'completed');
    await assert.rejects(workspace.start(project.id,{...batch,groups:[{...batch.groups[0]!,templateKeys:['../../outside']}]}),/有效模板/);
    await assert.rejects(workspace.sourceFile(project.id,'../../outside.png'),/标识/);
    const link=path.join(project.path,'.rongjing','sources','abcdef.png'); await fs.symlink(path.join(root,'a.png'),link);
    await assert.rejects(workspace.sourceFile(project.id,'abcdef.png'),/符号链接/);
    const invalid=await workspace.start(project.id,{...batch,groups:[{...batch.groups[0]!,sources:[{artifactId:'../outside',imageIndex:0}]}]});
    assert.equal(invalid.status,'failed');
    await fs.writeFile(path.join(root,'evidence.json'),JSON.stringify({created,updated,job,cancelled:workspace.job(project.id,cancelled.id),historyImages:2},null,2));
    console.log(`EVIDENCE_DIR=${root}`);
  } finally {await service.dispose();}
});
