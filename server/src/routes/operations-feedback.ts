import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { HTTPException } from 'hono/http-exception';
import { localSessionGuard, type LocalSessionOptions } from '../local-session.js';
import type { OperationsFeedbackService } from '../../../packages/core/src/operations-feedback.js';
import { checkFeedbackSource } from '../../../packages/core/src/operations-feedback-sources.js';

function payload(value: unknown, keys: string[]) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !keys.includes(k))) throw new Error('反馈参数无效');
  return value as Record<string, any>;
}
export function createOperationsFeedbackRouter(service: OperationsFeedbackService, options: LocalSessionOptions) {
  const app = new Hono();
  app.use('/operations-feedback/*', localSessionGuard(options));
  app.use('/operations-feedback/*', bodyLimit({ maxSize: 2_100_000 }));
  app.use('/operations-feedback/*', async (c,next) => { c.header('Cache-Control','no-store'); await next(); });
  app.onError((error,c) => c.json({ error: error instanceof HTTPException && error.status === 413 ? '数据文件超过大小限制' : error.message || '反馈操作未完成' }, error instanceof HTTPException && error.status === 413 ? 413 : 400));
  const base = '/operations-feedback/projects/:projectId';
  app.get(base, async c => c.json(await service.view(c.req.param('projectId'))));
  app.post(base + '/platform-trend', async c => {
    const b=payload(await c.req.json(),['accountId','accountIds','platform','startDate','endDate']);
    return c.json(await service.platformTrend(c.req.param('projectId'),b as Parameters<typeof service.platformTrend>[1],c.req.raw.signal));
  });
  app.post(base + '/topics/classify', async c => {
    const b=payload(await c.req.json(),['retry']);
    return c.json(await service.classifyTopics(c.req.param('projectId'),b));
  });
  app.post(base + '/accounts', async c => {
    const b = payload(await c.req.json(), ['platform','name','platformAccountId']);
    return c.json(await service.addAccount(c.req.param('projectId'), b as Parameters<typeof service.addAccount>[1]),201);
  });
  app.post(base + '/publications', async c => {
    const b = payload(await c.req.json(), ['accountId','platformPostId','title','url','publishedAt','topic']);
    return c.json(await service.addPublication(c.req.param('projectId'), b as Parameters<typeof service.addPublication>[1]),201);
  });
  app.post(base + '/publications/:publicationId/metadata', async c => {
    const b=payload(await c.req.json(),['topic','publishedAt']);
    return c.json(await service.updatePublication(c.req.param('projectId'),c.req.param('publicationId'),b as Parameters<typeof service.updatePublication>[2]));
  });
  app.post(base + '/inspect', async c => {
    const b = payload(await c.req.json(), ['text','format']);
    return c.json(await service.inspect(c.req.param('projectId'), b as Parameters<typeof service.inspect>[1]));
  });
  app.post(base + '/preview', async c => {
    const b = payload(await c.req.json(), ['accountId','fileName','text','format','mapping','observedAt','basis','periodStart','periodEnd']);
    return c.json(await service.previewImport(c.req.param('projectId'), b as Parameters<typeof service.previewImport>[1]));
  });
  app.post(base + '/confirm', async c => {
    const b = payload(await c.req.json(), ['token','confirmed']);
    if (b.confirmed !== true || typeof b.token !== 'string') throw new Error('请先预览并明确确认本次导入');
    return c.json(await service.confirmImport(c.req.param('projectId'),b.token));
  });
  app.post(base + '/source-check', async c => {
    await service.view(c.req.param('projectId'));
    const b = payload(await c.req.json(), ['source','url']);
    if (b.url !== undefined && typeof b.url !== 'string') throw new Error('连接地址无效');
    return c.json(await checkFeedbackSource(b as Parameters<typeof checkFeedbackSource>[0]));
  });
  app.post(base + '/yixiaoer/fetch', async c => {
    const b = payload(await c.req.json(), ['accountId']);
    return c.json(await service.fetchYixiaoer(c.req.param('projectId'), b.accountId));
  });
  app.post(base + '/yixiaoer/preview', async c => {
    const b = payload(await c.req.json(), ['token','mapping','basis','confirmedCumulative']);
    return c.json(await service.previewYixiaoer(c.req.param('projectId'), b as Parameters<typeof service.previewYixiaoer>[1]));
  });
  app.post(base + '/bitbrowser/fetch', async c => {
    const b = payload(await c.req.json(), ['accountId']);
    return c.json(await service.fetchBitbrowser(c.req.param('projectId'), b.accountId));
  });
  app.post(base + '/bitbrowser/preview', async c => {
    const b = payload(await c.req.json(), ['token','mapping','basis','confirmedCumulative']);
    return c.json(await service.previewBitbrowser(c.req.param('projectId'), b as Parameters<typeof service.previewBitbrowser>[1]));
  });
  app.post(base + '/schedule', async c => {
    const b = payload(await c.req.json(), ['accountId','enabled','intervalHours']);
    return c.json(await service.setSchedule(c.req.param('projectId'), b as Parameters<typeof service.setSchedule>[1]));
  });
  app.post(base + '/collect', async c => {
    const b = payload(await c.req.json(), ['accountId']);
    return c.json(await service.collectNow(c.req.param('projectId'), b.accountId));
  });
  return app;
}
