import fs, { type FileHandle } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { rongjingBackgroundPrompt } from '../../../packages/core/src/rongjing-background-prompt.js';
import type { RongjingAIInput } from '../../../packages/core/src/rongjing-workspace.js';

export interface NotesTransfer { upload?: { file: FileHandle; size: number }; media?: boolean }
export type NotesApi = (route: string, body?: unknown, method?: string, transfer?: NotesTransfer) => Promise<any>;
const actions = new Set(['context', 'templates', 'collage-templates', 'backends', 'music', 'common-texts', 'source', 'asset', 'background', 'bg-prompt', 'cover', 'template-save', 'template-detect', 'template-preview', 'collage-save', 'common-text-save', 'batch', 'operation', 'job', 'history', 'export', 'cancel', 'preview', 'preview-status', 'preview-file', 'preview-release', 'music-import']);
export function isNotesCommand(command: string) { return command.startsWith('notes:') && actions.has(command.slice(6)); }
function object(value: unknown): Record<string, unknown> { if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('制作参数须为对象'); return value as Record<string, unknown>; }
function keys(value: Record<string, unknown>, allowed: string[]) { if (Object.keys(value).some(key => !allowed.includes(key))) throw new Error('制作命令包含未支持的参数'); }
function text(value: unknown, field: string) { if (typeof value !== 'string' || !value.trim() || value.length > 1500 || /[\x00-\x1f]/.test(value)) throw new Error(`${field}无效`); return value; }
function id(value: unknown) { const result = text(value, '任务编号'); if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(result)) throw new Error('任务编号无效'); return result; }
const extensions = {
  image: ['.png', '.jpg', '.jpeg'], office: ['.ppt', '.pptx', '.doc', '.docx'],
  video: ['.mp4', '.mov', '.avi', '.mkv', '.m4v', '.webm'], audio: ['.mp3', '.wav', '.m4a', '.aac', '.flac', '.ogg', '.opus', '.wma'],
};
async function withFile(input: Record<string, unknown>, kind: keyof typeof extensions, run: (transfer: NotesTransfer, name: string) => Promise<any>) {
  const selected = text(input.file, '素材路径');
  if (!path.isAbsolute(selected)) throw new Error('素材路径须为绝对路径');
  const real = await fs.realpath(selected);
  if (!extensions[kind].includes(path.extname(real).toLowerCase())) throw new Error('素材扩展名与类型不一致');
  const file = await fs.open(real, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = await file.stat();
    if (!before.isFile() || !before.size || before.size > (kind === 'image' ? 20 : 512) * 1024 * 1024) throw new Error(kind === 'image' ? '单张图片须为 1 字节至 20 MB' : '单个资料、视频或音频须为 1 字节至 512 MB');
    const result = await run({ upload: { file, size: before.size } }, path.basename(real));
    const after = await file.stat();
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) throw new Error('上传期间素材发生变化，请检查已登记素材，不自动重传');
    return result;
  } finally { await file.close(); }
}

