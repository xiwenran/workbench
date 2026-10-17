import { Hono, type Context } from 'hono';
import fs from 'node:fs/promises';
import type { WorkbenchService } from '../../../packages/core/src/workbench-service.js';

export async function rongjingAction(c:Context,action:()=>Promise<Response>) {
  try {return await action();}
  catch(error) {
    const message=error instanceof Error ? error.message : '';
    const safe=/^[\u3400-\u9fff]/.test(message)&&!/[\/\\\n]/.test(message)&&message.length<120;
    return c.json({error:safe?message:'图片操作失败，请检查所选图片与模板'},400);
  }
}

export function createRongjingRouter(svc:WorkbenchService) {
  const app=new Hono(), workspace=svc.rongjingWorkspace;
  app.onError((_error,c)=>c.json({error:'图片操作失败，请检查所选图片与模板'},400));
  const image=async(file:string)=>new Response(new Uint8Array(await fs.readFile(file)),{headers:{'Content-Type':file.endsWith('.png')?'image/png':'image/jpeg','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}});
  app.get('/rongjing/templates',async c=>rongjingAction(c,async()=>c.json(await workspace.listTemplates())));
  app.post('/rongjing/backgrounds',async c=>rongjingAction(c,async()=>c.json(await workspace.uploadBackground((await c.req.json()).data),201)));
  app.get('/rongjing/backgrounds/:id',async c=>rongjingAction(c,async()=>image(await workspace.background(c.req.param('id')))));
  app.get('/rongjing/templates/:key/background',async c=>rongjingAction(c,async()=>image(await workspace.templateBackground(c.req.param('key')))));
  app.post('/rongjing/templates',async c=>rongjingAction(c,async()=>c.json(await workspace.saveTemplate(await c.req.json()),201)));
  app.put('/rongjing/templates/:key',async c=>rongjingAction(c,async()=>c.json(await workspace.saveTemplate(await c.req.json(),c.req.param('key')))));
  return app;
}
