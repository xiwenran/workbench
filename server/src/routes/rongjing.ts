import { Hono, type Context } from 'hono';
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import type { WorkbenchService } from '../../../packages/core/src/workbench-service.js';

export async function rongjingAction(c:Context,action:()=>Promise<Response>) {
  try {return await action();}
  catch(error) {
    const message=error instanceof Error ? error.message : '';
    const safe=/^[\u3400-\u9fff]/.test(message)&&!/[\/\\\n]/.test(message)&&message.length<120;
    return c.json({error:safe?message:'图片操作失败，请检查所选图片与模板'},400);
  }
}

export async function rongjingMedia(file:string,range?:string) {
  const extension=file.slice(file.lastIndexOf('.')).toLowerCase();
  const mime:Record<string,string>={'.mp4':'video/mp4','.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.webp':'image/webp','.bmp':'image/bmp','.tif':'image/tiff','.tiff':'image/tiff','.mp3':'audio/mpeg','.wav':'audio/wav','.m4a':'audio/mp4','.aac':'audio/aac','.flac':'audio/flac','.ogg':'audio/ogg','.opus':'audio/ogg','.wma':'audio/x-ms-wma'};
  const stat=await fs.stat(file),headers:Record<string,string>={'Content-Type':mime[extension]??'application/octet-stream','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Accept-Ranges':'bytes'};
  let start=0,end=stat.size-1,status=200;
  if(range){const match=/^bytes=(\d+)-(\d*)$/.exec(range);if(!match)return new Response(null,{status:416,headers:{'Content-Range':`bytes */${stat.size}`}});start=Number(match[1]);end=match[2]?Math.min(Number(match[2]),end):end;if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start>end||start<0||start>=stat.size)return new Response(null,{status:416,headers:{'Content-Range':`bytes */${stat.size}`}});status=206;headers['Content-Range']=`bytes ${start}-${end}/${stat.size}`;}
  headers['Content-Length']=String(end-start+1);
  return new Response(Readable.toWeb(createReadStream(file,{start,end})) as ReadableStream<Uint8Array>,{status,headers});
}

export function createRongjingRouter(svc:WorkbenchService) {
  const app=new Hono(), workspace=svc.rongjingWorkspace;
  app.onError((_error,c)=>c.json({error:'图片操作失败，请检查所选图片与模板'},400));
  const image=async(file:string)=>{const type={'.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.webp':'image/webp','.bmp':'image/bmp','.tif':'image/tiff','.tiff':'image/tiff'}[file.slice(file.lastIndexOf('.')).toLowerCase()]??'image/jpeg';return new Response(new Uint8Array(await fs.readFile(file)),{headers:{'Content-Type':type,'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}});};
  app.get('/rongjing/templates',async c=>rongjingAction(c,async()=>c.json(await workspace.listTemplates())));
  app.post('/rongjing/backgrounds',async c=>rongjingAction(c,async()=>c.json(await workspace.uploadBackground((await c.req.json()).data),201)));
  app.get('/rongjing/backgrounds/:id',async c=>rongjingAction(c,async()=>image(await workspace.background(c.req.param('id')))));
  app.get('/rongjing/templates/:key/background',async c=>rongjingAction(c,async()=>image(await workspace.templateBackground(c.req.param('key')))));
  app.post('/rongjing/templates',async c=>rongjingAction(c,async()=>c.json(await workspace.saveTemplate(await c.req.json()),201)));
  app.put('/rongjing/templates/:key',async c=>rongjingAction(c,async()=>c.json(await workspace.saveTemplate(await c.req.json(),c.req.param('key')))));
  app.post('/rongjing/detect',async c=>rongjingAction(c,async()=>c.json(await workspace.detectTemplate(await c.req.json()))));
  app.post('/rongjing/previews',async c=>rongjingAction(c,async()=>c.json(await workspace.previewTemplate(await c.req.json()))));
  app.get('/rongjing/previews/:id',async c=>rongjingAction(c,async()=>rongjingMedia(await workspace.previewFile(c.req.param('id'),c.req.query('variant')??'processed'),c.req.header('Range'))));
  app.post('/rongjing/templates/:key/trash',async c=>rongjingAction(c,async()=>c.json(await workspace.trashTemplate(c.req.param('key'),await c.req.json()))));
  app.get('/rongjing/collage-templates',async c=>rongjingAction(c,async()=>c.json(await workspace.collageTemplates())));
  app.get('/rongjing/common-texts',async c=>rongjingAction(c,async()=>c.json(await workspace.commonTexts())));
  app.put('/rongjing/common-texts',async c=>rongjingAction(c,async()=>c.json(await workspace.saveCommonTexts((await c.req.json()).texts))));
  app.put('/rongjing/collage-templates/:name',async c=>rongjingAction(c,async()=>c.json(await workspace.saveCollageTemplate(c.req.param('name'),(await c.req.json()).template))));
  app.post('/rongjing/collage-templates/:name/trash',async c=>rongjingAction(c,async()=>c.json(await workspace.trashCollageTemplate(c.req.param('name'),await c.req.json()))));
  app.get('/rongjing/music',async c=>rongjingAction(c,async()=>c.json(await workspace.music())));
  app.get('/rongjing/music/:id/content',async c=>rongjingAction(c,async()=>rongjingMedia(await workspace.musicFile(c.req.param('id')),c.req.header('Range'))));
  app.get('/rongjing/office-backends',async c=>rongjingAction(c,async()=>c.json(await workspace.officeBackends())));
  app.post('/rongjing/backups',async c=>rongjingAction(c,async()=>c.json(await workspace.backup.export(),201)));
  app.get('/rongjing/backups/:id/content',async c=>rongjingAction(c,async()=>{
    const file=await workspace.backup.archiveFile(c.req.param('id'),'backups');
    const response=await rongjingMedia(file);response.headers.set('Content-Type','application/zip');response.headers.set('Content-Disposition',`attachment; filename="tuyan-rongjing-${c.req.param('id')}.zip"`);return response;
  }));
  app.post('/rongjing/restore-uploads',async c=>rongjingAction(c,async()=>c.json(await workspace.backup.upload(c.req.raw.body,c.req.raw.signal),201)));
  app.post('/rongjing/restores/preview',async c=>rongjingAction(c,async()=>c.json(await workspace.backup.preview(await c.req.json()))));
  app.post('/rongjing/restores/commit',async c=>rongjingAction(c,async()=>c.json(await workspace.backup.commit(await c.req.json()))));
  app.get('/rongjing/cache',async c=>rongjingAction(c,async()=>c.json(await workspace.backup.cacheStats(Number(c.req.query('days')??30)))));
  app.post('/rongjing/cache/preview',async c=>rongjingAction(c,async()=>c.json(await workspace.backup.cachePreview((await c.req.json()).days))));
  app.post('/rongjing/cache/commit',async c=>rongjingAction(c,async()=>c.json(await workspace.backup.cacheCommit(await c.req.json()))));
  return app;
}
