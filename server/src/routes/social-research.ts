import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { SocialResearchWorkspace, ResearchInput } from '../../../packages/core/src/social-research/workspace.js';
import { localSessionGuard, type LocalSessionOptions } from '../local-session.js';

export function createSocialResearchRouter(service: SocialResearchWorkspace, options: LocalSessionOptions) {
  const app = new Hono();
  app.use('*', localSessionGuard(options));
  app.use('*', bodyLimit({ maxSize: 64 * 1024 }));
  app.use('*', async (c, next) => { c.header('Cache-Control', 'no-store'); await next(); });
  app.onError((error, c) => c.json({ error: error.message || '采集操作失败' }, 400));
  app.get('/research/environment/:platform', async c => {
    const platform = c.req.param('platform');
    if (platform !== 'xhs' && platform !== 'douyin') return c.json({ error: '平台无效' }, 400);
    return c.json(await service.environment(platform));
  });
  app.post('/research/device/:platform/:action', async c => {
    const { platform, action } = c.req.param();
    if ((platform !== 'xhs' && platform !== 'douyin') || (action !== 'start' && action !== 'stop'))
      return c.json({ error: '设备操作无效' }, 400);
    const body = await c.req.json();
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length)
      return c.json({ error: '设备操作不接收自定义参数' }, 400);
    return c.json(await service.device(action, platform));
  });
  app.get('/research/projects/:projectId/jobs', async c => {
    const jobs = await service.list(c.req.param('projectId'));
    return c.json(jobs.map(({ items, ...job }) => ({ ...job, itemCount: items.length })));
  });
  app.get('/research/projects/:projectId/accounts', async c => c.json(await service.accounts(c.req.param('projectId'))));
  app.post('/research/projects/:projectId/accounts', async c => {
    const body = await c.req.json();
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        Object.keys(body).some(key => !['name', 'platform', 'url'].includes(key)))
      return c.json({ error: '账号信息无效' }, 400);
    return c.json(await service.addAccount(c.req.param('projectId'), body), 201);
  });
  app.get('/research/projects/:projectId/jobs/:id', async c =>
    c.json(await service.get(c.req.param('projectId'), c.req.param('id'))));
  app.post('/research/projects/:projectId/jobs', async c => {
    const body = await c.req.json();
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        Object.keys(body).some(key => !['source', 'input', 'maxPages', 'accountId'].includes(key)))
      return c.json({ error: '采集参数无效' }, 400);
    return c.json(await service.start(c.req.param('projectId'), body as ResearchInput), 202);
  });
  return app;
}
