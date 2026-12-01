import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { HTTPException } from 'hono/http-exception';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { localSessionGuard, type LocalSessionOptions } from '../local-session.js';
import { VideoWorkspaceError, type VideoWorkspaceService } from '../../../packages/core/src/video-workspace.js';

const idPattern = /^[a-f0-9-]{36}$/;
const required = (value: unknown, label: string) => {
  if (typeof value !== 'string' || !value.trim() || value.length > 200) throw new VideoWorkspaceError(`${label}无效。`);
  return value.trim();
};
const identifier = (value: string, label: string) => {
  if (!idPattern.test(value)) throw new VideoWorkspaceError(`${label}编号无效。`);
  return value;
};
const revision = (value: unknown): number => {
  if (!Number.isSafeInteger(value) || (value as number) < 1) throw new VideoWorkspaceError('内容版本无效。');
  return value as number;
};
const object = (value: unknown): Record<string, any> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new VideoWorkspaceError('请求格式无效。');
  return value;
};

/** 只接收业务服务完成归属校验后的路径；单范围读取支持播放器 seek。 */
async function videoFile(file: string, range: string | undefined, head: boolean): Promise<Response> {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  let streamed = false;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || await fs.realpath(file) !== file) throw new VideoWorkspaceError('视频文件不可用。', 403);
    const types: Record<string, string> = { '.mp4': 'video/mp4', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.ogg': 'audio/ogg', '.srt': 'application/x-subrip; charset=utf-8', '.json': 'application/json; charset=utf-8' };
    const headers = new Headers({ 'Content-Type': types[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
      'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store', 'Accept-Ranges': 'bytes' });
    let start = 0, end = stat.size - 1, status = 200;
    if (range !== undefined) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      let valid = !!match && !!(match[1] || match[2]) && stat.size > 0;
      if (valid && match) {
        if (!match[1]) {
          const suffix = Number(match[2]);
          valid = Number.isSafeInteger(suffix) && suffix > 0;
          start = Math.max(0, stat.size - suffix);
        } else {
          start = Number(match[1]);
          end = match[2] ? Number(match[2]) : stat.size - 1;
          valid = Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && start <= end && start < stat.size;
          end = Math.min(end, stat.size - 1);
        }
      }
      if (!valid) { headers.set('Content-Range', `bytes */${stat.size}`); headers.set('Content-Length', '0'); return new Response(null, { status: 416, headers }); }
      status = 206; headers.set('Content-Range', `bytes ${start}-${end}/${stat.size}`);
    }
    headers.set('Content-Length', String(stat.size ? end - start + 1 : 0));
    if (head || !stat.size) return new Response(null, { status, headers });
    const stream = handle.createReadStream({ start, end, autoClose: true });
    streamed = true;
    return new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>, { status, headers });
  } finally { if (!streamed) await handle.close(); }
}

