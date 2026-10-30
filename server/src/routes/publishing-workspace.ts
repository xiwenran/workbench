import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { HTTPException } from 'hono/http-exception';
import { localSessionGuard, type LocalSessionOptions } from '../local-session.js';
import type { PublishingWorkspaceService } from '../../../packages/core/src/publishing-workspace.js';

function payload(value: unknown, keys: string[]) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) throw new Error('发布参数无效');
  return value as Record<string, any>;
}
function revision(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new Error('请先刷新当前发布数据');
  return value as number;
}
function project(c: Context) { const id = c.req.param('projectId'); if (!id) throw new Error('项目编号缺失'); return id; }
function entry(c: Context) { const id = c.req.param('id'); if (!id) throw new Error('任务或账号编号缺失'); return id; }
export function createPublishingWorkspaceRouter(service: PublishingWorkspaceService, options: LocalSessionOptions) {
  const app = new Hono();
  app.use('/publishing/*', localSessionGuard(options));
  app.use('/publishing/*', bodyLimit({ maxSize: 2_000_000 }));
  app.use('/publishing/*', async (c, next) => { c.header('Cache-Control', 'no-store'); await next(); });
  app.onError((error, c) => c.json({ error: error instanceof SyntaxError || error instanceof TypeError ? '发布参数或本地记录格式无效' : error.message || '发布操作失败' }, error instanceof HTTPException ? error.status : 400));
  const base = '/publishing/projects/:projectId';
  app.get(base, async c => c.json(await service.view(project(c))));
  app.get(base + '/tasks/:id/media/:index', async c => { const image = await service.media(project(c), entry(c), Number(c.req.param('index'))); return new Response(new Uint8Array(image.bytes), { headers: { 'Content-Type': image.contentType, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' } }); });
  app.post(base + '/connection', async c => { const b = payload(await c.req.json(), ['revision', 'address', 'apiKey']); return c.json(await service.setConnection(project(c), revision(b.revision), b as any)); });
  app.post(base + '/bindings', async c => { const b = payload(await c.req.json(), ['revision', 'name', 'channel', 'accountId', 'connectionId']); return c.json(await service.addBinding(project(c), revision(b.revision), b as any)); });
  app.post(base + '/bindings/:id/verify', async c => { const b = payload(await c.req.json(), ['revision']); return c.json(await service.verifyBinding(project(c), revision(b.revision), entry(c))); });
  app.post(base + '/bindings/:id/enabled', async c => { const b = payload(await c.req.json(), ['revision', 'enabled']); return c.json(await service.setBindingEnabled(project(c), revision(b.revision), entry(c), b.enabled)); });
  app.post(base + '/tasks', async c => { const b = payload(await c.req.json(), ['revision', 'bindingId', 'title', 'content', 'images', 'scheduledAt', 'review']); return c.json(await service.createTask(project(c), revision(b.revision), b as any)); });
  for (const action of ['prepare', 'verify', 'cancel'] as const) app.post(base + `/tasks/:id/${action}`, async c => {
    const b = payload(await c.req.json(), ['revision']); return c.json(await service[action](project(c), revision(b.revision), entry(c)));
  });
  app.post(base + '/tasks/:id/approve', async c => { const b = payload(await c.req.json(), ['revision', 'digest']); return c.json(await service.approve(project(c), revision(b.revision), entry(c), b.digest)); });
  app.post(base + '/tasks/:id/manual-publication', async c => { const b = payload(await c.req.json(), ['revision', 'digest', 'reference', 'confirmed']); return c.json(await service.registerManual(project(c), revision(b.revision), entry(c), b.digest, { reference: b.reference, confirmed: b.confirmed })); });
  app.post(base + '/tasks/:id/snapshot-cleanup-plan', async c => { const b = payload(await c.req.json(), ['revision']); return c.json(await service.previewSnapshotCleanup(project(c), revision(b.revision), entry(c))); });
  app.post(base + '/tasks/:id/snapshot-cleanup', async c => { const b = payload(await c.req.json(), ['revision', 'planDigest']); return c.json(await service.cleanupSnapshot(project(c), revision(b.revision), entry(c), b.planDigest)); });
  app.post(base + '/tasks/:id/retry-preparation', async c => {
    const b = payload(await c.req.json(), ['revision', 'digest', 'target']);
    if (b.target !== undefined && (typeof b.target !== 'string' || !/^[A-Fa-f0-9]{32}$/.test(b.target))) throw new Error('原准备页编号无效');
    return c.json(await service.retryPreparation(project(c), revision(b.revision), entry(c), b.digest, b.target));
  });
  app.post(base + '/tasks/:id/reschedule', async c => { const b = payload(await c.req.json(), ['revision', 'scheduledAt']); return c.json(await service.reschedule(project(c), revision(b.revision), entry(c), b.scheduledAt)); });
  app.post(base + '/tasks/:id/run', async c => { const b = payload(await c.req.json(), ['revision']); return c.json(await service.run(project(c), revision(b.revision), entry(c))); });
  app.post(base + '/scheduler/start', async c => { payload(await c.req.json(), []); return c.json(await service.start(project(c))); });
  app.post(base + '/scheduler/stop', async c => { payload(await c.req.json(), []); service.stop(project(c)); return c.json(await service.view(project(c))); });
  app.post(base + '/recover', async c => { payload(await c.req.json(), []); return c.json(await service.recoverProject(project(c))); });
  for (const action of ['recover', 'acknowledge'] as const) app.post(base + `/accounts/:id/${action}`, async c => {
    const b = payload(await c.req.json(), action === 'recover' ? [] : ['digest', 'reason']);
    const state = await service.view(project(c)), binding = state.bindings.find(item => item.id === c.req.param('id'));
    if (!binding) throw new Error('账号不属于当前项目');
    if (action === 'recover') await service.ledger.recover(binding.platform, binding.accountId);
    else await service.ledger.acknowledge(binding.platform, binding.accountId, b.digest, b.reason);
    return c.json(await service.view(project(c)));
  });
  return app;
}
