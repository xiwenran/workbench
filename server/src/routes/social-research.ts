import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { HTTPException } from 'hono/http-exception';
import type { SocialResearchWorkspace, ResearchInput } from '../../../packages/core/src/social-research/workspace.js';
import { localSessionGuard, type LocalSessionOptions } from '../local-session.js';
import type { ResearchEnvironmentManager } from '../../../packages/core/src/social-research/environment.js';
import { AssistantPreviewError, type AssistantResult } from "../../../packages/core/src/personal-assistant-preview.js";
import { Readable } from 'node:stream';
import type { YizhuanTopics } from '../../../packages/core/src/social-research/yizhuan-topics.js';
import { analyzeAuthorTopics } from '../../../packages/core/src/social-research/author-works.js';
import type { FeedbackTopicClassifier } from '../../../packages/core/src/operations-feedback-topics.js';

export function createSocialResearchRouter(service: SocialResearchWorkspace, options: LocalSessionOptions, environment?: ResearchEnvironmentManager,
  assistant?: { available(projectId: string): boolean; read(projectId: string, kind: string, id: string): Promise<AssistantResult> },
  topics?: Pick<YizhuanTopics, 'view' | 'refresh' | 'comments'> & Partial<Pick<YizhuanTopics, 'cachedAuthorWorks' | 'refreshAuthorWorks'>>,
  classifyAuthor?: FeedbackTopicClassifier) {
  const app = new Hono();
  app.use('/research/*', localSessionGuard(options));
  app.use('/research/*', bodyLimit({ maxSize: 64 * 1024 }));
  app.use('/research/*', async (c, next) => { c.header('Cache-Control', 'no-store'); await next(); });
  app.onError((error, c) => c.json({ error: error instanceof HTTPException && error.status === 413 ? '采集请求超过大小限制' : error.message || '采集操作失败' }, error instanceof HTTPException ? error.status : 400));
  if (topics) {
    app.get('/research/topics', async c => c.json(await topics.view()));
    app.post('/research/topics/refresh', async c => {
      const body = await c.req.json();
      if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length)
        return c.json({ error: '更新热点不接收额外参数。' }, 400);
      return c.json(await topics.refresh());
    });
    app.post('/research/topics/comments', async c => {
      const body = await c.req.json();
      if (!body || typeof body !== 'object' || Array.isArray(body) ||
        Object.keys(body).some(key => !['platform', 'input', 'cursor'].includes(key)) ||
        !['douyin', 'xiaohongshu'].includes(body.platform) || typeof body.input !== 'string')
        return c.json({ error: '评论查询参数无效。' }, 400);
      return c.json(await topics.comments(body.platform, body.input, body.cursor, c.req.raw.signal));
    });
  }
  if (environment) {
    app.get('/research/setup', async c => c.json(await environment.status()));
    app.post('/research/setup/:action', async c => {
      const body = await c.req.json();
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('环境设置参数无效');
      const action = c.req.param('action');
      if (action === 'directory' && Object.keys(body).every(k => ['root', 'useExisting'].includes(k)) && typeof body.root === 'string' && typeof body.useExisting === 'boolean')
        return c.json(await environment.select(body.root, body.useExisting));
      if (action === 'install' && Object.keys(body).length === 1 && body.acceptLicenses === true)
        return c.json(await environment.install(true), 202);
      if (action === 'app' && Object.keys(body).length === 2 && ['xhs', 'douyin'].includes(body.platform) && typeof body.file === 'string')
        return c.json(await environment.installApp(body.platform, body.file));
      throw new Error('环境操作或参数无效');
    });
  }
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
  app.get('/research/projects/:projectId/assistant-results', c => {
    try { return c.json({ available: assistant?.available(c.req.param('projectId')) ?? false }); }
    catch (error) {
      if (error instanceof AssistantPreviewError) return c.json({ error: error.message }, error.status);
      return c.json({ error: '助理预览运行不可用' }, 503);
    }
  });
  app.get('/research/projects/:projectId/assistant-results/:kind/:id', async c => {
    const { projectId, kind, id } = c.req.param();
    if (!assistant) return c.json({ error: '当前项目没有可查看的助理成果' }, 404);
    try { return c.json(await assistant.read(projectId, kind, id)); }
    catch (error) {
      if (error instanceof AssistantPreviewError) return c.json({ error: error.message }, error.status);
      return c.json({ error: '助理预览运行不可用' }, 503);
    }
  });
  app.get('/research/projects/:projectId/jobs', async c => {
    const jobs = await service.list(c.req.param('projectId'));
    return c.json(jobs.map(({ items, ...job }) => ({ ...job, itemCount: items.length })));
  });
  app.get('/research/projects/:projectId/accounts', async c => c.json(await service.accounts(c.req.param('projectId'))));
  const accountRoute = '/research/projects/:projectId/accounts/:accountId';
  const getAccount = async (projectId: string, accountId: string) => (await service.accounts(projectId)).find(item => item.id === accountId);
  app.get(accountRoute + '/works', async c => {
    const { projectId, accountId } = c.req.param();
    const account = await getAccount(projectId, accountId);
    if (!account) return c.json({ error: '找不到该关注账号。' }, 404);
    if (!topics?.cachedAuthorWorks) return c.json({ error: '当前工作台未启用作品缓存。' }, 503);
    return c.json(await topics.cachedAuthorWorks(account));
  });
  app.post(accountRoute + '/works/refresh', async c => {
    const body = await c.req.json();
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length)
      return c.json({ error: '刷新作品不接收额外参数。' }, 400);
    const { projectId, accountId } = c.req.param();
    const account = await getAccount(projectId, accountId);
    if (!account) return c.json({ error: '找不到该关注账号。' }, 404);
    if (!topics?.refreshAuthorWorks) return c.json({ error: '当前工作台未连接易撰作品查询。' }, 503);
    return c.json(await topics.refreshAuthorWorks(account));
  });
  app.post(accountRoute + '/topics', async c => {
    const { projectId, accountId } = c.req.param();
    const body = await c.req.json();
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 1 ||
      typeof body.sampleId !== 'string') return c.json({ error: '选题分析参数无效。' }, 400);
    const account = await getAccount(projectId, accountId);
    const result = account && await topics?.cachedAuthorWorks?.(account);
    if (!result || result.sampleId !== body.sampleId)
      return c.json({ error: '作品列表已变化，请刷新该账号后再分析。' }, 409);
    if (!classifyAuthor) return c.json({ error: '请先连接工作台 AI，再分析选题。' }, 503);
    const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(90_000)]);
    return c.json(await analyzeAuthorTopics(result, classifyAuthor, signal));
  });
  app.post('/research/projects/:projectId/accounts', async c => {
    const body = await c.req.json();
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        Object.keys(body).some(key => !['name', 'platform', 'url'].includes(key)))
      return c.json({ error: '账号信息无效' }, 400);
    return c.json(await service.addAccount(c.req.param('projectId'), body), 201);
  });
  app.get('/research/projects/:projectId/jobs/:id', async c =>
    c.json(await service.get(c.req.param('projectId'), c.req.param('id'))));
  app.post('/research/projects/:projectId/jobs/:id/:action', async c => {
    const action = c.req.param('action');
    if (!['cancel', 'retry'].includes(action)) throw new Error('采集操作无效');
    const body = await c.req.json();
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length) throw new Error('任务操作不接收额外参数');
    const result = action === 'cancel' ? await service.cancel(c.req.param('projectId'), c.req.param('id')) : await service.retry(c.req.param('projectId'), c.req.param('id'));
    return c.json(result, action === 'retry' ? 202 : 200);
  });
  app.get('/research/projects/:projectId/jobs/:id/downloads/:index/files/:fileIndex', async c => {
    if (!/^\d{1,2}$/.test(c.req.param('index')) || !/^\d{1,2}$/.test(c.req.param('fileIndex'))) throw new Error('文件编号无效');
    const file = await service.downloadFile(c.req.param('projectId'), c.req.param('id'), Number(c.req.param('index')), Number(c.req.param('fileIndex')));
    return new Response(Readable.toWeb(file.handle.createReadStream()) as ReadableStream<Uint8Array>, {
      headers: { 'Content-Type': file.mime, 'Content-Length': String(file.size), 'Cache-Control': 'no-store',
        'Content-Disposition': `attachment; filename="${file.name}"`, 'X-Content-Type-Options': 'nosniff' }
    });
  });
  app.post('/research/projects/:projectId/jobs', async c => {
    const body = await c.req.json();
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        Object.keys(body).some(key => !['source', 'input', 'maxPages', 'accountId'].includes(key)))
      return c.json({ error: '采集参数无效' }, 400);
    return c.json(await service.start(c.req.param('projectId'), body as ResearchInput), 202);
  });
  return app;
}
