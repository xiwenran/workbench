import { Hono } from 'hono';
import type { WechatChatImportService } from '../../../packages/core/src/wechat-chat-import-service.js';
import { localSessionGuard, type LocalSessionOptions } from '../local-session.js';
export function createWechatChatImportRouter(service: WechatChatImportService, options: LocalSessionOptions) {
  const app = new Hono();
  app.use('/wechat-chat-import/*', localSessionGuard(options));
  app.use('/wechat-chat-import/*', async (c, next) => { c.header('Cache-Control', 'no-store'); await next(); });
  app.get('/wechat-chat-import/status', async c => c.json(await service.status()));
  app.post('/wechat-chat-import/configure', async c => {
    try {
      const input = await c.req.json();
      if (!input || typeof input.enabled !== 'boolean' || typeof input.consent !== 'boolean' || Object.keys(input).some(k => !['enabled', 'consent'].includes(k))) return c.json({ error: '聊天导入设置格式有误' }, 400);
      return c.json(await service.configure(input.enabled, input.consent));
    } catch (e) { return c.json({ error: e instanceof Error ? e.message : '设置未保存' }, 400); }
  });
  app.post('/wechat-chat-import/retry', async c => {
    try {
      const input = await c.req.json();
      if (!input || typeof input.id !== 'string' || Object.keys(input).length !== 1) return c.json({ error: '任务编号有误' }, 400);
      return c.json(await service.retry(input.id));
    } catch (e) { return c.json({ error: e instanceof Error ? e.message : '任务未重试' }, 400); }
  });
  app.post('/wechat-chat-import/acknowledge', async c => {
    try {
      const input = await c.req.json();
      if (!input || typeof input.id !== 'string' || typeof input.state !== 'string' || Object.keys(input).some(k => !['id', 'state'].includes(k))) return c.json({ error: '任务回执格式有误' }, 400);
      return c.json(await service.acknowledge(input.id, input.state));
    } catch (e) { return c.json({ error: e instanceof Error ? e.message : '回执未保存' }, 400); }
  });
  return app;
}
