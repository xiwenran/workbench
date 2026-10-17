import test from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { createRongjingRouter } from './rongjing.js';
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
