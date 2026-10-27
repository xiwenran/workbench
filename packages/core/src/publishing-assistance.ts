import { randomUUID } from 'node:crypto';
import { mkdir, realpath, lstat, open, rename, readFile, unlink, stat } from 'node:fs/promises';
import path from 'node:path';
import type { IntegrationSettings } from './integration-settings-types.js';
import type { PublishingWorkspaceService } from './publishing-workspace.js';
import type { LocalDraft } from './zhifa-preparation.js';
import { allowedSettingsView, assistanceObject, normalizeAssistedSettingsPatch, settingsAssistanceHash, type AssistedSettingsTarget } from './settings-assistance-schema.js';

export interface AssistanceProposal { id: string; kind: 'task' | 'account' | 'settings'; target?: AssistedSettingsTarget; value: Record<string, unknown>; digest: string; createdAt: string; applied?: boolean; dismissed?: boolean; baseHash?: string }
export interface PublishingAssistanceOptions {
  dataRoot: string; projectRoot(id: string): Promise<string>;
  publishing: Pick<PublishingWorkspaceService, 'view'>;
  readSettings(): Promise<IntegrationSettings>;
  applySettings(target: AssistedSettingsTarget, patch: unknown, expectedBaseHash: string): Promise<unknown>;
  drafts?(id: string): Promise<LocalDraft[]>;
}
interface State { version: 1; projectId: string; projectRoot: string; proposals: AssistanceProposal[] }
const idPattern = /^[A-Za-z0-9_-]{1,128}$/;
function fail(message = '填写建议字段或取值无效'): never { throw new Error(message); }
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
function text(value: unknown, max: number) { if (typeof value !== 'string' || value.length > max || /\u0000/.test(value)) fail(); return value; }
function proposalDigest(projectId: string, root: string, p: AssistanceProposal) { return settingsAssistanceHash({ projectId, root, id: p.id, kind: p.kind, target: p.target ?? null, value: p.value, baseHash: p.baseHash ?? null, createdAt: p.createdAt }); }

