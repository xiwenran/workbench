import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { HTTPException } from 'hono/http-exception';
import { localSessionGuard, type LocalSessionOptions } from '../local-session.js';
import { MobileDouyinError, type MobileDouyinWorkspaceService } from '../../../packages/core/src/mobile-douyin-workspace.js';

export function createMobileDouyinRouter(service: MobileDouyinWorkspaceService, options: LocalSessionOptions) {
  const app=new Hono();
  app.use('/mobile-douyin/*',localSessionGuard(options));
  app.use('/mobile-douyin/*',bodyLimit({maxSize:32768}));
  app.onError((error,c)=>c.json({error:error instanceof MobileDouyinError?error.message:error instanceof SyntaxError?'请求格式无效。':'手机抖音操作未完成，请检查资料和手机后重试。'},error instanceof MobileDouyinError||error instanceof SyntaxError?400:error instanceof HTTPException?error.status:500));
  app.get('/mobile-douyin/workspace',async c=>c.json(await service.workspace(c.req.query('projectId')??'')));
  app.patch('/mobile-douyin/music',async c=>c.json(await service.updateMusic(await c.req.json())));
  app.post('/mobile-douyin/notes',async c=>{
    const data=await c.req.json();return c.json(await service.addNote(data.projectId,data,true),201);
  });
  app.get('/mobile-douyin/notes/:id/preview',async c=>{
    const value=await service.preview(c.req.query('projectId')??'',c.req.param('id'));
    c.header('Content-Type',value.contentType);c.header('Cache-Control','private, no-store');c.header('X-Content-Type-Options','nosniff');
    return c.body(new Uint8Array(value.bytes));
  });
  return app;
}
