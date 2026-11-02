import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { BrowserAutomationService } from '../../../packages/core/src/browser-automation-service.js';
import type { BrowserAutomationConfig, BrowserAutomationControl } from '../../../packages/core/src/browser-automation-types.js';
import { localSessionGuard, type LocalSessionOptions } from '../local-session.js';

export function createBrowserAutomationRouter(service: Pick<BrowserAutomationService, 'status' | 'configure' | 'control'>, authorization: LocalSessionOptions) {
  const app = new Hono();
  app.use('/browser-automation/*', localSessionGuard(authorization));
  app.use('/browser-automation/*', bodyLimit({ maxSize: 4096 }));
  app.get('/browser-automation/status', async c => {
    try { return c.json(await service.status()); }
    catch { return c.json({ error: '浏览器操作状态读取失败' }, 503); }
  });
  app.put('/browser-automation/config', async c => {
    let value: Record<string, unknown>;
    try { value = await c.req.json(); } catch { return c.json({ error: '配置格式有误' }, 400); }
    if (!value || Array.isArray(value) || typeof value !== 'object' || Object.keys(value).some(key => !['enabled', 'profileDirectory'].includes(key)) || typeof value.enabled !== 'boolean' ||
      (value.profileDirectory !== undefined && (typeof value.profileDirectory !== 'string' || !/^(Default|Profile [1-9]\d{0,5})?$/.test(value.profileDirectory)))) return c.json({ error: '浏览器配置参数有误' }, 400);
    try { return c.json(await service.configure(value as unknown as BrowserAutomationConfig)); }
    catch { return c.json({ error: '浏览器配置未能保存，请刷新状态后重试' }, 409); }
  });
  app.post('/browser-automation/control', async c => {
    let value: Record<string, unknown>;
    try { value = await c.req.json(); } catch { return c.json({ error: '操作格式有误' }, 400); }
    if (!value || Array.isArray(value) || typeof value !== 'object' || Object.keys(value).length !== 1 || !['connect', 'pause', 'resume', 'disconnect'].includes(value.action as string)) return c.json({ error: '浏览器操作参数有误' }, 400);
    try { return c.json(await service.control(value.action as BrowserAutomationControl)); }
    catch { return c.json({ error: '浏览器连接未能变更，请刷新状态后重试' }, 409); }
  });
  return app;
}
