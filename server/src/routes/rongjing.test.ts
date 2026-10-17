import test from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { createRongjingRouter, rongjingMedia } from './rongjing.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { WorkbenchService } from '../../../packages/core/src/workbench-service.js';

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
