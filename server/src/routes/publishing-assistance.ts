import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { HTTPException } from 'hono/http-exception';
import { localSessionGuard, type LocalSessionOptions } from '../local-session.js';
import type { PublishingAssistanceService } from '../../../packages/core/src/publishing-assistance.js';

export function createPublishingAssistanceRouter(service: PublishingAssistanceService, options: LocalSessionOptions) {
  const app = new Hono();
  app.use('/publishing-assistance/*', localSessionGuard(options));
  app.use('/publishing-assistance/*', bodyLimit({ maxSize: 4096 }));
  app.use('/publishing-assistance/*', async (c, next) => { c.header('Cache-Control', 'no-store'); await next(); });
  app.onError((error, c) => c.json({ error: error instanceof SyntaxError || error instanceof TypeError ? '填写建议参数无效' : error.message }, error instanceof HTTPException ? error.status : 400));
  const base = '/publishing-assistance/projects/:projectId';
  app.get(base, async c => c.json(await service.list(c.req.param('projectId'))));
  for (const action of ['apply', 'dismiss'] as const) app.post(base + `/proposals/:id/${action}`, async c => {
    const b: unknown = await c.req.json();
    if (!b || typeof b !== 'object' || Array.isArray(b) || Object.keys(b).sort().join(',') !== 'confirmed,digest' || (b as { confirmed: unknown }).confirmed !== true || typeof (b as { digest: unknown }).digest !== 'string' || !/^[a-f0-9]{64}$/.test((b as { digest: string }).digest)) throw new Error('请在界面核对并明确确认设置建议');
    const method = action === 'apply' ? 'applySettingsSuggestion' : 'dismiss';
    return c.json(await service[method](c.req.param('projectId'), c.req.param('id'), (b as { digest: string }).digest));
  });
  return app;
}
