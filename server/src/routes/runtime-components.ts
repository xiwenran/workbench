import { Hono } from 'hono';
import { RUNTIME_COMPONENT_IDS } from '../../../packages/core/src/runtime-component-types.js';
import type { RuntimeComponentHost } from '../../../packages/core/src/runtime-component-host.js';
import { localSessionGuard, type LocalSessionOptions } from '../local-session.js';

export function createRuntimeComponentsRouter(host: RuntimeComponentHost | undefined, authorization: LocalSessionOptions) {
  const app = new Hono();
  app.use('/runtime-components', localSessionGuard(authorization));
  app.use('/runtime-components/*', localSessionGuard(authorization));
  app.get('/runtime-components', async c => c.json(host ? await host.status() : { mode: 'full', components: [] }));
  app.post('/runtime-components/:id/prepare', async c => {
    const id = RUNTIME_COMPONENT_IDS.find(value => value === c.req.param('id'));
    if (!id || Object.keys(c.req.query()).length || (await c.req.text()).trim()) return c.json({ error: '组件标识无效', code: 'COMPONENT_INVALID' }, 400);
    if (!host) return c.json({ error: '当前版本使用随包组件', code: 'COMPONENT_MODE_FULL' }, 409);
    try { return c.json(await host.prepare(id), 202); }
    catch { return c.json({ error: '组件准备未启动，请检查组件状态后重试', code: 'COMPONENT_PREPARE_FAILED' }, 503); }
  });
  return app;
}
