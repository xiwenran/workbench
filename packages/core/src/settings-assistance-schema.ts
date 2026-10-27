import { createHash } from 'node:crypto';

export type AssistedSettingsTarget = 'rongjing' | 'zhifa';
type Shape = { [key: string]: Shape | 'string' | 'boolean' | 'days' | 'url' | 'provider' | 'periods' | 'music' };
const shapes: Record<AssistedSettingsTarget, Shape> = {
  rongjing: { ai: { baseUrl: 'url', model: 'string' }, cache: { autoCleanup: 'boolean', retentionDays: 'days' } },
  zhifa: { yixiaoer: { teamId: 'string', clientId: 'string' }, feishu: { appId: 'string', tableId: 'string', wikiUrl: 'url', tables: { xiaohongshu: { tableId: 'string' }, douyin: { tableId: 'string' } } }, schedule: { periods: 'periods' }, defaultMusic: 'music', aiWriting: { enabled: 'boolean', provider: 'provider', apiBaseUrl: 'url', model: 'string' } }
};
function fail(): never { throw new Error('辅助设置字段或取值无效'); }
export function assistanceObject(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || ![Object.prototype, null].includes(Object.getPrototypeOf(raw))) fail();
  return raw as Record<string, unknown>;
}
function field(type: Exclude<Shape[string], Shape>, value: unknown): unknown {
  if (type === 'boolean') { if (typeof value !== 'boolean') fail(); return value; }
  if (type === 'days') { if (!Number.isInteger(value) || Number(value) < 1 || Number(value) > 365) fail(); return value; }
  if (type === 'music') {
    if (value === null) return null;
    const input = assistanceObject(value);
    if (Object.keys(input).sort().join(',') !== 'id,text') fail();
    return { id: field('string', input.id), text: field('string', input.text) };
  }
  if (type === 'periods') {
    if (!Array.isArray(value) || value.length < 1 || value.length > 24) fail();
    return value.map(item => { const p = assistanceObject(item);
      if (Object.keys(p).sort().join(',') !== 'endTime,intervalMinutes,startTime' || typeof p.startTime !== 'string' || typeof p.endTime !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(p.startTime) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(p.endTime) || !Number.isInteger(p.intervalMinutes) || Number(p.intervalMinutes) < 1 || Number(p.intervalMinutes) > 1440) fail();
      return { startTime: p.startTime, endTime: p.endTime, intervalMinutes: p.intervalMinutes };
    });
  }
  if (typeof value !== 'string' || value.length > 2048 || /[\u0000-\u001f]|Bearer\s|sk-[A-Za-z0-9]{16}/i.test(value)) fail();
  if (type === 'provider' && !['openai', 'anthropic', 'gemini'].includes(value)) fail();
  if (type === 'url' && value) {
    let url: URL; try { url = new URL(value); } catch { return fail(); }
    // URLs are public configuration; query strings and fragments can carry credentials.
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) fail();
  } else if (type !== 'url' && (/^(?:[A-Za-z]:[\\/]|[~\\/])/.test(value) || value.includes('://'))) fail();
  return value;
}
function walk(shape: Shape, raw: unknown, project: boolean): Record<string, unknown> {
  const input = assistanceObject(raw), result: Record<string, unknown> = {};
  if (!project && (!Object.keys(input).length || Object.keys(input).some(key => !Object.hasOwn(shape, key)))) fail();
  for (const [key, rule] of Object.entries(shape)) if (Object.hasOwn(input, key)) result[key] = typeof rule === 'object' ? walk(rule, input[key], project) : field(rule, input[key]);
  return result;
}
function shape(kind: AssistedSettingsTarget) { if (!Object.hasOwn(shapes, kind)) fail(); return shapes[kind]; }
export function allowedSettingsView(kind: AssistedSettingsTarget, raw: unknown) { return walk(shape(kind), raw, true); }
export function normalizeAssistedSettingsPatch(kind: AssistedSettingsTarget, patch: unknown) { return walk(shape(kind), patch, false); }
function stable(value: unknown): unknown { return Array.isArray(value) ? value.map(stable) : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, stable(v)])) : value; }
export function settingsAssistanceHash(view: unknown) { return createHash('sha256').update(JSON.stringify(stable(view))).digest('hex'); }
