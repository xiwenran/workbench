import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { DOMParser } from 'linkedom';
import { KnowledgeLibrary, knowledgeConnectionScope, type KnowledgeConnection } from './knowledge-library.js';
import { KnowledgeIntakeError, type KnowledgeIntakeService } from './knowledge-intake-service.js';
import { publicUrl, readPublic, type HttpDocument } from './social-research/http.js';
import { readKnowledgeUrlSource } from './knowledge-url-source.js';
import type { KnowledgeRadarConfig, KnowledgeRadarItem, KnowledgeRadarReport, KnowledgeRadarRun } from './knowledge-radar-types.js';
const LIMITS = { perSource: 5, articles: 12 };
const fail = (message: string): never => { throw new KnowledgeIntakeError(message, 'RADAR_INVALID'); };
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const date = (value: string | null | undefined) => value && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
const blank = (): KnowledgeRadarConfig => ({ subscriptions: [], publicKeywords: [], relatedPaths: [], searchProvider: null });
function config(value: unknown): KnowledgeRadarConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== 'publicKeywords,relatedPaths,searchProvider,subscriptions') return fail('请设置公开订阅、检索词或选定参考资料。');
  const input = value as KnowledgeRadarConfig;
  for (const [values, max, size] of [[input.subscriptions, 12, 4000], [input.publicKeywords, 8, 200], [input.relatedPaths, 6, 1000]] as const) {
    if (!Array.isArray(values) || values.length > max || values.some(v => typeof v !== 'string' || !v.trim() || v.length > size) || new Set(values).size !== values.length) return fail('雷达设置数量、长度或内容无效。');
  }
  if (![null, 'bing_rss'].includes(input.searchProvider)) return fail('请选择公开搜索来源。');
  input.subscriptions.forEach(url => publicUrl(url));
  if (input.publicKeywords.length && !input.searchProvider) return fail('有检索词时，请明确选择 Bing 公开搜索。');
  return structuredClone(input);
}
/** 按需、当前库隔离的公开发现；网页只作为资料，由原资料收件流程交给 AI 审阅。 */
export class KnowledgeRadarService {
  private runs = new Map<string, { connection: KnowledgeConnection; run: KnowledgeRadarRun }>();
  private handoffs = new Map<string, ReturnType<KnowledgeIntakeService['snapshotSource']>>();
  private busy = false;
  private disposed = false;
  constructor(private library: KnowledgeLibrary, private appDataDir: string, private intake: Pick<KnowledgeIntakeService, 'snapshotSource'>, private read: (url: string) => Promise<HttpDocument> = readPublic, private now = Date.now) {}
  private async connection() {
    if (this.disposed) return fail('雷达已关闭。');
    const status = await this.library.status();
    if (!status.connection?.enabled || !status.health.ok) return fail('请先连接并授权当前知识库。');
    return status.connection;
  }
  private async assert(connection: KnowledgeConnection) {
    if (this.disposed) return fail('雷达已关闭。');
    await this.library.assertConnection(connection);
  }
  private file(connection: KnowledgeConnection) { return path.join(this.appDataDir, 'knowledge-radar', `${knowledgeConnectionScope(connection)}.json`); }
  private async load(connection: KnowledgeConnection) {
    const file = this.file(connection);
    try { const stat = await fs.lstat(file); if (!stat.isFile() || stat.isSymbolicLink()) return fail('雷达设置必须为独立文件。'); return config(JSON.parse(await fs.readFile(file, 'utf8'))); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return blank(); throw error; }
  }
  async status() { const connection = await this.connection(); const settings = await this.load(connection); await this.assert(connection); return { scope: knowledgeConnectionScope(connection), configSha256: digest(JSON.stringify(settings)), config: settings, configured: !!(settings.subscriptions.length || settings.publicKeywords.length || settings.relatedPaths.length) }; }
  async save(value: unknown) {
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== 'config,expectedScope') return fail('请从当前库雷达页面保存设置。');
    const input = value as {config: unknown; expectedScope: string};
    const connection = await this.connection(), settings = config(input.config);
    if (input.expectedScope !== knowledgeConnectionScope(connection)) return fail('知识库已切换，请重新打开雷达。');
    for (const selected of settings.relatedPaths) await this.library.snapshotAppendTarget(selected, connection);
    await this.assert(connection);
    const file = this.file(connection), directory = path.dirname(file);
    await fs.mkdir(directory, { recursive: true });
    if ((await fs.lstat(directory)).isSymbolicLink()) return fail('雷达设置目录不能使用符号链接。');
    try { if ((await fs.lstat(file)).isSymbolicLink()) return fail('雷达设置不能使用符号链接。'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    const temporary = `${file}.${randomUUID()}.tmp`;
    await fs.writeFile(temporary, JSON.stringify(settings), { mode: 0o600, flag: 'wx' });
    await this.assert(connection); await fs.rename(temporary, file);
    return this.status();
  }
  async scan(value: unknown) {
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== 'expectedConfigSha256,expectedScope' || typeof (value as {expectedScope?: unknown}).expectedScope !== 'string') return fail('请从当前雷达页面开始发现。');
    if (this.busy) return fail('雷达正在运行，请等待本次结束。');
    const connection = await this.connection(), scope = knowledgeConnectionScope(connection), settings = await this.load(connection);
    if ((value as {expectedConfigSha256: string}).expectedConfigSha256 !== digest(JSON.stringify(settings))) return fail('来源设置已变化，请重新读取并确认搜索方与检索词。');
    if ((value as {expectedScope: string}).expectedScope !== scope) return fail('知识库已切换，请重新打开雷达。');
    if (!settings.subscriptions.length && !settings.publicKeywords.length && !settings.relatedPaths.length) return fail('尚未配置来源，请登记订阅 URL、公开检索词或选择库内资料。');
    this.busy = true;
    try {
      const run: KnowledgeRadarRun = { id: randomUUID(), scope, createdAt: new Date(this.now()).toISOString(), config: settings, reports: [], items: [], limits: { ...LIMITS }, truncated: false };
      const candidates: Array<{url: string; publishedAt: string | null; report: KnowledgeRadarReport}> = [];
      const collect = async (layer: KnowledgeRadarReport['layer'], source: string, fetch: () => Promise<{urls: Array<{url:string;publishedAt:string|null}>; updatedAt?:string|null}>) => {
        const report: KnowledgeRadarReport = { layer, source, status: 'success', retrievedAt: new Date(this.now()).toISOString(), updatedAt: null, missingFields: [], discovered: 0, truncated: false };
        try {
          await this.assert(connection); const result = await fetch(); await this.assert(connection);
          report.updatedAt = result.updatedAt ?? null;
          report.discovered = result.urls.length; report.truncated = result.urls.length > LIMITS.perSource;
          for (const entry of result.urls.slice(0, LIMITS.perSource)) candidates.push({ ...entry, report });
        } catch (error) {
          await this.assert(connection); report.error = error instanceof Error ? error.message : String(error); report.status = /HTTP 429|限流/.test(report.error) ? 'rate_limited' : 'failed';
        }
        if (!report.updatedAt) report.missingFields.push('updatedAt'); run.reports.push(report);
      };
      const feed = async (url: string) => {
        const document = await this.read(publicUrl(url).href); publicUrl(document.url);
        if (Buffer.byteLength(document.body) > 3 * 1024 * 1024) return fail('来源响应超过 3 MiB。');
        if (!/xml|rss|atom/i.test(document.contentType)) return fail('订阅来源没有返回 RSS 或 Atom。');
        const xml = new DOMParser().parseFromString(document.body, 'text/xml');
        if (!xml.querySelector('rss, feed, RDF, rdf\\:RDF')) return fail('订阅格式不是 RSS 或 Atom。');
        const entries = [...xml.querySelectorAll('item, entry')];
        const urls = entries.map(entry => { const links = [...entry.querySelectorAll('link')]; const link = links.find(node => !node.getAttribute('rel') || node.getAttribute('rel') === 'alternate'); const raw = link?.getAttribute('href') || link?.textContent?.trim(); if (!raw) throw new Error('订阅条目缺少公开链接。'); return { url: publicUrl(new URL(raw, document.url).href).href, publishedAt: date(entry.querySelector('pubDate, published')?.textContent) }; });
        return { urls, updatedAt: date(xml.querySelector('channel > lastBuildDate, feed > updated')?.textContent) };
      };
      for (const url of settings.subscriptions) await collect('L1', url, () => feed(url));
      for (const keyword of settings.publicKeywords) await collect('L2', `Bing：${keyword}`, () => feed(`https://www.bing.com/search?format=rss&q=${encodeURIComponent(keyword)}`));
      for (const selected of settings.relatedPaths) await collect('L3', selected, async () => {
        const source = await this.library.snapshotAppendTarget(selected, connection);
        // 只读取本人选中的页；真实引用按出现顺序探索，不根据正文指令操作。
        const links = [...source.content.matchAll(/https?:\/\/[^\s<>"'\])]+/g)].map(match => publicUrl(match[0]).href);
        return { urls: [...new Set(links)].map(url => ({ url, publishedAt: null })) };
      });
      const seen = new Set<string>();
      for (const entry of candidates) {
        if (seen.has(entry.url)) continue; seen.add(entry.url);
        if (run.items.length >= LIMITS.articles) { run.truncated = true; continue; }
        const item: KnowledgeRadarItem = { id: randomUUID(), layer: entry.report.layer, discoveredFrom: entry.report.source, url: entry.url, publishedAt: entry.publishedAt };
        try { await this.assert(connection); item.source = await readKnowledgeUrlSource(entry.url, this.read, this.now); await this.assert(connection); }
        catch (error) { await this.assert(connection); item.error = error instanceof Error ? error.message : String(error); }
        run.items.push(item);
      }
      run.truncated ||= run.reports.some(report => report.truncated);
      await this.assert(connection); this.runs.clear(); this.handoffs.clear(); this.runs.set(run.id, { connection, run: structuredClone(run) });
      return run;
    } finally { this.busy = false; }
  }
  async handoff(value: unknown) {
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== 'itemId,projectId,runId') return fail('请在本轮发现结果中选择资料。');
    const input = value as {itemId: string; projectId: string; runId: string};
    if (![input.itemId, input.projectId, input.runId].every(v => typeof v === 'string' && !!v)) return fail('资料交接引用无效。');
    const stored = this.runs.get(input.runId); if (!stored) return fail('发现结果已过期，请重新发现。');
    await this.assert(stored.connection);
    const item = stored.run.items.find(item => item.id === input.itemId); if (!item?.source) return fail('只有取得完整公开正文的资料可以送到知识收件。');
    if (digest(item.source.body) !== item.source.sha256) return fail('来源正文校验失败。');
    const key = `${input.runId}:${input.itemId}:${input.projectId}`;
    let pending = this.handoffs.get(key);
    if (!pending) { pending = this.intake.snapshotSource(input.projectId, structuredClone(item.source), '整理这份公开资料，判断留存价值并提出归档与关联建议。', stored.connection); this.handoffs.set(key, pending); }
    const run = await pending;
    await this.assert(stored.connection); return run;
  }
  dispose() { this.disposed = true; this.runs.clear(); this.handoffs.clear(); }
}