/** Only maps typed making operations; authentication and transport remain in the app. */
export async function runNotesCommand(command: string, projectId: string, raw: unknown, api: NotesApi, confirmed: boolean) {
  if (!isNotesCommand(command)) throw new Error('不支持此制作命令');
  const action = command.slice(6), input = object(raw);
  const base = `/api/projects/${encodeURIComponent(projectId)}/rongjing`;
  const reads: Record<string, string> = { templates: '/api/rongjing/templates', 'collage-templates': '/api/rongjing/collage-templates', backends: '/api/rongjing/office-backends', music: '/api/rongjing/music', 'common-texts': '/api/rongjing/common-texts', history: `${base}/jobs` };
  if (reads[action]) { keys(input, []); return api(reads[action]); }
  if (action === 'bg-prompt') {
    keys(input, ['target', 'device', 'scene', 'greenscreen', 'decor', 'light', 'angle', 'extra', 'aspectRatio']);
    const value = { target: '笔记本室内', device: '笔记本电脑', scene: '自然连贯的普通教师住宅或办公室', greenscreen: true, decor: '少量朴素生活物件', light: '环境偏暗、屏幕区域清晰', angle: '轻斜拍，完整露出自然横向16:9屏幕四角', extra: '', aspectRatio: '3:4', ...input, count: 1 };
    if (!['1:1', '16:9', '9:16', '4:3', '3:4'].includes(String(value.aspectRatio)) || typeof value.greenscreen !== 'boolean') throw new Error('背景画幅或绿幕参数无效');
    for (const name of ['target', 'device', 'scene', 'decor', 'light', 'angle']) text(value[name as keyof typeof value], name);
    if (typeof value.extra !== 'string' || value.extra.length > 1500) throw new Error('背景补充要求无效');
    return { prompt: rongjingBackgroundPrompt(value as RongjingAIInput) };
  }
  if (action === 'cover') {
    keys(input, ['sources', 'title', 'subtitle']);
    const title = text(input.title, '封面课名'), subtitle = text(input.subtitle, '配套说明');
    if (title.length > 100 || subtitle.length > 100) throw new Error('封面每行最多100个字符');
    if (!Array.isArray(input.sources) || input.sources.length !== 2) throw new Error('封面须提供前两页的来源编号');
    const images = [];
    for (const raw of input.sources) {
      const source = object(raw); keys(source, ['sourceId']);
      const media = await api(`${base}/sources/${encodeURIComponent(text(source.sourceId, '图片来源编号'))}`, undefined, 'GET', { media: true });
      if (!/^image\/(png|jpeg)$/.test(media.contentType) || typeof media.base64 !== 'string') throw new Error('封面来源须为PNG或JPEG图片');
      images.push({ previewUrl: `data:${media.contentType};base64,${media.base64}` });
    }
    const { BrowserWindow } = await import('electron');
    if (!BrowserWindow) throw new Error('双页封面须由包含渲染资源的工作台应用执行');
    const script = await fs.readFile(path.join(path.dirname(fileURLToPath(import.meta.url)), 'notes-renderer.js'), 'utf8');
    const window = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.webContents.on('will-navigate', event => event.preventDefault());
    const timer = setTimeout(() => { if (!window.isDestroyed()) window.destroy(); }, 30000);
    try {
      await window.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent('<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\' \'unsafe-eval\'; img-src data:"><body></body>'));
      const result = await window.webContents.executeJavaScript(`${script}\nwindow.workbenchNotesRender(${JSON.stringify({ images, title, subtitle })})`);
      if (result.width !== 1920 || result.height !== 2560 || typeof result.base64 !== 'string' || result.base64.length > 27_000_000) throw new Error('封面渲染结果无效');
      const source = await api(`${base}/sources`, { data: `data:image/png;base64,${result.base64}` });
      return { ...result, sourceId: source.sourceId };
    } finally { clearTimeout(timer); if (!window.isDestroyed()) window.destroy(); }
  }
  if (action === 'source') { keys(input, ['file']); return withFile(input, 'image', transfer => api(`${base}/sources`, undefined, 'POST', transfer)); }
  if (action === 'asset') {
    keys(input, ['file', 'kind']);
    if (!['office', 'video', 'audio'].includes(String(input.kind))) throw new Error('资料类型须为 office、video 或 audio');
    return withFile(input, input.kind as 'office' | 'video' | 'audio', (transfer, name) => api(`${base}/assets?${new URLSearchParams({ kind: String(input.kind), name })}`, undefined, 'POST', transfer));
  }
  if (action === 'background') {
    keys(input, ['file']);
    return withFile(input, 'image', async (transfer, name) => {
      const bytes = await transfer.upload!.file.readFile();
      return api('/api/rongjing/backgrounds', { data: `data:image/${path.extname(name).toLowerCase() === '.png' ? 'png' : 'jpeg'};base64,${bytes.toString('base64')}` });
    });
  }
  if (action === 'template-save') {
    keys(input, ['template', 'key']); if (!confirmed) throw new Error('保存共享模板须显式 --confirm');
    const template = object(input.template);
    return api(input.key === undefined ? '/api/rongjing/templates' : `/api/rongjing/templates/${encodeURIComponent(text(input.key, '模板键'))}`, template, input.key === undefined ? 'POST' : 'PUT');
  }
  if (action === 'template-detect' || action === 'template-preview') {
    keys(input, action === 'template-detect' ? ['backgroundId', 'templateKey', 'templateType'] : ['backgroundId', 'templateKey', 'templateType', 'sourceBackgroundId', 'points', 'fit']);
    const result = await api(`/api/rongjing/${action === 'template-detect' ? 'detect' : 'previews'}`, input);
    if (action === 'template-detect') return result;
    // Download only the preview just created by this request; never accept an arbitrary global id.
    return { ...result, ...await api(`/api/rongjing/previews/${id(result.previewId)}`, undefined, 'GET', { media: true }) };
  }
  if (action === 'collage-save' || action === 'common-text-save') {
    if (!confirmed) throw new Error('保存共享制作设置须显式 --confirm');
    if (action === 'collage-save') { keys(input, ['name', 'template']); return api(`/api/rongjing/collage-templates/${encodeURIComponent(text(input.name, '拼图预设名称'))}`, { template: object(input.template) }, 'PUT'); }
    keys(input, ['texts']); return api('/api/rongjing/common-texts', input, 'PUT');
  }
  if (action === 'batch') { keys(input, ['groups', 'format', 'fit', 'maxWidth', 'realismEnabled', 'realismStrength', 'diversify', 'outputDirectory']); return api(`${base}/jobs`, input); }
  if (action === 'operation') {
    const allowed: Record<string, string[]> = {
      office: ['assetIds', 'documentType', 'maxPages', 'backend'],
      collage: ['sources', 'template', 'format', 'diversify', 'backgroundId', 'backgroundBlur'],
      dewatermark: ['sources', 'strength', 'format'], video: ['assetIds', 'templateKeys', 'realismEnabled', 'realismStrength', 'maxWidth'],
      'page-video': ['groups', 'holdSeconds', 'turnSeconds', 'fps', 'direction', 'musicMode', 'musicIds', 'musicVolume', 'realismEnabled', 'realismStrength', 'maxWidth'],
      'ai-background': ['target', 'device', 'scene', 'greenscreen', 'decor', 'light', 'angle', 'extra', 'aspectRatio', 'count'],
    };
    if (!allowed[String(input.kind)]) throw new Error('制作任务类型无效');
    keys(input, ['kind', 'outputDirectory', ...allowed[String(input.kind)]!]); return api(`${base}/operations`, input);
  }
  if (['job', 'cancel', 'export'].includes(action)) {
    keys(input, action === 'export' ? ['jobId', 'directory'] : ['jobId']);
    const route = `${base}/jobs/${id(input.jobId)}`;
    if (action === 'job') return api(route);
    if (action === 'cancel') return api(`${route}/cancel`, {});
    return api(`${route}/copy`, { directory: text(input.directory, '导出目录') });
  }
  if (action === 'preview') {
    if (!['dewatermark', 'page-video'].includes(String(input.kind))) throw new Error('预览类型无效');
    keys(input, input.kind === 'dewatermark' ? ['kind', 'source', 'strength'] : ['kind', 'sources', 'templateKeys', 'direction', 'realismEnabled', 'realismStrength', 'musicMode', 'musicIds', 'musicVolume']);
    return api(`${base}/preview-jobs`, input);
  }
  if (['preview-status', 'preview-file', 'preview-release'].includes(action)) {
    keys(input, action === 'preview-file' ? ['previewId', 'variant'] : ['previewId']); const previewId = id(input.previewId);
    if (action === 'preview-status') return api(`${base}/preview-jobs/${previewId}`);
    if (action === 'preview-release') return api(`${base}/preview-jobs/${previewId}/cancel`, {});
    if (input.variant !== undefined && !['original', 'processed'].includes(String(input.variant))) throw new Error('预览版本无效');
    await api(`${base}/preview-jobs/${previewId}`);
    return api(`/api/rongjing/previews/${previewId}?${new URLSearchParams({ variant: String(input.variant ?? 'processed') })}`, undefined, 'GET', { media: true });
  }
  if (action === 'music-import') { keys(input, ['assetId']); return api(`${base}/music`, { assetId: text(input.assetId, '音频素材编号') }); }
  throw new Error('不支持此制作命令');
}
