import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type Server } from 'node:http';
import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { createCanvas } from '@napi-rs/canvas';
import { startPublishingCli } from '../src/publishing-cli.js';
import { createRongjingRouter } from '../../../server/src/routes/rongjing.js';
import { createProjectsRouter } from '../../../server/src/routes/projects.js';
import { localSessionGuard } from '../../../server/src/local-session.js';
import { RongjingWorker, imageDimensions } from '../../../packages/core/src/rongjing-worker.js';
import { RongjingWorkspace } from '../../../packages/core/src/rongjing-workspace.js';
import type { WorkbenchService } from '../../../packages/core/src/workbench-service.js';

const cli = await import(new URL('../../../scripts/workbench-notes.mjs', import.meta.url).href);
const publish = await import(new URL('../../../scripts/workbench-publish.mjs', import.meta.url).href);
const jobId = '11111111-1111-4111-8111-111111111111';
const previewId = '22222222-2222-4222-8222-222222222222';
const projectId = 'notes-project';
async function root() { return fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'workbench-notes-test-')); }
function png(width: number, height: number, color: string, label = '') {
  const canvas = createCanvas(width, height), context = canvas.getContext('2d');
  context.fillStyle = color; context.fillRect(0, 0, width, height); context.fillStyle = '#243b67'; context.font = 'bold 40px sans-serif'; context.fillText(label, 25, 80);
  return canvas.toBuffer('image/png');
}
async function fixture(t: any, workspace?: RongjingWorkspace) {
  const dir = await root(), calls: { method: string; path: string }[] = [], uploads: { kind: string; bytes: number }[] = [];
  let running = false, disconnect = false, sourceCount = 0;
  const fake = {
    listTemplates: async () => ({ available: true, templates: [{ key: 'test/template' }] }),
    collageTemplates: async () => ({ templates: [] }), officeBackends: async () => ({ backends: [] }), music: async () => ({ items: [] }), commonTexts: async () => ({ texts: [] }),
    uploadSource: async (_id: string, bytes: Buffer) => { sourceCount++; if (sourceCount === 2 && disconnect) throw new Error('素材导入中断'); uploads.push({ kind: 'image', bytes: bytes.length }); return { sourceId: `source-${sourceCount}.png` }; },
    uploadAsset: async (_id: string, body: ReadableStream<Uint8Array>, kind: string) => { let count = 0; const reader = body.getReader(); while (true) { const next = await reader.read(); if (next.done) break; count += next.value.length; } uploads.push({ kind, bytes: count }); return { assetId: `asset.${kind}`, kind, bytes: count }; },
    uploadBackground: async () => ({ backgroundId: 'background.png' }),
    saveTemplate: async () => ({ template: { key: 'new-template' } }), detectTemplate: async () => ({ points: [] }), previewTemplate: async () => ({ previewId }),
    saveCollageTemplate: async () => ({ saved: true }), saveCommonTexts: async (texts: string[]) => ({ texts }),
    start: async () => ({ id: jobId, projectId, status: 'running', results: [] }), operation: async () => ({ id: jobId, projectId, status: 'running', results: [] }),
    readJob: async (id: string) => { if (id !== projectId) throw new Error('任务不属于当前项目'); return { id: jobId, projectId, status: running ? 'running' : 'completed', results: [], completed: 0, total: 0 }; },
    history: async () => ({ jobs: [{ id: jobId }] }), copyResults: async (_p: string, _j: string, directory: string) => ({ directory, files: [] }), cancel: () => ({ status: 'cancelled' }),
    startPreview: async () => ({ previewId, projectId, status: 'running' }),
    previewJob: (id: string) => { if (id !== projectId) throw new Error('预览不属于当前项目'); return { previewId, projectId, status: 'completed' }; },
    previewFile: async () => { const file = path.join(dir, 'preview.png'); await fs.writeFile(file, png(80, 60, '#ddd')); return file; },
    cancelPreview: async () => ({ status: 'cancelled' }), importMusic: async () => ({ items: [{ id: 'music-1' }] }),
  };
  const app = new Hono(); let port = 0;
  app.use('/api/*', (c, next) => localSessionGuard({ port, sessionToken: 'synthetic-notes-session' })(c, next));
  app.use('/api/*', async (c, next) => { calls.push({ method: c.req.method, path: c.req.path }); await next(); });
  app.get('/api/bootstrap', c => c.json({ businessWorkspaces: { rongjing: { id: projectId, name: '融景' }, publishing: { id: 'publishing-project', name: '发布管理' } } }));
  app.route('/api', createRongjingRouter({ rongjingWorkspace: workspace ?? fake } as unknown as WorkbenchService));
  app.route('/api', createProjectsRouter({ rongjingWorkspace: workspace ?? fake } as unknown as WorkbenchService));
  const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }) as Server;
  await new Promise<void>(resolve => server.listening ? resolve() : server.once('listening', resolve)); port = (server.address() as any).port;
  const socketPath = path.join(dir, 'cli.sock');
  const bridge = await startPublishingCli({ socketPath, session: () => ({ origin: `http://127.0.0.1:${port}`, token: 'synthetic-notes-session' }) });
  t.after(async () => { workspace?.stop(); await bridge.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  return { dir, socketPath, calls, uploads, cli: (args: string[]) => cli.runNotesCli(args, { socketPath }), raw: (request: unknown) => publish.sendPublishingRequest(socketPath, request), input: async (value: unknown) => { const file = path.join(dir, `input-${Math.random()}.json`); await fs.writeFile(file, JSON.stringify(value)); return file; }, running: () => { running = true; }, failSecondSource: () => { disconnect = true; } };
}

test('制作与发布自动选择各自工作区，查询命令实际进入现有路由', async t => {
  const f = await fixture(t);
  assert.equal((await f.cli(['context'])).result.project.id, projectId);
  const context = await publish.sendPublishingRequest(f.socketPath, { command: 'context', input: {} }); assert.equal(context.value.project.id, 'publishing-project');
  for (const action of ['templates', 'collage-templates', 'backends', 'music', 'common-texts', 'history']) await f.cli([action]);
  assert.ok(f.calls.some(c => c.path === `/api/projects/${projectId}/rongjing/jobs`));
  assert.equal(f.calls.some(c => c.path.startsWith('/api/zhifa/')), false);
});

test('图片和大于20MB的资料类素材通过流上传，不改变JSON协议上限', async t => {
  const f = await fixture(t), image = path.join(f.dir, 'page.png'), video = path.join(f.dir, 'clip.mp4');
  await fs.writeFile(image, png(100, 80, '#ccf')); await fs.writeFile(video, Buffer.alloc(1)); await fs.truncate(video, 21 * 1024 * 1024);
  await f.cli(['source', '--file', image]); await f.cli(['background', '--file', image]); await f.cli(['asset', '--file', video, '--kind', 'video']);
  assert.equal(f.uploads[0]!.kind, 'image'); assert.equal(f.uploads.at(-1)!.bytes, 21 * 1024 * 1024);
  await assert.rejects(f.cli(['source', '--file', video]), /扩展名/);
  const text = path.join(f.dir, 'private.txt'); await fs.writeFile(text, 'fixture-only'); const alias = path.join(f.dir, 'alias.png'); await fs.symlink(text, alias);
  await assert.rejects(f.cli(['source', '--file', alias]), /扩展名/);
});

test('文件夹按自然页序导入，过滤隐藏和临时项，中断后保留已返回来源而不自动重传', async t => {
  const f = await fixture(t), dir = path.join(f.dir, 'pages'); await fs.mkdir(dir);
  for (const name of ['10.png', '2.png', '1.png', '._page.png', '~$temp.png']) await fs.writeFile(path.join(dir, name), png(10, 10, '#fff'));
  f.failSecondSource(); const result = (await f.cli(['import-dir', '--kind', 'image', '--directory', dir])).result;
  assert.equal(result.status, 'partial'); assert.equal(result.imported.length, 1); assert.equal(path.basename(result.imported[0].file), '1.png'); assert.equal(result.failed.length, 1); assert.equal(path.basename(result.failed[0].file), '2.png'); assert.equal(result.notAttempted, 1); assert.equal(result.skipped, 2);
  await assert.rejects(f.cli(['import-dir', '--kind', 'office', '--directory', dir]), /--type/);
});

test('白名单制作操作和模板确认保留，任意代理、删除、备份恢复不能执行', async t => {
  const f = await fixture(t);
  for (const kind of ['office', 'collage', 'dewatermark', 'video', 'page-video', 'ai-background']) await f.cli(['operation', '--input', await f.input({ kind })]);
  await f.cli(['batch', '--input', await f.input({ groups: [] })]);
  await assert.rejects(f.cli(['template-save', '--input', await f.input({ template: {} })]), /--confirm/);
  await f.cli(['template-save', '--input', await f.input({ template: {} }), '--confirm']);
  for (const command of ['notes:settings', 'notes:cache-commit', 'notes:restore', 'notes:template-delete']) assert.equal((await f.raw({ command, input: {} })).ok, false);
  const injected = await f.raw({ command: 'notes:templates', input: { route: '/api/settings' } }); assert.equal(injected.ok, false);
  assert.equal(f.calls.some(c => /settings|trash|restores|cache/.test(c.path)), false);
});

test('预览先校验项目归属，再保存媒体；原文件不覆盖', async t => {
  const f = await fixture(t), output = path.join(f.dir, 'download.png');
  const foreign = await f.raw({ command: 'notes:preview-file', projectId: 'other-project', input: { previewId } }); assert.equal(foreign.ok, false);
  assert.equal(f.calls.some(c => c.path === `/api/rongjing/previews/${previewId}`), false);
  const result = await f.cli(['preview-file', '--id', previewId, '--output', output]); assert.equal(result.result.bytes, (await fs.stat(output)).size);
  const bytes = await fs.readFile(output); await assert.rejects(f.cli(['preview-file', '--id', previewId, '--output', output]), /EEXIST/); assert.deepEqual(await fs.readFile(output), bytes);
  const template = await f.cli(['template-preview', '--input', await f.input({ backgroundId: 'fixture' }), '--output', path.join(f.dir, 'template.png')]);
  assert.equal(template.result.previewId, previewId);
});

test('背景提示词只读取工作台统一文本，封面输入和已有输出先验证', async t => {
  const f = await fixture(t);
  const result = await f.cli(['bg-prompt']); assert.match(result.result.prompt, /3:4/); assert.match(result.result.prompt, /四个角/);
  assert.equal(f.calls.some(c => c.method === 'POST'), false);
  await assert.rejects(f.cli(['cover', '--input', await f.input({ sources: [], title: '课名', subtitle: '配套' }), '--output', path.join(f.dir, 'cover.png')]), /前两页/);
  const existing = path.join(f.dir, 'existing.png'); await fs.writeFile(existing, 'original');
  const before = f.calls.length; await assert.rejects(f.cli(['cover', '--output', existing]), /EEXIST/); assert.equal(f.calls.length, before);
});

test('等待超时只返回原任务，导出和取消均限定原任务', async t => {
  const f = await fixture(t); f.running(); const job = (await f.cli(['wait', '--id', jobId, '--timeout', '1'])).result;
  assert.equal(job.id, jobId); assert.equal(job.timedOut, true); assert.equal(job.status, 'running');
  assert.equal(f.calls.filter(c => c.method === 'POST').length, 0);
  await f.cli(['export', '--id', jobId, '--output', f.dir]); await f.cli(['cancel', '--id', jobId]);
  await assert.rejects(f.cli(['job', '--id', '../other']), /编号无效/);
});

const nativeWorker = process.env.TUYAN_TEST_NATIVE_RONGJING ?? '/Applications/工作台.app/Contents/Resources/runtime-resources/rongjing/darwin-arm64/tuyan-rongjing-worker';
test('安装组件真实出图：通过工作台路由导入、拼图、模板合成、导出并核对尺寸', { skip: process.platform !== 'darwin' || !existsSync(nativeWorker), timeout: 180000 }, async t => {
  const dir = await root(), project = path.join(dir, 'project'); await fs.mkdir(project);
  const workspace = new RongjingWorkspace(new RongjingWorker({ executable: nativeWorker, dataRoot: path.join(dir, 'data'), timeoutMs: 90000 }), async id => { assert.equal(id, projectId); return project; }, async () => { throw new Error('本测试仅使用已导入来源'); });
  t.after(() => workspace.stop());
  const f = await fixture(t, workspace);
  const page1 = path.join(dir, 'page-1.png'), page2 = path.join(dir, 'page-2.png'), background = path.join(dir, 'frame.png');
  await fs.writeFile(page1, png(400, 260, '#dce8ff', 'PAGE 1')); await fs.writeFile(page2, png(400, 260, '#ffe4c9', 'PAGE 2')); await fs.writeFile(background, png(800, 600, '#e6e0ec', 'CLASSROOM'));
  const one = (await f.cli(['source', '--file', page1])).result, two = (await f.cli(['source', '--file', page2])).result;
  const bg = (await f.cli(['background', '--file', background])).result;
  const saved = (await f.cli(['template-save', '--input', await f.input({ template: { backgroundId: bg.backgroundId, name: 'CLI验证', category: 'test', templateType: 'screen', points: [[100,150],[700,150],[700,550],[100,550]], outputWidth: 800, outputHeight: 600 } }), '--confirm'])).result;
  const sources = [{ sourceId: one.sourceId }, { sourceId: two.sourceId }];
  const exports = path.join(dir, 'exports'); await fs.mkdir(exports);
  const collage = (await f.cli(['operation', '--input', await f.input({ kind: 'collage', sources, template: { name: '两页', layout: 'grid', rows: 2, cols: 1, gap: 12, padding: 16, backgroundColor: '#fff', cellAspectRatio: 0, outputWidth: 480, outputHeight: 640, outputCount: 1 }, format: 'PNG' }), '--output', exports])).result;
  const collageJob = (await f.cli(['wait', '--id', collage.id, '--timeout', '90'])).result; assert.equal(collageJob.status, 'completed', JSON.stringify(collageJob));
  const composed = (await f.cli(['batch', '--input', await f.input({ groups: [{ id: 'pages', name: '两页', sources, templateKeys: [saved.template.key] }], format: 'PNG', fit: 'contain', maxWidth: 0, realismEnabled: false, realismStrength: 0 }), '--output', exports])).result;
  const composedJob = (await f.cli(['wait', '--id', composed.id, '--timeout', '90'])).result; assert.equal(composedJob.status, 'completed', JSON.stringify(composedJob)); assert.equal(composedJob.results.length, 2);
  await assert.rejects(fs.stat(path.join(project, 'visuals')), /ENOENT/);
  assert.deepEqual(await fs.readdir(path.join(project, '.rongjing', 'jobs')), []);
  const a = (await f.cli(['export', '--id', collage.id, '--output', exports])).result, b = (await f.cli(['export', '--id', composed.id, '--output', exports])).result;
  assert.equal(a.files.length, 1); assert.equal(b.files.length, 2);
  assert.deepEqual(imageDimensions(await fs.readFile(a.files[0])), { width: 480, height: 640, extension: 'png' });
  for (const file of b.files) assert.deepEqual(imageDimensions(await fs.readFile(file)), { width: 800, height: 600, extension: 'png' });
  const evidence = { root: dir, projectId, collageJob: collageJob.id, composedJob: composedJob.id, files: [...a.files, ...b.files], backends: (await f.cli(['backends'])).result };
  await fs.writeFile(path.join(dir, 'real-output.json'), JSON.stringify(evidence, null, 2)); console.log('WORKBENCH_NOTES_REAL_OUTPUT', JSON.stringify(evidence));
});