export function createVideosRouter(service: VideoWorkspaceService, options: LocalSessionOptions) {
  const app = new Hono();
  app.use('/videos/*', localSessionGuard(options));
  app.use('/videos/*', async (c, next) => {
    if (c.req.method === 'PATCH' && /^(?:\/api)?\/videos\/[a-f0-9-]{36}$/.test(c.req.path)) return next();
    return bodyLimit({
      maxSize: /^(?:\/api)?\/videos\/[^/]+\/assets$/.test(c.req.path) ? 102 * 1024 * 1024 : 1024 * 1024,
      onError: c => c.json({ error: '视频请求超过大小限制。' }, 413)
    })(c, next);
  });
  app.onError((error, c) => {
    if (error instanceof VideoWorkspaceError) {
      const safe = /^[\u3400-\u9fff]/.test(error.message) && error.message.length < 240 && !/[\\/\n\r]/.test(error.message);
      const status = Number.isInteger(error.status) && error.status >= 400 && error.status < 600 ? error.status as ContentfulStatusCode : 400;
      return c.json({ error: safe ? error.message : '视频操作未完成，请检查所选内容。' }, status);
    }
    if (error instanceof SyntaxError) return c.json({ error: '请求格式无效。' }, 400);
    if (error instanceof HTTPException) return c.json({ error: error.status === 413 ? '视频请求超过大小限制。' : '视频请求无效。' }, error.status);
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return c.json({ error: '所选视频或文件不存在。' }, 404);
    if (['EACCES', 'EPERM', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '')) return c.json({ error: '所选视频文件无法访问。' }, 403);
    return c.json({ error: '视频操作未完成，请检查资料后重试。' }, 500);
  });
  app.get('/videos/workspace', async c => c.json(await service.workspace(required(c.req.query('projectId'), '项目'))));
  app.get('/videos/topics',async c=>c.json(await service.topics(required(c.req.query('projectId'),'项目'))));
  app.get('/videos/:id', async c => c.json(await service.get(required(c.req.query('projectId'), '项目'), identifier(c.req.param('id'), '视频'))));
  app.get('/videos/:id/usage', async c => c.json(await service.usage(required(c.req.query('projectId'), '项目'), identifier(c.req.param('id'), '视频'))));
  app.post('/videos', async c => {
    const data = object(await c.req.json());
    return c.json(await service.create(required(data.projectId, '项目'), { title: data.title, brief: data.brief, audience: data.audience, template: data.template, ratio: data.ratio, targetSeconds: data.targetSeconds, handdrawPreset:data.handdrawPreset }), 201);
  });
  app.patch('/videos/:id', async c => {
    const data = object(await c.req.json());
    return c.json(await service.update(required(data.projectId, '项目'), identifier(c.req.param('id'), '视频'), { ...data, revision: revision(data.revision) }));
  });
  app.post('/videos/:id/source', async c => {
    const data = object(await c.req.json());
    return c.json(await service.addSource(required(data.projectId, '项目'), identifier(c.req.param('id'), '视频'), { revision: revision(data.revision), title: data.title, text: data.text, url: data.url, knowledgePath: data.knowledgePath,knowledgeSection:data.knowledgeSection,knowledgeExcerpt:data.knowledgeExcerpt }));
  });
  app.post('/videos/:id/topic',async c=>{const data=object(await c.req.json());return c.json(await service.addTopic(required(data.projectId,'项目'),identifier(c.req.param('id'),'视频'),revision(data.revision),identifier(data.jobId,'选题'),data.index));});
  app.post('/videos/:id/assets', async c => {
    if (!c.req.header('content-type')?.toLowerCase().startsWith('multipart/form-data;')) return c.json({ error: '请选择图片或音频文件上传。' }, 415);
    const data = await c.req.formData();
    const file = data.get('file'), kind = data.get('kind'), reference = data.get('reference'), music = data.get('music');
    const version = data.get('revision');
    if (typeof version !== 'string' || !/^[1-9]\d*$/.test(version)) throw new VideoWorkspaceError('内容版本无效。');
    if (!(file instanceof File) || !['image', 'audio'].includes(String(kind)) || (reference !== null && reference !== 'true' && reference !== 'false') ||
      (music !== null && music !== 'true') || [...data.keys()].some(key => !['projectId', 'revision', 'kind', 'reference', 'music', 'file'].includes(key)) || [...data.keys()].some(key => data.getAll(key).length !== 1)) throw new VideoWorkspaceError('上传素材格式无效。');
    if (!file.size || file.size > (kind === 'image' ? 20 : 100) * 1024 * 1024) throw new VideoWorkspaceError('素材格式或大小不支持。');
    return c.json(await service.addAsset(required(data.get('projectId'), '项目'), identifier(c.req.param('id'), '视频'), {
      revision: revision(Number(version)), kind: kind as 'image' | 'audio', filename: file.name, bytes: Buffer.from(await file.arrayBuffer()), reference: reference === 'true', music: music === 'true'
    }), 201);
  });
  app.post('/videos/:id/captions', async c => {
    const data = object(await c.req.json());
    return c.json(await service.importCaptions(required(data.projectId, '项目'), identifier(c.req.param('id'), '视频'), revision(data.revision), data.srt));
  });
  app.post('/videos/:id/chat',async c=>{
    const data=object(await c.req.json());
    return c.json(await service.chat(required(data.projectId,'项目'),identifier(c.req.param('id'),'视频'),revision(data.revision),{text:data.text,threadId:required(data.threadId,'主创会话')}));
  });
  app.post('/videos/:id/voice/quote',async c=>{
    const data=object(await c.req.json());
    if(data.emotion!==undefined&&!['auto','calm'].includes(data.emotion))throw new VideoWorkspaceError('配音语气无效。');
    return c.json(await service.voiceQuote(required(data.projectId,'项目'),identifier(c.req.param('id'),'视频'),revision(data.revision),data.emotion??'auto'));
  });
  app.post('/videos/:id/images/quote', async c => {
    const data = object(await c.req.json());
    if (data.shotId !== undefined && (typeof data.shotId !== 'string' || !idPattern.test(data.shotId))) {
      throw new VideoWorkspaceError('分镜编号无效。');
    }
    const project = required(data.projectId, '项目');
    return c.json(await service.imageQuote(project, identifier(c.req.param('id'), '视频'), revision(data.revision), data.shotId));
  });
  for (const action of ['plan', 'images', 'preview', 'approve', 'render', 'cancel', 'recover', 'voice'] as const) app.post(`/videos/:id/${action}`, async c => {
    const data = object(await c.req.json()), projectId = required(data.projectId, '项目'), id = identifier(c.req.param('id'), '视频'), version = revision(data.revision);
    if (action === 'plan') return c.json(await service.plan(projectId, id, version));
    if (action === 'images') {
      if (data.shotId !== undefined && (typeof data.shotId !== 'string' || !idPattern.test(data.shotId))) throw new VideoWorkspaceError('分镜编号无效。');
      const confirmation: unknown = data.confirmation?.id;
      if (typeof confirmation !== 'string' || !/^[a-f0-9]{64}$/.test(confirmation)) {
        throw new VideoWorkspaceError('请先核对并确认当前版本的画面生成内容。', 409);
      }
      return c.json(await service.images(projectId, id, version, data.shotId, confirmation));
    }
    if (action === 'approve') return c.json(await service.approve(projectId, id, version));
    if (action === 'recover') return c.json(await service.recover(projectId, id, version));
    if (action === 'voice') {
      if(data.confirmation!==undefined && (!data.confirmation || typeof data.confirmation.quoteId!=='string' || !Number.isFinite(data.confirmation.approvedMaxRmb) || data.confirmation.approvedMaxRmb<0 || !['auto','calm'].includes(data.confirmation.emotion)))throw new VideoWorkspaceError('配音费用确认无效。');
      return c.json(await service.voice(projectId, id, version,data.confirmation));
    }
    if (action === 'cancel') {
      if ((await service.get(projectId, id)).revision !== version) throw new VideoWorkspaceError('内容已更新，请刷新后再操作。', 409);
      return c.json(await service.cancel(projectId, id));
    }
    return c.json(await service.preview(projectId, id, version, action === 'render'));
  });
  app.get('/videos/:id/media/:assetId', async c => {
    const media = await service.media(required(c.req.query('projectId'), '项目'), identifier(c.req.param('id'), '视频'), identifier(c.req.param('assetId'), '素材'));
    return videoFile(media.file, c.req.header('range'), c.req.method === 'HEAD');
  });
  app.get('/videos/:id/output/:index/:kind', async c => {
    const index = c.req.param('index'), kind = c.req.param('kind');
    if (!/^(?:0|[1-9]\d*)$/.test(index) || !Number.isSafeInteger(Number(index)) || !['video', 'cover', 'subtitles', 'report'].includes(kind)) throw new VideoWorkspaceError('导出结果编号或类型无效。');
    const file = await service.output(required(c.req.query('projectId'), '项目'), identifier(c.req.param('id'), '视频'), Number(index), kind);
    return videoFile(file, c.req.header('range'), c.req.method === 'HEAD');
  });
  return app;
}
