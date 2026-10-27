import test from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { createRongjingRouter, rongjingMedia } from './rongjing.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { WorkbenchService } from '../../../packages/core/src/workbench-service.js';
import { createProjectsRouter } from './projects.js';

test('图片二进制导入保持项目归属，兼容旧JSON且提前拒绝超限请求',async()=>{
  const received:{project:string;data:unknown}[]=[];
  const app=new Hono();app.route('/api',createProjectsRouter({rongjingWorkspace:{uploadSource:async(project:string,data:unknown)=>{received.push({project,data});return {sourceId:'fixture'};}}} as unknown as WorkbenchService));
  const bytes=Buffer.from([137,80,78,71]);
  const binary=await app.request('/api/projects/project-a/rongjing/sources',{method:'POST',headers:{'Content-Type':'application/octet-stream'},body:bytes});
  assert.equal(binary.status,201);assert.equal(received[0].project,'project-a');assert.deepEqual(received[0].data,bytes);
  const legacy=await app.request('/api/projects/project-b/rongjing/sources',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({data:'data:image/png;base64,AAAA'})});
  assert.equal(legacy.status,201);assert.equal(received[1].data,'data:image/png;base64,AAAA');
  const oversized=await app.request('/api/projects/project-a/rongjing/sources',{method:'POST',headers:{'Content-Type':'application/octet-stream','Content-Length':String(21*1024*1024)},body:bytes});
  assert.equal(oversized.status,400);assert.equal(received.length,2);
});

test('全局模板无需项目；精确key解码且错误不暴露系统路径',async()=>{
  let received='';
  const workspace={
    listTemplates:async()=>({available:true,templates:[],capabilities:{deleteTemplate:false}}),
    saveTemplate:async(_input:unknown,key:string)=>{received=key;throw new Error('模板正在用于批量导出，请完成或停止任务后再编辑');},
    templateBackground:async()=>{throw new Error("ENOENT: open '/private/app/template.png'");}
  };
  const app=new Hono();
  app.onError((_error,c)=>c.json({error:'顶层错误'},500));
  app.route('/api',createRongjingRouter({rongjingWorkspace:workspace} as unknown as WorkbenchService));
  assert.equal((await app.request('/api/rongjing/templates')).status,200);
  const edited=await app.request(`/api/rongjing/templates/${encodeURIComponent('教室__精确key')}`,{method:'PUT',headers:{'Content-Type':'application/json'},body:'{}'});
  assert.equal(edited.status,400); assert.equal(received,'教室__精确key');
  assert.match((await edited.json() as {error:string}).error,/正在用于/);
  const failed=await app.request('/api/rongjing/templates/unknown/background');
  assert.equal(failed.status,400);
  assert.equal((await failed.text()).includes('/private/'),false);
});

test('受控媒体按正确 MIME 返回范围，不整段驻留大文件',async()=>{
  const root=path.resolve('.tmp/ui-migration-20261017/rongjing-bridge/media-range');await fs.mkdir(root,{recursive:true});
  const file=path.join(root,'fixture.wav');await fs.writeFile(file,'0123456789');
  const partial=await rongjingMedia(file,'bytes=2-5');assert.equal(partial.status,206);assert.equal(partial.headers.get('Content-Type'),'audio/wav');assert.equal(partial.headers.get('Content-Range'),'bytes 2-5/10');assert.equal(await partial.text(),'2345');
  assert.equal((await rongjingMedia(file,'bytes=99-')).status,416);
});

test('恢复与缓存路由保留明确确认字段，上传使用原始 ZIP 数据流',async()=>{
  const calls:unknown[]=[];
  const workspace={backup:{
    upload:async(body:ReadableStream<Uint8Array>)=>{calls.push(Buffer.from(await new Response(body).arrayBuffer()).toString('hex'));return {archiveId:'fixture'};},
    preview:async(input:unknown)=>{calls.push(input);return {planId:'fixture'};},
    commit:async(input:unknown)=>{calls.push(input);return {status:'restored'};},
    cacheCommit:async(input:unknown)=>{calls.push(input);return {removedCount:0,removedBytes:0,retainedCount:1,errors:[]};}
  }};
  const app=new Hono();app.route('/api',createRongjingRouter({rongjingWorkspace:workspace} as unknown as WorkbenchService));
  assert.equal((await app.request('/api/rongjing/restore-uploads',{method:'POST',body:new Uint8Array([80,75,3,4])})).status,201);
  const post=async(url:string,value:unknown)=>app.request(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(value)});
  await post('/api/rongjing/restores/preview',{archiveId:'fixture',mode:'replace'});
  await post('/api/rongjing/restores/commit',{planId:'fixture',confirm:true,otherInstancesClosed:true});
  const cleaned=await post('/api/rongjing/cache/commit',{planId:'fixture',confirm:true});
  assert.deepEqual(calls,['504b0304',{archiveId:'fixture',mode:'replace'},{planId:'fixture',confirm:true,otherInstancesClosed:true},{planId:'fixture',confirm:true}]);
  assert.deepEqual(await cleaned.json(),{removedCount:0,removedBytes:0,retainedCount:1,errors:[]});
});

test('视频预览支持范围请求，原图选择原样传入受控读取',async()=>{
  const root=path.resolve('.tmp/rongjing-four-20261018/routes');await fs.mkdir(root,{recursive:true});
  const file=path.join(root,'fixture.mp4');await fs.writeFile(file,'0123456789');
  let received:unknown;
  const workspace={previewFile:async(id:string,variant:string)=>{received={id,variant};return file;}};
  const app=new Hono();app.route('/api',createRongjingRouter({rongjingWorkspace:workspace} as unknown as WorkbenchService));
  const result=await app.request('/api/rongjing/previews/fixture?variant=original',{headers:{Range:'bytes=1-3'}});
  assert.equal(result.status,206);assert.equal(result.headers.get('Content-Type'),'video/mp4');assert.equal(await result.text(),'123');assert.deepEqual(received,{id:'fixture',variant:'original'});
});