/** AI can only inspect context and persist proposals. Applying settings is a separate user-confirmation boundary. */
export class PublishingAssistanceService {
  constructor(private options: PublishingAssistanceOptions) {}
  private async project(projectId: string) {
    if (!idPattern.test(projectId)) fail('项目编号无效');
    const root = await realpath(await this.options.projectRoot(projectId));
    if (!(await stat(root)).isDirectory()) fail('项目目录无效');
    return root;
  }
  private async location(projectId: string) {
    const root = await this.project(projectId);
    await mkdir(this.options.dataRoot, { recursive: true, mode: 0o700 });
    const data = await realpath(this.options.dataRoot);
    const dir = path.join(data, 'publishing-assistance');
    try { await mkdir(dir, { mode: 0o700 }); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
    if ((await lstat(dir)).isSymbolicLink() || await realpath(dir) !== dir) fail('建议目录包含异常链接');
    const file = path.join(dir, settingsAssistanceHash(projectId) + '.json');
    return { root, dir, file };
  }
  private async load(projectId: string, root: string, file: string): Promise<State> {
    try {
      const info = await lstat(file); if (!info.isFile() || info.isSymbolicLink() || info.size > 110_000_000) fail('建议记录无效');
      const s = JSON.parse(await readFile(file, 'utf8')) as State;
      if (s.version !== 1 || s.projectId !== projectId || s.projectRoot !== root || !Array.isArray(s.proposals) || s.proposals.length > 1000 || s.proposals.filter(p => !p.applied && !p.dismissed).length > 20) fail('建议记录归属不符或已损坏');
      for (const p of s.proposals) {
        if (!p || Object.keys(p).some(k => !['id', 'kind', 'target', 'value', 'digest', 'createdAt', 'applied', 'dismissed', 'baseHash'].includes(k)) || typeof p.id !== 'string' || !idPattern.test(p.id) || !['task', 'account', 'settings'].includes(p.kind) || typeof p.createdAt !== 'string' || p.applied !== undefined && typeof p.applied !== 'boolean' || p.dismissed !== undefined && typeof p.dismissed !== 'boolean' || p.digest !== proposalDigest(projectId, root, p)) fail('建议记录已变化或损坏');
        if (p.kind === 'settings') { if (!p.target || !p.baseHash || !/^[a-f0-9]{64}$/.test(p.baseHash)) fail('设置建议已损坏'); normalizeAssistedSettingsPatch(p.target, p.value); }
        else if (p.target !== undefined || p.baseHash !== undefined || p.applied !== undefined) fail('建议类型字段不符');
      }
      return s;
    } catch (e) { if (missing(e)) return { version: 1, projectId, projectRoot: root, proposals: [] }; if (e instanceof SyntaxError) fail('建议记录 JSON 损坏，已停止操作'); throw e; }
  }
  private async save(file: string, s: State) {
    const temp = `${file}.${randomUUID()}.tmp`, handle = await open(temp, 'wx', 0o600);
    try { await handle.writeFile(JSON.stringify(s)); await handle.sync(); } finally { await handle.close(); }
    await rename(temp, file);
  }
  private async locked<T>(projectId: string, action: (state: State, file: string) => Promise<T>) {
    const { root, file } = await this.location(projectId);
    let lock;
    try { lock = await open(file + '.lock', 'wx', 0o600); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'EEXIST') fail('填写建议正被占用，请稍后重试；异常退出后需人工检查占用'); throw e; }
    try { return await action(await this.load(projectId, root, file), file); } finally { await lock.close(); await unlink(file + '.lock'); }
  }
  private async normalized(root: string, kind: AssistanceProposal['kind'], value: unknown, target?: AssistedSettingsTarget) {
    const input = assistanceObject(value);
    if (JSON.stringify(input).length > 100_000) fail('填写建议内容过大');
    if (kind === 'settings') { if (!target) fail('请选择设置类别'); return normalizeAssistedSettingsPatch(target, input); }
    if (target || !['task', 'account'].includes(kind)) fail();
    const keys = kind === 'task' ? ['bindingId', 'title', 'content', 'images', 'scheduledAt'] : ['name', 'channel', 'accountId', 'connectionId'];
    if (!Object.keys(input).length || Object.keys(input).some(k => !keys.includes(k))) fail();
    const output: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(input)) {
      if (key === 'images') {
        if (!Array.isArray(value) || value.length > 18) fail();
        output.images = await Promise.all(value.map(async image => {
          if (typeof image !== 'string' || !path.isAbsolute(image) || !/\.(png|jpe?g|webp)$/i.test(image)) fail('图片须为当前项目内的 PNG、JPEG 或 WebP 文件');
          const actual = await realpath(image), relative = path.relative(root, actual);
          if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative) || !/\.(png|jpe?g|webp)$/i.test(actual) || !(await stat(actual)).isFile()) fail('图片不属于当前项目');
          return actual;
        }));
      } else if (key === 'scheduledAt') {
        const v = text(value, 64); if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(v) || !Number.isFinite(Date.parse(v))) fail('排期须为带明确时区的 ISO 时间'); output[key] = v;
      } else if (key === 'channel') { if (value !== 'bitbrowser' && value !== 'yixiaoer') fail(); output[key] = value; }
      else if (['bindingId', 'accountId', 'connectionId'].includes(key)) { if (typeof value !== 'string' || !idPattern.test(value)) fail(); output[key] = value; }
      else output[key] = text(value, key === 'content' ? 20_000 : 200);
    }
    return output;
  }
  async context(projectId: string) {
    const root = await this.project(projectId), state = await this.options.publishing.view(projectId);
    if (state.projectId !== projectId || state.projectRoot !== root) fail('发布记录不属于当前项目');
    const settings = await this.options.readSettings();
    const drafts = await this.options.drafts?.(projectId) ?? [];
    return { projectId, settings: { rongjing: allowedSettingsView('rongjing', settings.rongjing), zhifa: allowedSettingsView('zhifa', settings.zhifa) }, bindings: state.bindings.map(b => ({ id: b.id, name: b.name, channel: b.channel, accountId: b.accountId, connectionId: b.connectionId, enabled: b.enabled })), tasks: state.tasks.slice(-50).map(t => ({ id: t.id, bindingId: t.bindingId, title: t.task.title, scheduledAt: t.scheduledAt, status: t.status })), drafts: await Promise.all(drafts.slice(-20).map(async d => { if (d.projectId !== projectId) fail('本地草稿不属于当前项目'); return { id: d.id, ...await this.normalized(root, 'task', { title: d.title, content: d.body, images: d.images.map(i => i.path) }) }; })) };
  }
  async suggest(projectId: string, kind: AssistanceProposal['kind'], value: unknown, target?: AssistedSettingsTarget): Promise<AssistanceProposal> {
    return this.locked(projectId, async (state, file) => {
      const normalized = await this.normalized(state.projectRoot, kind, value, target);
      if (state.proposals.length >= 1000) fail('当前项目已达到 1000 条建议历史上限，请先由用户归档历史记录');
      if (state.proposals.filter(p => !p.applied && !p.dismissed).length >= 20) fail('当前项目已达到 20 条待处理建议上限，请先应用或忽略已有建议');
      const p: AssistanceProposal = { id: randomUUID(), kind, value: normalized, digest: '', createdAt: new Date().toISOString() };
      if (kind === 'settings') { p.target = target!; p.baseHash = settingsAssistanceHash(allowedSettingsView(target!, (await this.options.readSettings())[target!])); }
      p.digest = proposalDigest(projectId, state.projectRoot, p); state.proposals.push(p); await this.save(file, state); return p;
    });
  }
  async list(projectId: string) { const { root, file } = await this.location(projectId); return { proposals: (await this.load(projectId, root, file)).proposals }; }
  async dismiss(projectId: string, id: string, digest: string) {
    return this.locked(projectId, async (state, file) => {
      const p = state.proposals.find(item => item.id === id);
      if (!p || p.applied || p.dismissed || p.digest !== digest) fail('建议已失效，请重新核对');
      p.dismissed = true; await this.save(file, state); return { proposals: state.proposals };
    });
  }
  async applySettingsSuggestion(projectId: string, id: string, digest: string) {
    return this.locked(projectId, async (state, file) => {
      const p = state.proposals.find(item => item.id === id);
      if (!p || p.kind !== 'settings' || !p.target || !p.baseHash || p.applied || p.dismissed || p.digest !== digest) fail('设置建议已失效，请重新核对');
      const patch = await this.normalized(state.projectRoot, p.kind, p.value, p.target);
      await this.options.applySettings(p.target, patch, p.baseHash);
      p.applied = true; await this.save(file, state); return { proposals: state.proposals };
    });
  }
}
