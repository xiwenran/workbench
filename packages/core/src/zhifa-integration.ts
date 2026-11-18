/// <reference path="./zhifa-integration-runtime.d.ts" />
import fs from "node:fs/promises";
import { constants, createReadStream } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { ZhifaBackupService, type ZhifaBackupSettings } from "./zhifa-backup.js";
import type { ZhifaScheduleValidation, ZhifaUploadSession, ZhifaMusicLibrary, ZhifaMusicValidation, ZhifaMusicItem, ZhifaRecoveryConfirmation } from "./zhifa-integration-types.js";
import type { ZhifaUploadCopyCleanup } from "./zhifa-integration-types.js";
import { XHS_PRODUCT_CARD_FIELD, type ZhifaProductCard } from "./zhifa-integration-types.js";
import type { ZhifaRuntimeConfig, ZhifaPlatform, ZhifaSource, ZhifaScanNote, ZhifaScanResult, ZhifaImportInput, ZhifaImportPreview, ZhifaImportResult, ZhifaImportJob, ZhifaAccounts, ZhifaAccount, ZhifaRecord, ZhifaRecordPage, ZhifaSchedulerStatus, ZhifaIntegrationStatus, ZhifaWorkspaceState, ZhifaWorkspaceSnapshot } from "./zhifa-integration-types.js";
export * from "./zhifa-integration-types.js";

import type { FeishuPublishingImportHandler } from "./feishu-publishing-bridge.js";
import type { PublishingAccountCadence } from "./publishing-account-cadence.js";
import { YixiaoerProductError, type YixiaoerPublishingAdapter } from "./publishing-yixiaoer.js";
import { ensurePublishAccountAuthorized } from "./publishing-authorization.js";

type JsonObject = Record<string, unknown>;
interface RawImage { path: string; name: string; size: number }
interface RawNote { noteKey: string; folderName: string; images: RawImage[]; videos?: RawImage[]; warnings?: string[] }
interface RawTopic { topic: string; notes: RawNote[] }
type ScheduledZhifaRecord = Pick<ZhifaRecord, "recordId" | "title" | "xiaohongshuAccount">;
type ZhifaProcessOptions = { recoverBeforePublish?: boolean };
type ZhifaProcessResult = { published: number; failed: number; submitted?: number; deferred?: number };
interface ZhifaScheduler {
  start(options: { platforms: string[] }): void;
  stop(): void;
  manualPublishNow(options?: { recovery?: ZhifaRecoveryConfirmation }): Promise<unknown>;
  publishSpecificRecord(id: string, options?: { recovery?: ZhifaRecoveryConfirmation }): Promise<unknown>;
  processSingleRecord?(record: ScheduledZhifaRecord, options?: ZhifaProcessOptions): Promise<ZhifaProcessResult>;
  refreshRecordForPublish?(record: ScheduledZhifaRecord, options: ZhifaProcessOptions): Promise<ScheduledZhifaRecord | null>;
  getPublishScope?(record: ScheduledZhifaRecord, platform: "xiaohongshu"): unknown;
  publishAttempts?: { read(scope: unknown): { attempts: Record<string, { state: string; taskId?: string | null; events: { state: string }[] }> } };
  log?(level: "warn", text: string): void;
}
export interface ZhifaRuntime {
  feishu: { updateRecord(recordId: string, fields: JsonObject, platform: ZhifaPlatform): Promise<unknown>; getAccessToken(): Promise<string>; getTableFields(platform: ZhifaPlatform): Promise<string[]>; getRecords(filter?: unknown, platform?: ZhifaPlatform): Promise<JsonObject[]>; parseRecord(record: unknown): ZhifaRecord; findRecordByFingerprint(fingerprint: string, platform: ZhifaPlatform): Promise<string | null>; uploadLocalImagesToFeishu(files: string[], options: { platform: ZhifaPlatform; useRecovery: boolean; onProgress: (done: number, total: number) => void }): Promise<{ fileToken: string }[]>; };
  publisher: { ensureLogin(config: unknown): Promise<void>; getAccountList(): Promise<JsonObject[]>; collectAccountAliases(account: JsonObject): string[]; getMusicCategories(accountId: string): Promise<unknown>; browseMusicByAccount(accountId: string, options: unknown): Promise<unknown>; validateMusicSelection(accountId: string, music: unknown): Promise<unknown> };
  scanImportFolder(root: string): RawTopic[];
  validateImportSchedule(input: unknown): ZhifaScheduleValidation;
  collectReservations(records: ZhifaRecord[]): JsonObject[];
  createRecordOnce(fields: JsonObject, platform: ZhifaPlatform): Promise<{ recordId: string }>;
  getScheduler(): ZhifaScheduler;
  status(): ZhifaSchedulerStatus;
  activity(): { running: boolean; publishing: boolean; scanning: boolean; queued: number };
  authorization(): Partial<Record<ZhifaPlatform, string[]>>;
  authorize(platform: ZhifaPlatform, names: string[], mappings: Record<string, string>): void;
  dispose(): void;
}
export interface ZhifaIntegrationOptions {
  bitbrowser?: FeishuPublishingImportHandler;
  yixiaoerProducts?: Pick<YixiaoerPublishingAdapter, 'productOptions' | 'resolveProductCard'>;
  accountCadence?: PublishingAccountCadence;
  publishingWorkspaceManaged?: boolean;
  /** 建档全部成功后自动删除上传会话复制进项目的笔记副本，默认开启；传 false 保留副本。 */
  releaseUploadCopies?: boolean;
  releaseProduction?(jobIds: string[], uploaded: string[], inUse: string[]): Promise<ZhifaUploadCopyCleanup>;
  backupSettings?: ZhifaBackupSettings;
  dataRoot: string;
  getProjectRoot(projectId: string): Promise<string>;
  getRuntimeConfig(): Promise<ZhifaRuntimeConfig>;
  runtimeModulePath?: string;
  runtimeFactory?: (options: { root: string; publishFactsRoot: string; config: JsonObject; resolveProductCard?: (value: { recordId: string; accountName: string; accountId: string; skuId: string }) => Promise<unknown> }) => ZhifaRuntime;
}
interface Context { root: string; dir: string; signature: string; config: ZhifaRuntimeConfig; runtime: ZhifaRuntime; notes: Map<string, ScannedNote>; sources: ZhifaSource[] }
type ScannedNote = RawNote & { sourceId: string; topic: string; sourceRoot: string };
interface FrozenEntry { recoverRecordId?: string; referenceSourceId?: string; input: ZhifaImportInput & { topic: string }; images: (RawImage & { hash: string })[]; videos: (RawImage & { hash: string })[]; fingerprint: string; fields: JsonObject; productCard?: ZhifaProductCard }
interface ImportJournal { state: "creating" | "created" | "unknown"; recordId?: string; noteKey?: string; platform?: ZhifaPlatform; topic?: string }
type ProductionImport = ZhifaImportInput & { productionJobIds?: string[] };
interface Preview { projectId: string; signature: string; workspaceRevision: number; entries: FrozenEntry[]; view: ZhifaImportPreview; createdAt: number; jobId?: string; productionJobIds?: string[] }
interface Upload { projectId: string; uploadId: string; sourceId: string; label: string; relativePath: string; files: string[]; bytes: number; complete: boolean; failed?: boolean }
interface PublishLease { token: string; projectId: string; context: Context | null; runtime: ZhifaRuntime | null; preparing: boolean; manualInFlight: boolean; schedulerOwned: boolean; stopRequested: boolean }
export class ZhifaIntegrationError extends Error { constructor(message: string, public status: 400 | 409 | 404 | 503 = 400) { super(message); } }
function fail(message: string, status: 400 | 409 | 404 | 503 = 400): never { throw new ZhifaIntegrationError(message, status); }
const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
async function fileHash(file: string) { const hash = createHash("sha256"); for await (const chunk of createReadStream(file)) hash.update(chunk); return hash.digest("hex"); }
const platforms: ZhifaPlatform[] = ["xiaohongshu", "douyin"];
function useAccountCadence(scheduler: ZhifaScheduler, cadence: PublishingAccountCadence) {
  const process = scheduler.processSingleRecord?.bind(scheduler);
  const refresh = scheduler.refreshRecordForPublish?.bind(scheduler);
  const scopeFor = scheduler.getPublishScope?.bind(scheduler);
  const attempts = scheduler.publishAttempts;
  if (!process || !refresh || !scopeFor || !attempts) throw new Error("蚁小二自动发布入口缺少共享限频所需的提交记录");
  scheduler.processSingleRecord = async (record, options) => {
    if (options?.recoverBeforePublish || !record.xiaohongshuAccount) return process(record, options);
    const deferred = { published: 0, failed: 0, deferred: 1 };
    const latest = await refresh(record, options ?? {}).catch(() => undefined);
    if (!latest || latest.xiaohongshuAccount !== record.xiaohongshuAccount) return deferred;
    const scope = scopeFor(record, "xiaohongshu");
    const previous = new Set(Object.keys(attempts.read(scope).attempts));
    const reservation = await cadence.acquire(record.xiaohongshuAccount).catch(() => undefined);
    if (!reservation) {
      scheduler.log?.("warn", "账号发布间隔记录暂不可用，本条留待下一轮扫描");
      return deferred;
    }
    if (!reservation.allowed) {
      if (reservation.retryAt) {
        const time = new Date(reservation.retryAt).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" });
        scheduler.log?.("warn", `《${record.title}》达到同账号发布间隔，${time} 后继续`);
      }
      return deferred;
    }
    let mayHaveSubmitted = true;
    try {
      const result = await process(record, options);
      mayHaveSubmitted = result.published > 0 || (result.submitted ?? 0) > 0
        || Object.entries(attempts.read(scope).attempts).some(([id, attempt]) => !previous.has(id) &&
          (Boolean(attempt.taskId) || (["submitting", "unknown"].includes(attempt.state) && attempt.events.some(event => event.state === "submitting"))));
      return result;
    } finally {
      try { await reservation.finish(mayHaveSubmitted); }
      catch { scheduler.log?.("warn", "账号发布间隔暂未保存，保留原提交事实并等待下轮"); }
    }
  };
}
function platform(value: unknown): ZhifaPlatform { if (!platforms.includes(value as ZhifaPlatform)) fail("请选择小红书或抖音"); return value as ZhifaPlatform; }
function text(value: unknown, label: string, max = 500, empty = false): string { if (typeof value !== "string" || value.length > max || (!empty && !value.trim()) || /[\x00]/.test(value)) fail(`${label}不正确`); return value; }
function readImportFingerprint(fields: JsonObject) {
  const field = fields["导入指纹"];
  const value = field && typeof field === "object" && "value" in field ? field.value : field;
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(part => typeof part === "string" ? part : part?.text || "").join("");
  if (value && typeof value === "object" && "text" in value && typeof value.text === "string") return value.text;
  return "";
}
function inside(root: string, file: string) { const rel = path.relative(root, file); if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) fail("素材超出当前项目目录"); return file; }
async function json<T>(file: string, fallback: T): Promise<T> { try { if (!(await fs.lstat(file)).isFile()) fail("知发记录含异常链接"); return JSON.parse(await fs.readFile(file, "utf8")) as T; } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return fallback; throw new ZhifaIntegrationError("知发记录无法读取，请检查文件后重试"); } }
async function atomic(file: string, value: unknown) { const tmp = `${file}.${randomUUID()}.tmp`; await fs.writeFile(tmp, JSON.stringify(value), { mode: 0o600, flag: "wx" }); await fs.rename(tmp, file); }
function configured(config: ZhifaRuntimeConfig, key: "feishu" | "yixiaoer", selected?: ZhifaPlatform): boolean {
  if (key === "yixiaoer") return Boolean(config.yixiaoer.apiKey && config.yixiaoer.teamId);
  const f = config.feishu;
  const table = selected && f.tables?.[selected];
  return Boolean(f.appId && f.appSecret && ((table?.appToken && table.tableId) || (f.appToken && f.tableId)));
}
export class ZhifaIntegrationService {
  #contexts = new Map<string, Context>();
  #previews = new Map<string, Preview>();
  #jobs = new Map<string, ZhifaImportJob & { projectId: string }>();
  // 「平台:指纹」在查重到建单结束前独占，防止不同预览含相同内容时并发重复建单。
  #claimedFingerprints = new Set<string>();
  #loading = new Map<string, Promise<Context>>();
  #locks = new Map<string, Promise<unknown>>();
  #publishLease: PublishLease | null = null;
  #disposed = false;
  #backupBusy = false;
  readonly backup?: ZhifaBackupService;
  constructor(private options: ZhifaIntegrationOptions) {
    if (options.backupSettings) this.backup = new ZhifaBackupService({
      settings: options.backupSettings,
      project: async id => { const context = await this.#context(id); return { root: context.root, factsRoot: await this.#factsRoot(), sources: context.sources.filter(source => !source.absolutePath), validate: (state, sources) => this.#validateWorkspace({ ...context, sources }, state) }; },
      idle: () => { if (this.#disposed || this.#locks.size || this.#loading.size || this.#publishLease || [...this.#jobs.values()].some(job => job.state === "running") || [...this.#contexts.values()].some(context => { const activity = context.runtime.activity(); return activity.running || activity.publishing || activity.scanning || activity.queued; })) fail("请先停止知发任务并等待收尾，再备份或恢复", 409); },
      busy: value => { this.#backupBusy = value; },
      invalidate: () => { for (const context of this.#contexts.values()) context.runtime.dispose(); this.#contexts.clear(); this.#previews.clear(); this.#jobs.clear(); }
    });
  }
  async #locked<T>(id: string, work: () => Promise<T>): Promise<T> {
    const previous = this.#locks.get(id) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(work);
    this.#locks.set(id, next);
    try { return await next; } finally { if (this.#locks.get(id) === next) this.#locks.delete(id); }
  }
  async #context(projectId: string): Promise<Context> {
    if (this.#backupBusy) fail("正在备份或恢复，请稍后重试", 409);
    text(projectId, "项目编号", 200);
    if (this.#loading.has(projectId)) return this.#loading.get(projectId)!;
    const loading = this.#loadContext(projectId);
    this.#loading.set(projectId, loading);
    try { return await loading; } finally { this.#loading.delete(projectId); }
  }
  async #loadContext(projectId: string): Promise<Context> {
    this.#releaseIdleLease();
    const root = await fs.realpath(await this.options.getProjectRoot(projectId));
    const config = await this.options.getRuntimeConfig();
    const signature = sha(JSON.stringify(config));
    const current = this.#contexts.get(projectId);
    if (current && current.root === root && current.signature === signature) return current;
    if (current && (this.#publishLease?.context === current || current.runtime.status().running) || [...this.#jobs.values()].some(job => job.projectId === projectId && job.state === "running")) fail("请先停止知发任务并等待收尾，再应用连接设置", 409);
    current?.runtime.dispose();
    const dir = path.join(root, ".zhifa", "runtime");
    for (const target of [path.dirname(dir), dir]) { await fs.mkdir(target, { recursive: true, mode: 0o700 }); if (await fs.realpath(target) !== target) fail("知发目录包含越界链接"); }
    const context: Context = { root, dir, signature, config, runtime: await this.#createRuntime(dir, config), sources: await json(path.join(dir, "sources.json"), []), notes: new Map() };
    this.#contexts.set(projectId, context);
    return context;
  }
  async #factsRoot() {
    const base = this.options.dataRoot;
    if (!path.isAbsolute(base) || path.resolve(base) !== base || base === path.parse(base).root) fail("共享发布数据根须为规范的绝对目录", 409);
    const directory = async (target: string) => {
      let current = path.parse(target).root;
      for (const segment of path.relative(current, target).split(path.sep)) {
        current = path.join(current, segment);
        let info;
        try { info = await fs.lstat(current); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          try { await fs.mkdir(current, { mode: 0o700 }); } catch (cause) { if ((cause as NodeJS.ErrnoException).code !== "EEXIST") throw cause; }
          info = await fs.lstat(current);
        }
        if (!info.isDirectory() || info.isSymbolicLink()) fail("共享发布数据根或祖先目录包含异常链接", 409);
      }
      if (await fs.realpath(target) !== target) fail("共享发布数据根或祖先目录包含异常链接", 409);
    };
    // 逐层核对已有父目录，数据根自身是链接时不进入其目标创建任何内容。
    await directory(base);
    const facts = path.join(base, "publish-facts");
    await directory(facts);
    return facts;
  }
  #productBindingPath(root: string, config: ZhifaRuntimeConfig, recordId: string) {
    const { appToken, tableId } = config.feishu;
    const scoped = config.feishu.tables.xiaohongshu;
    const table = scoped.appToken && scoped.tableId ? scoped : { appToken, tableId };
    return path.join(root, `approved-card-${sha(JSON.stringify([table.appToken, table.tableId, recordId]))}.json`);
  }
  async #approvedProductCard(root: string, config: ZhifaRuntimeConfig, recordId: string): Promise<ZhifaProductCard | null> {
    const file = this.#productBindingPath(root, config, recordId);
    let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
    try {
      handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > 4096) fail('商品卡确认记录格式无效', 409);
      const value = JSON.parse(await handle.readFile('utf8'));
      if (!value || !/^[A-Za-z0-9_-]{1,128}$/.test(value.skuId) || !/^[A-Za-z0-9_-]{1,128}$/.test(value.accountId) || typeof value.name !== 'string') fail('商品卡确认记录格式无效', 409);
      return value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      return fail('商品卡确认记录无法读取，已停止提交', 409);
    } finally { await handle?.close(); }
  }
  async #createRuntime(dir: string, config: ZhifaRuntimeConfig) {
    const saved = await json<JsonObject>(path.join(dir, "account-mappings.json"), {});
    const cache = saved.yixiaoerAccountCache ?? {};
    if (typeof cache !== "object" || Array.isArray(cache)) fail("知发账号缓存格式无效，请检查迁入数据");
    const accountCache = { ...cache } as JsonObject;
    for (const selected of platforms) {
      const entries = accountCache[selected];
      if (entries !== undefined && (!entries || typeof entries !== "object" || Array.isArray(entries))) fail("知发账号缓存平台分组无效，请检查迁入数据");
      accountCache[selected] = entries ?? {};
    }
    saved.yixiaoerAccountCache = accountCache;
    const publishFactsRoot = await this.#factsRoot();
    const runtimeOptions: Parameters<NonNullable<ZhifaIntegrationOptions["runtimeFactory"]>>[0] = {
      root: dir, publishFactsRoot,
      config: { ...saved, feishu: config.feishu, yixiaoer: config.yixiaoer, schedule: { periods: config.schedule.periods }, isMasterPublisher: config.schedule.isMasterPublisher, defaultMusic: config.defaultMusic },
      resolveProductCard: async ({ recordId, accountName, accountId, skuId }) => {
        const approved = await this.#approvedProductCard(publishFactsRoot, config, recordId);
        if (!approved && !skuId) return null;
        if (!approved || approved.skuId !== skuId || approved.accountId !== accountId) fail('商品卡与已确认的账号或规格不一致，请核对原预览', 409);
        const adapter = this.options.yixiaoerProducts;
        if (!adapter) fail('工作台缺少蚁小二商品卡连接', 409);
        try {
          const current = await adapter.resolveProductCard({ accountName, skuId, expectedAccountId: accountId });
          if (current.card.name !== approved.name) fail('商品卡名称已变化，请重新核对商品', 409);
          return current.item;
        }
        catch (error) { fail(error instanceof YixiaoerProductError || error instanceof ZhifaIntegrationError ? error.message : '无法重新核实当前可挂商品', 409); }
      },
    };
    let factory = this.options.runtimeFactory;
    if (!factory) {
      const module = this.options.runtimeModulePath ? await import(pathToFileURL(this.options.runtimeModulePath).href) : await import("tuyan:zhifa-integration");
      factory = module.createZhifaRuntime as NonNullable<ZhifaIntegrationOptions["runtimeFactory"]>;
    }
    const inherited = await json<Partial<Record<ZhifaPlatform, { default: string[] }>> | undefined>(path.join(this.options.dataRoot, "accounts.json"), undefined);
    if (inherited !== undefined) {
      if (!inherited || typeof inherited !== "object" || Array.isArray(inherited)) fail("知发账号配置无效，请检查迁入的原账号清单");
      for (const selected of platforms) {
        const names = inherited[selected]?.default;
        if (!Array.isArray(names) || names.length > 200 || names.some(name => typeof name !== "string" || !name.trim())) {
          fail("知发账号配置无效，请检查迁入的原账号清单");
        }
      }
    }
    const runtime = factory(runtimeOptions);
    // 全部读取与校验在创建前结束；accounts.json 只做加法并入白名单，绝不整表覆盖已有 authorization.json。
    try {
      if (inherited !== undefined) {
        const projectRoot = path.dirname(path.dirname(dir));
        for (const selected of platforms) {
          for (const name of inherited[selected]!.default) {
            await ensurePublishAccountAuthorized(projectRoot, selected, name);
          }
        }
      }
      return runtime;
    } catch (error) {
      runtime.dispose(); throw error;
    }
  }
  #releaseIdleLease() {
    const lease = this.#publishLease;
    if (!lease || lease.preparing || lease.manualInFlight) return;
    const activity = lease.runtime?.activity();
    if (!activity || !activity.running && !activity.publishing && !activity.scanning && activity.queued === 0) this.#publishLease = null;
  }
  async #rejectLegacyFacts(c: Context) {
    for (const name of ["ledger.json", "history.json", "publish-ledger.json", "publish-history.json"]) {
      const value = await json<unknown>(path.join(c.dir, name), {});
      if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length) fail("当前项目存在旧发布事实，须先人工核对；已阻止发布且未迁移或覆盖", 409);
    }
    const dir = path.join(c.dir, "publish-attempts");
    try { if (!(await fs.lstat(dir)).isDirectory() || (await fs.readdir(dir)).length) fail("当前项目存在旧发布尝试，须先人工核对；已阻止发布且未迁移或覆盖", 409); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  #require(context: Context, target: "feishu" | "yixiaoer", selected?: ZhifaPlatform) { if (!configured(context.config, target, selected)) fail(`请先在工作台设置中连接${target === "feishu" ? "飞书" : "蚁小二"}`, 503); }
  async status(projectId: string): Promise<ZhifaIntegrationStatus> {
    const c = await this.#context(projectId);
    const status = c.runtime.status();
    const bitbrowser = await this.options.bitbrowser?.status?.(projectId);
    let scheduler = status;
    if (bitbrowser) {
      const scheduled = new Map((status.scheduledTasks || []).map(task => [task.recordId, task]));
      let scheduledCount = status.scheduledCount - ((status.scheduledTasks?.length || 0) - scheduled.size);
      const yixiaoerCount = scheduledCount;
      for (const task of bitbrowser.scheduledTasks || []) {
        if (!scheduled.has(task.recordId)) scheduledCount++;
        scheduled.set(task.recordId, task);
      }
      scheduler = { ...status, running: status.running || bitbrowser.running,
        channels: {
          yixiaoer: { running: status.running, scheduledCount: yixiaoerCount },
          bitbrowser: { running: bitbrowser.running, scheduledCount: new Set((bitbrowser.scheduledTasks || []).map(task => task.recordId)).size }
        },
        activePlatforms: [...new Set([...status.activePlatforms, ...(bitbrowser.running ? ['xiaohongshu'] : [])])],
        scheduledCount,
        scheduledTasks: [...scheduled.values()].sort((a,b) => a.publishTime - b.publishTime) };
    }
    // 上游错误日志可能带HTTP配置；向浏览器只提供已去掉秘密值的消息。
    const secrets = [c.config.feishu.appSecret, c.config.feishu.appToken, c.config.yixiaoer.apiKey, ...Object.values(c.config.feishu.tables || {}).map(t => t.appToken)].filter((s): s is string => Boolean(s));
    const clean = (value: string) => secrets.reduce((s, key) => s.split(key).join("[已隐藏]"), value);
    return { capabilities: { sourceScan: true, remoteAccounts: true, remoteRecords: true, import: true, publisherControl: !this.options.publishingWorkspaceManaged, musicValidation: true, schedulerPlatforms: ["xiaohongshu"] }, configured: { feishu: configured(c.config, "feishu"), yixiaoer: configured(c.config, "yixiaoer") }, scheduler: { ...scheduler, recentLogs: scheduler.recentLogs.map(log => ({ ...log, message: clean(log.message) })) }, imports: [...this.#jobs.values()].filter(job => job.projectId === projectId).map(({ projectId: _, ...job }) => structuredClone(job)) };
  }
  async registerSource(projectId: string, relativePath: string): Promise<ZhifaSource> {
    return this.#locked(projectId, async () => {
      const c = await this.#context(projectId);
      text(relativePath, "素材目录", 1000);
      if (path.isAbsolute(relativePath)) return this.#registerReference(c, relativePath);
      if (path.isAbsolute(relativePath) || relativePath.split(/[\\/]/).some(p => p === ".." || p.startsWith("."))) fail("请选择项目内的素材目录");
      const target = inside(c.root, await fs.realpath(path.join(c.root, relativePath)));
      if (!(await fs.stat(target)).isDirectory()) fail("请选择素材目录");
      const normalized = path.relative(c.root, target);
      const existing = c.sources.find(source => !source.absolutePath && source.relativePath === normalized);
      if (existing) return existing;
      const source = { sourceId: randomUUID(), label: path.basename(target), relativePath: normalized };
      c.sources.push(source);
      await atomic(path.join(c.dir, "sources.json"), c.sources);
      return source;
    });
  }
  // 引用模式：按原路径登记外部笔记目录，扫描、预览与建档直接读取原文件，不复制进「发布管理」。
  async #registerReference(c: Context, absolute: string): Promise<ZhifaSource> {
    if (absolute.split(/[\\/]/).some(p => p === "..")) fail("引用目录不能包含上级跳转");
    let target: string;
    try { target = await fs.realpath(absolute); } catch { fail("引用的素材目录不存在"); }
    if (!(await fs.stat(target)).isDirectory()) fail("请选择素材目录");
    const home = process.env.HOME ? path.resolve(process.env.HOME) : "";
    if (target === path.parse(target).root || target === home || target.split(path.sep).filter(Boolean).length < 2) fail("引用目录范围过大，请选择具体的笔记目录");
    const existing = c.sources.find(source => source.absolutePath === target);
    if (existing) return existing;
    const source: ZhifaSource = { sourceId: randomUUID(), label: path.basename(target), relativePath: "", absolutePath: target };
    c.sources.push(source);
    await atomic(path.join(c.dir, "sources.json"), c.sources);
    return source;
  }
  async #sourceRoot(c: Context, source: ZhifaSource) {
    if (source.absolutePath) {
      let real: string;
      try { real = await fs.realpath(source.absolutePath); } catch { fail("引用的素材目录已不存在，请重新登记"); }
      if (real !== source.absolutePath || !(await fs.stat(real)).isDirectory()) fail("引用的素材目录已变化，请重新登记");
      return real;
    }
    const real = await fs.realpath(path.join(c.root, source.relativePath)).catch(error => {
      if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) {
        fail("原素材目录已不存在，请重新选择素材", 404);
      }
      throw error;
    });
    return inside(c.root, real);
  }
  async beginUpload(projectId: string, label: string): Promise<ZhifaUploadSession> {
    return this.#locked(projectId, async () => {
      const c = await this.#context(projectId); text(label, "素材名称", 200);
      const uploadId = randomUUID(); const sourceId = randomUUID();
      const relativePath = path.join("zhifa-imports", uploadId);
      for (const dir of [path.join(c.root, "zhifa-imports"), path.join(c.root, relativePath)]) { await fs.mkdir(dir, { recursive: true, mode: 0o700 }); if (await fs.realpath(dir) !== dir) fail("上传目录包含异常链接"); }
      const state: Upload = { projectId, uploadId, sourceId, label, relativePath, files: [], bytes: 0, complete: false };
      await atomic(path.join(c.dir, `upload-${uploadId}.json`), state); return { uploadId, sourceId };
    });
  }
  async #upload(c: Context, projectId: string, uploadId: string) {
    if (!/^[a-f0-9-]{36}$/i.test(uploadId)) fail("上传会话无效");
    const state = await json<Upload | null>(path.join(c.dir, `upload-${uploadId}.json`), null);
    if (!state || state.projectId !== projectId || state.uploadId !== uploadId || state.complete || state.failed || state.relativePath !== path.join("zhifa-imports", uploadId)) fail("上传会话不存在、已失败或已经完成，请重新选择素材", 409);
    return state;
  }
  async uploadFile(projectId: string, uploadId: string, relativePath: string, body: ReadableStream<Uint8Array> | null) {
    return this.#locked(projectId, async () => {
      const c = await this.#context(projectId); const state = await this.#upload(c, projectId, uploadId);
      text(relativePath, "素材相对路径", 1500);
      const segments = relativePath.split("/");
      if (!body || path.isAbsolute(relativePath) || relativePath.includes("\\") || segments.some(s => !s || s.startsWith(".") || s.endsWith(".") || s.endsWith(" ") || /[\x00-\x1f<>:"|?*]/.test(s)) || !/\.(png|jpe?g|webp|gif|mp4|mov|avi|mkv)$/i.test(relativePath)) fail("仅允许上传素材目录中的图片和视频");
      if (state.files.some(n => n.normalize("NFKC").toLowerCase() === relativePath.normalize("NFKC").toLowerCase())) fail("素材重复");
      const root = path.join(c.root, state.relativePath);
      if (await fs.realpath(root) !== root) fail("上传目录已变化");
      let parent = root;
      for (const segment of segments.slice(0, -1)) { parent = path.join(parent, segment); await fs.mkdir(parent, { recursive: true, mode: 0o700 }); if (await fs.realpath(parent) !== parent) fail("上传目录包含异常链接"); }
      const target = inside(root, path.join(parent, segments.at(-1)!));
      const file = await fs.open(target, "wx", 0o600); const reader = body.getReader(); let bytes = 0;
      try {
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          await file.writeFile(chunk.value);
          bytes += chunk.value.byteLength;
        }
        if (!bytes) fail("素材文件为空"); await file.sync();
      } catch (error) { state.failed = true; await atomic(path.join(c.dir, `upload-${uploadId}.json`), state); throw error; }
      finally { reader.releaseLock(); await file.close(); }
      state.files.push(relativePath); state.bytes += bytes;
      await atomic(path.join(c.dir, `upload-${uploadId}.json`), state);
      return { uploaded: true as const, bytes, totalBytes: state.bytes };
    });
  }
  async completeUpload(projectId: string, uploadId: string): Promise<ZhifaSource> {
    return this.#locked(projectId, async () => {
      const c = await this.#context(projectId); const state = await this.#upload(c, projectId, uploadId);
      if (!state.files.length) fail("请先上传素材文件");
      const source = { sourceId: state.sourceId, label: state.label, relativePath: state.relativePath };
      c.sources.push(source); await atomic(path.join(c.dir, "sources.json"), c.sources);
      state.complete = true; await atomic(path.join(c.dir, `upload-${uploadId}.json`), state); return source;
    });
  }
  async scan(projectId: string, sourceIds: string[]): Promise<ZhifaScanResult> {
    const c = await this.#context(projectId);
    if (!Array.isArray(sourceIds) || !sourceIds.length || sourceIds.length > 50) fail("请选择 1 至 50 个素材目录");
    const topics: ZhifaScanResult["topics"] = [];
    const next = new Map<string, ScannedNote>();
    for (const sourceId of [...new Set(sourceIds)]) {
      const source = c.sources.find(s => s.sourceId === sourceId);
      if (!source) fail("素材目录未在当前项目登记");
      const sourceRoot = await this.#sourceRoot(c, source);
      for (const group of c.runtime.scanImportFolder(sourceRoot)) {
        const notes: ZhifaScanNote[] = [];
        for (const raw of group.notes) {
          const noteKey = `${sourceId}/${raw.noteKey}`;
          const note = { ...raw, noteKey, sourceId, topic: group.topic, sourceRoot };
          for (const media of [...raw.images, ...(raw.videos || [])]) inside(sourceRoot, await fs.realpath(media.path));
          next.set(noteKey, note);
          const media = (items: RawImage[], kind: string) => items.map((item, imageIndex) => ({ name: item.name, size: item.size, imageIndex, url: `/api/zhifa/media?${new URLSearchParams({ projectId, sourceId, noteKey, kind, index: String(imageIndex) })}` }));
          notes.push({ sourceId, noteKey, topic: group.topic, folderName: raw.folderName, images: media(raw.images, "image"), videos: media(raw.videos || [], "video"), imageCount: raw.images.length, videoCount: raw.videos?.length || 0, hasVideo: Boolean(raw.videos?.length), warnings: raw.warnings || [] });
        }
        topics.push({ sourceId, topic: group.topic, notes });
      }
    }
    c.notes = next;
    return { sources: c.sources.filter(s => sourceIds.includes(s.sourceId)), topics };
  }
  async media(projectId: string, sourceId: string, noteKey: string, kind: string, index: number) {
    const c = await this.#context(projectId);
    if (!c.notes.has(noteKey)) await this.scan(projectId, [sourceId]);
    const note = c.notes.get(noteKey);
    const file = kind === "image" ? note?.images[index] : kind === "video" ? note?.videos?.[index] : undefined;
    if (!note || note.sourceId !== sourceId || !Number.isInteger(index) || !file) fail("素材不存在", 404);
    const real = inside(note.sourceRoot, await fs.realpath(file.path)); if (real !== file.path) fail("素材链接已变化");
    const type: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif", ".mp4": "video/mp4", ".mov": "video/quicktime" };
    const handle = await fs.open(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      const current = await fs.lstat(real);
      if (!info.isFile() || !current.isFile() || current.dev !== info.dev || current.ino !== info.ino || await fs.realpath(real) !== real) fail("素材链接已变化");
      return { stream: handle.createReadStream(), contentType: type[path.extname(real).toLowerCase()] || "application/octet-stream" };
    } catch (error) { await handle.close(); throw error; }
  }
  async accounts(projectId: string): Promise<ZhifaAccounts> {
    const c = await this.#context(projectId); this.#require(c, "yixiaoer");
    await c.runtime.publisher.ensureLogin(c.config.yixiaoer);
    const accounts: ZhifaAccount[] = (await c.runtime.publisher.getAccountList()).map(account => ({ id: String(account.id || ""), platformName: String(account.platformName || ""), platformAccountName: String(account.platformAccountName || ""), aliases: c.runtime.publisher.collectAccountAliases(account), loginStatus: (account.status ?? account.loginStatus) as string | number | undefined, frozen: Boolean(account.isFreeze ?? account.frozen), operable: account.operable === undefined ? undefined : Boolean(account.operable), authenticated: account.authenticated === undefined ? undefined : Boolean(account.authenticated) }));
    const auth = c.runtime.authorization();
    return { accounts, authorization: { xiaohongshu: auth.xiaohongshu || [], douyin: auth.douyin || [] } };
  }
  async yixiaoerProductOptions(projectId: string, input: {
    accountName?: unknown; keyword?: unknown; cursor?: unknown; productId?: unknown;
  }) {
    const adapter = this.options.yixiaoerProducts;
    if (!adapter) fail('此工作台未启用蚁小二商品预览', 503);
    const accountName = text(input.accountName, '小红书发布账号', 200);
    const keyword = input.keyword === undefined ? undefined : text(input.keyword, '商品搜索词', 200, true);
    const cursor = input.cursor === undefined ? undefined : text(input.cursor, '商品分页位置', 2000, true);
    const productId = input.productId === undefined ? undefined : text(input.productId, '商品编号', 128);
    await this.options.getProjectRoot(projectId);
    try {
      return await adapter.productOptions({ accountName, keyword, cursor, productId });
    } catch (error) {
      fail(error instanceof YixiaoerProductError ? error.message : '蚁小二商品查询失败，请检查账号和连接状态', 409);
    }
  }
  async authorize(projectId: string, value: unknown, names: string[]) {
    return this.#locked(projectId, async () => {
      const selected = platform(value); const list = await this.accounts(projectId); const c = await this.#context(projectId);
      if (!Array.isArray(names) || names.length > 200 || names.some(n => typeof n !== "string" || !n.trim())) fail("账号授权清单无效");
      const mappings: Record<string, string> = {};
      for (const name of names) {
        const matches = list.accounts.filter(a => [selected, selected === "xiaohongshu" ? "小红书" : "抖音"].includes(a.platformName) && a.aliases.includes(name));
        if (matches.length !== 1 || !matches[0].id) fail("账号不存在或名称有歧义，请刷新账号清单");
        mappings[name] = matches[0].id;
      }
      c.runtime.authorize(selected, [...new Set(names)], mappings);
      return { ...list.authorization, [selected]: [...new Set(names)] };
    });
  }
  async testConnection(projectId: string, target: "feishu" | "yixiaoer") { const c = await this.#context(projectId); if (!["feishu", "yixiaoer"].includes(target)) fail("连接类型无效"); this.#require(c, target); if (target === "feishu") await c.runtime.feishu.getAccessToken(); else await c.runtime.publisher.ensureLogin(c.config.yixiaoer); return { connected: true as const }; }
  async records(projectId: string, value: unknown, cursor = "", limit = 80, status = ""): Promise<ZhifaRecordPage> {
    const c = await this.#context(projectId); const selected = platform(value); this.#require(c, "feishu", selected);
    text(cursor, "分页标识", 2000, true);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) fail("每页条数须为 1 至 100");
    const filter = status ? { conjunction: "and", conditions: [{ field_name: selected === "xiaohongshu" ? "小红书发布状态" : "抖音发布状态", operator: "is", value: [text(status, "状态", 20)] }] } : undefined;
    return (c.runtime as ZhifaRuntime & { recordsPage(platform: ZhifaPlatform, cursor: string, limit: number, filter: unknown): Promise<ZhifaRecordPage> }).recordsPage(selected, cursor, limit, filter);
  }
  async #scheduleContext(c: Context) {
    const workspace = await json<ZhifaWorkspaceSnapshot>(path.join(path.dirname(c.dir), "workspace.json"), { revision: 0, state: null });
    const accountGroups: Record<string, string> = {};
    for (const account of workspace.state?.accounts || []) if (account.storeGroup) {
      if (accountGroups[account.label] && accountGroups[account.label] !== account.storeGroup) fail("同名账号的店铺分组有冲突");
      accountGroups[account.label] = account.storeGroup;
    }
    return { accountGroups, currentItems: [...c.notes.values()].map(note => ({ noteKey: note.noteKey, topicKey: workspace.state?.topicOverrides?.[note.topic] || note.topic })) };
  }
  async #reservations(c: Context, projectId: string) {
    const records: { record: ZhifaRecord; fingerprint: string }[] = [];
    for (const selected of platforms.filter(p => configured(c.config, "feishu", p))) {
      for (const raw of await c.runtime.feishu.getRecords(undefined, selected)) {
        records.push({ record: c.runtime.feishu.parseRecord({ ...raw, __platform: selected }), fingerprint: readImportFingerprint(raw.fields as JsonObject) });
      }
    }
    const { accountGroups } = await this.#scheduleContext(c);
    // 只使用本机导入记录恢复模板和主题，通过记录 ID 或同平台的完整指纹关联。
    const identities = new Map<string, string | null>();
    const localImports = new Map<string, ImportJournal>();
    const bind = (recordId: unknown, noteKey: unknown, selected = "") => {
      if (typeof recordId !== "string" || typeof noteKey !== "string" || !noteKey.includes("/") || !noteKey.split("/").at(-1)?.trim()) return;
      const key = `${selected}:${recordId}`;
      if (!identities.has(key)) identities.set(key, noteKey);
      else if (identities.get(key) !== noteKey) identities.set(key, null);
    };
    for (const name of await fs.readdir(c.dir)) {
      if (/^job-[a-f0-9-]+\.json$/i.test(name)) {
        const job = await json<{ projectId?: string; results?: ZhifaImportResult[] }>(path.join(c.dir, name), {});
        if (job.projectId !== projectId) continue;
        for (const result of job.results || []) if (["created", "skipped"].includes(result.status)) bind(result.recordId, result.noteKey);
      } else if (/^import-[a-f0-9]{64}\.json$/i.test(name)) {
        const receipt = await json<ImportJournal | null>(path.join(c.dir, name), null);
        if (!receipt?.platform || !platforms.includes(receipt.platform)) continue;
        if (receipt.state === "created") bind(receipt.recordId, receipt.noteKey, receipt.platform);
        if (typeof receipt.topic !== "string" || !receipt.topic.trim()) continue;
        if (receipt.recordId) {
          localImports.set(`${receipt.platform}:${receipt.recordId}`, receipt);
        } else if (receipt.state === "creating" || receipt.state === "unknown") {
          // 飞书可能已写入但响应未送达，此时只能用同平台的完整导入指纹关联。
          const fingerprint = name.slice("import-".length, -".json".length);
          localImports.set(`${receipt.platform}:${fingerprint}`, receipt);
        }
      }
    }
    const existing: JsonObject[] = [];
    for (const { record, fingerprint } of records) {
      const reservations = c.runtime.collectReservations([record]);
      // 已发布记录使用服务端读取的真实时间，不伪装为活跃状态。
      for (const selected of platforms) {
        if (record.platform && ![selected, selected === "xiaohongshu" ? "小红书" : "抖音"].includes(record.platform)) continue;
        const account = selected === "xiaohongshu" ? record.xiaohongshuAccount : record.douyinAccount;
        const status = selected === "xiaohongshu" ? record.xiaohongshuStatus : record.douyinStatus;
        const timestamp = record.publishTime instanceof Date ? record.publishTime.getTime() : Date.parse(String(record.publishTime));
        if (status === "已发布" && account && Number.isFinite(timestamp)) reservations.push({ platform: selected, account, publishTime: new Date(timestamp).toISOString(), timestamp });
      }
      for (const reservation of reservations) {
        const selected = String(reservation.platform);
        const key = `${selected}:${record.recordId}`;
        const local = localImports.get(key) ?? localImports.get(`${selected}:${fingerprint}`);
        const noteKey = identities.has(key) ? identities.get(key) : local?.noteKey ?? identities.get(`:${record.recordId}`);
        const topic = record.topic || local?.topic || "";
        const timestamp = Number(reservation.timestamp);
        // 时间统一为显式北京时间，避免本机 TZ 影响窗口边界。
        const publishTime = new Date(timestamp + 8 * 3600000).toISOString().slice(0, 16) + ":00+08:00";
        existing.push({ ...reservation, publishTime, recordId: record.recordId, noteKey: noteKey || "", scope: topic ? "topic" : "time", topicKey: topic, storeGroup: accountGroups[String(reservation.account)] || "" });
      }
    }
    const planDir = path.join(c.root, ".zhifa", "plans");
    let names: string[] = []; try { names = await fs.readdir(planDir); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    for (const name of names.filter(n => /^[a-f0-9-]+\.json$/i.test(n))) {
      const file = inside(c.root, await fs.realpath(path.join(planDir, name)));
      const plan = await json<{ entries: { account: { platform: string; label: string }; scheduledAt: string }[] }>(file, { entries: [] });
      for (const entry of plan.entries) existing.push({ platform: entry.account.platform, account: entry.account.label, publishTime: `${entry.scheduledAt.slice(0, 16)}+08:00`, scope: "time" });
    }
    return existing;
  }
  async validateSchedule(projectId: string, input: JsonObject, entries?: FrozenEntry[]) {
    const c = await this.#context(projectId);
    const recovering=new Set((entries||[]).flatMap(entry=>entry.recoverRecordId?[entry.recoverRecordId]:[]));
    // 恢复原记录关联时，排除该记录自身的占位，其余真实占位照常校验。
    const existingReservations = (await this.#reservations(c, projectId)).filter(row=>!recovering.has(String(row.recordId||"")));
    const context = await this.#scheduleContext(c);
    const currentItems = [...context.currentItems, ...(entries || []).map(entry => ({ noteKey: entry.input.noteKey, topicKey: entry.input.topic }))];
    const validation = c.runtime.validateImportSchedule({ ...input, ...context, currentItems, existingReservations });
    const unknown = existingReservations.filter(item => !item.noteKey);
    if (unknown.length) validation.stats.warnings.push("部分历史记录缺少可信模板身份；有选题的相关 7 天窗口按保守规则校验，无选题记录仅核对时间占用。");
    return validation;
  }
  #projectId(c: Context): string {
    const ids=[...this.#contexts.entries()].filter(([, value])=>value===c).map(([id])=>id);
    if(ids.length!==1)fail("发布上下文身份不唯一");
    return ids[0]!;
  }
  async bitbrowserRows(projectId: string) {
    const c=await this.#context(projectId); this.#require(c,"feishu","xiaohongshu");
    return c.runtime.feishu.getRecords(undefined,"xiaohongshu");
  }
  async downloadFeishuPublicationAttachment(projectId: string, fileToken: string, directory: string) {
    const c = await this.#context(projectId);
    this.#require(c, "feishu", "xiaohongshu");
    const feishu = c.runtime.feishu as ZhifaRuntime["feishu"] & {
      downloadAttachment?(token: string, destination: string): Promise<string>;
    };
    if (!feishu.downloadAttachment) fail("飞书附件下载入口不可用", 503);
    return feishu.downloadAttachment(fileToken, directory);
  }
  async updateBitbrowserStatus(projectId: string, recordId: string, status: "发布中" | "已发布" | "发布失败") {
    if(!/^[A-Za-z0-9_-]{1,200}$/.test(recordId)||!["发布中","已发布","发布失败"].includes(status))fail("飞书状态更新参数不符");
    const c=await this.#context(projectId);this.#require(c,"feishu","xiaohongshu");
    await c.runtime.feishu.updateRecord(recordId,{"小红书发布状态":status},"xiaohongshu");
  }
  async assertRegisteredReference(projectId: string, sourceId: string, files: string[]) {
    const c = await this.#context(projectId);
    const source = c.sources.find(candidate => candidate.sourceId === sourceId && candidate.absolutePath);
    if (!source) fail("原笔记目录未登记，请重新选择", 409);
    const root = await this.#sourceRoot(c, source);
    for (const file of files) {
      const real = await fs.realpath(file).catch(() => fail("原笔记图片无法读取，请检查目录", 409));
      if (real !== file || file === root) fail("原笔记图片路径已变化，请重新预览", 409);
      inside(root, real);
    }
  }
  async #freeze(c: Context, input: ZhifaImportInput, cards: Map<string, Promise<ZhifaProductCard>>): Promise<FrozenEntry> {
    platform(input.platform); text(input.accountName, "目标账号", 200);
    if (typeof input.title !== "string" || !input.title.trim() || typeof input.body !== "string" || !input.body.trim()) fail("文案缺少标题或正文，请回工作台会话按 Skill 规范补齐后再导入");
    text(input.title, "标题", 200); text(input.body, "正文", 30000);
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::00)?\+08:00$/.test(input.scheduledAt) || !Number.isFinite(Date.parse(input.scheduledAt)) || new Date(Date.parse(input.scheduledAt) + 8 * 3600000).toISOString().slice(0, 16) !== input.scheduledAt.slice(0, 16)) fail("排期须为有效的北京时间，精确到分钟");
    const note = c.notes.get(input.noteKey);
    if (!note || note.sourceId !== input.sourceId) fail("素材已变化，请重新扫描");
    const indexes = input.imageIndexes ?? note.images.map((_, index) => index);
    if (!Array.isArray(indexes) || indexes.length > 100 || new Set(indexes).size !== indexes.length || indexes.some(index => !Number.isInteger(index) || !note.images[index])) fail("图片选择无效");
    const freeze = async (media: RawImage) => {
      const real = inside(note.sourceRoot, await fs.realpath(media.path));
      if (real !== media.path) fail("素材链接已变化");
      const handle = await fs.open(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const before = await handle.stat(), entry = await fs.lstat(real);
        if (!before.isFile() || !before.size || !entry.isFile() || entry.dev !== before.dev || entry.ino !== before.ino ||
            await fs.realpath(real) !== real) fail("素材为空或路径已变化");
        const hash = createHash("sha256");
        let size = 0;
        for await (const chunk of handle.createReadStream({ start: 0, end: before.size - 1, autoClose: false })) {
          hash.update(chunk); size += chunk.length;
        }
        const after = await fs.lstat(real);
        if (size !== before.size || after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size ||
            after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs || await fs.realpath(real) !== real) fail("素材在校验期间已变化");
        return { ...media, path: real, size, hash: hash.digest("hex") };
      } finally { await handle.close(); }
    };
    const images = await Promise.all(indexes.map(index => freeze(note.images[index])));
    const videos = await Promise.all((note.videos || []).map(freeze));
    if (!images.length && !videos.length) fail("笔记没有可用素材");
    if (input.tags && (!Array.isArray(input.tags) || input.tags.length > 30 || input.tags.some(t => typeof t !== "string" || t.length > 100))) fail("标签格式无效");
    const workspace = await json<ZhifaWorkspaceSnapshot>(path.join(path.dirname(c.dir), "workspace.json"), { revision: 0, state: null });
    const topic = input.topic || workspace.state?.topicOverrides?.[note.topic] || note.topic;
    text(topic, "笔记主题", 500);
    if (input.channel !== undefined && !["yixiaoer", "bitbrowser"].includes(input.channel)) fail("发布渠道无效");
    if (input.channel === "bitbrowser") {
      if (!this.options.bitbrowser) fail("比特浏览器发布已停用，请使用蚁小二");
      if (input.platform !== "xiaohongshu" || videos.length) fail("比特渠道目前只支持已绑定账号的小红书图文");
      await this.options.bitbrowser.validateImport(this.#projectId(c), input, images.map(i=>i.path));
    } else if (input.bitbrowser) fail("比特绑定与发布渠道不符");
    let productCard: ZhifaProductCard | undefined;
    if (input.productCard !== undefined) {
      const selection = input.productCard;
      if (!selection || typeof selection !== 'object' || Array.isArray(selection) || Object.keys(selection).some(key => key !== 'skuId' && key !== 'keyword') ||
        (selection.skuId !== undefined && selection.keyword !== undefined)) fail('商品卡只能指定一种匹配方式');
      if (input.platform !== 'xiaohongshu' || input.channel === 'bitbrowser' || videos.length) fail('商品卡仅支持蚁小二渠道的小红书图文笔记');
      const adapter = this.options.yixiaoerProducts;
      if (!adapter) fail('工作台缺少蚁小二商品卡连接');
      const request = selection.skuId !== undefined
        ? { accountName: input.accountName, skuId: text(selection.skuId, '商品规格 ID', 128) }
        : { accountName: input.accountName, keyword: text(selection.keyword ?? topic, '商品名称或笔记主题', 200) };
      const key = JSON.stringify(request);
      let match = cards.get(key);
      if (!match) {
        match = adapter.resolveProductCard(request).then(result => result.card);
        cards.set(key, match);
      }
      try { productCard = await match; }
      catch (error) { fail(error instanceof YixiaoerProductError ? error.message : '蚁小二商品核对失败，请检查连接和账号'); }
    }
    const all = [...images, ...videos];
    // 导入身份沿用既有算法；工作区主题映射只影响最终主题与审批。
    const fingerprint = sha([input.topic || note.topic, note.folderName, input.platform, input.accountName, all.map(i => i.name).sort().join(","), all.slice().sort((a, b) => a.name.localeCompare(b.name)).map(i => i.size).join(",")].join("|"));
    const fields: JsonObject = {
      "标题": input.title, "正文": input.body, "标签": (input.tags || []).join("\n"),
      "导入指纹": fingerprint, "发布时间": Date.parse(input.scheduledAt), "内容类型": videos.length ? "视频" : "图文",
      ...(input.platform === "xiaohongshu"
        ? { "小红书账号": input.accountName, "小红书发布渠道": input.channel === "bitbrowser" ? "比特浏览器" : "蚁小二", "小红书发布状态": "待处理" }
        : { "抖音账号": input.accountName, "笔记主题": topic }),
    };
    if (productCard) fields[XHS_PRODUCT_CARD_FIELD] = productCard.skuId;
    const referenceSourceId = c.sources.find(source => source.sourceId === input.sourceId && source.absolutePath)?.sourceId;
    return { input: structuredClone({ ...input, topic, ...(productCard ? { productCard: { skuId: productCard.skuId } } : {}) }), images, videos, fingerprint, fields, referenceSourceId, productCard };
  }
  #topicApprovalFingerprint(previewId: string, entries: FrozenEntry[], approvals: unknown[]) {
    return sha(JSON.stringify({ previewId, entries: entries.map(entry => ({ input: entry.input, productCard: entry.productCard, fingerprint: entry.fingerprint, images: entry.images.map(image => image.hash), videos: entry.videos.map(video => video.hash) })), approvals }));
  }
  async #snapshotEntries(c: Context, previewId: string, entries: FrozenEntry[]) {
    const runId = randomUUID();
    const root = path.join(c.dir, `preview-${previewId}-${runId}`);
    await fs.mkdir(root, { mode: 0o700 });
    const frozen: FrozenEntry[] = [];
    try {
      for (const [index, entry] of entries.entries()) {
        const dir = path.join(root, String(index)); await fs.mkdir(dir, { mode: 0o700 });
        const copy = async (media: FrozenEntry["images"][number], kind: string, index: number) => {
          const target = path.join(dir, `${kind}-${index}${path.extname(media.name)}`);
          await fs.copyFile(media.path, target, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
          if (await fileHash(target) !== media.hash) fail("预览后素材发生变化，请重新预览", 409);
          await fs.chmod(target, 0o400);
          return { ...media, path: target };
        };
        const images = []; for (const [i, image] of entry.images.entries()) images.push(await copy(image, "image", i));
        const videos = []; for (const [i, video] of entry.videos.entries()) videos.push(await copy(video, "video", i));
        frozen.push({ ...entry, images, videos });
      }
      return { entries: frozen, root };
    } catch (error) {
      // 只释放本次调用刚创建并持有的精确目录，不扫描历史副本。
      try { await fs.rm(root, { recursive: true, force: true }); }
      catch { fail(`素材冻结失败，临时副本未能释放，请核对 ${root}`, 503); }
      throw error;
    }
  }
  async previewImport(projectId: string, records: ProductionImport[]): Promise<ZhifaImportPreview> {
    const c = await this.#context(projectId);
    if (!Array.isArray(records) || !records.length || records.length > 500) fail("请选择 1 至 500 条笔记");
    const productionJobIds = records.find(record => record?.productionJobIds !== undefined)?.productionJobIds;
    if (productionJobIds !== undefined) {
      if (!Array.isArray(productionJobIds) || !productionJobIds.length || productionJobIds.length > 500
          || new Set(productionJobIds).size !== productionJobIds.length
          || productionJobIds.some(id => typeof id !== "string" || !/^[a-f0-9-]{36}$/.test(id))
          || records.some(record => JSON.stringify(record?.productionJobIds) !== JSON.stringify(productionJobIds))) {
        fail("整批笔记须关联同一份制作任务清单");
      }
    }
    this.#require(c, "feishu");
    const entries: FrozenEntry[] = []; const results: ZhifaImportResult[] = [];
    const previewId = randomUUID(); let approvals: ZhifaScheduleValidation["approvals"] = [];
    const fields = new Map<ZhifaPlatform, string[]>();
    const cards = new Map<string, Promise<ZhifaProductCard>>();
    for (const input of records) {
      try {
        this.#require(c, "feishu", platform(input.platform));
        if (!c.notes.has(input.noteKey)) await this.scan(projectId, [...new Set(records.map(r => r.sourceId))]);
        const entry = await this.#freeze(c, input, cards);
        if (!fields.has(input.platform)) fields.set(input.platform, await c.runtime.feishu.getTableFields(input.platform));
        if (entry.productCard && !fields.get(input.platform)!.includes(XHS_PRODUCT_CARD_FIELD)) fail(`飞书表缺少「${XHS_PRODUCT_CARD_FIELD}」文本字段`);
        if(input.channel === "bitbrowser" && !fields.get(input.platform)!.includes("小红书发布渠道")) fail("飞书表缺少小红书发布渠道字段");
        if (!fields.get(input.platform)!.includes("导入指纹")) fail("飞书表缺少「导入指纹」字段，请先在飞书创建文本字段");
        const existing = await c.runtime.feishu.findRecordByFingerprint(entry.fingerprint, input.platform);
        if (existing && entry.productCard) {
          const approved = await this.#approvedProductCard(await this.#factsRoot(), c.config, existing);
          if (approved?.skuId !== entry.productCard.skuId || approved.accountId !== entry.productCard.accountId) fail('同一篇笔记已有记录，但商品卡与原记录不一致，请核对原笔记');
        }
        if (!existing && input.platform === "xiaohongshu" && !fields.get(input.platform)!.includes("小红书发布状态")) {
          fail("飞书表缺少「小红书发布状态」字段，无法建档为待处理");
        }
        if (existing && input.channel === "bitbrowser") { entry.recoverRecordId=existing; entries.push(entry); results.push({noteKey:input.noteKey,status:"preview",recordId:existing,fingerprint:entry.fingerprint,title:input.title,description:input.body,tags:input.tags||[]}); }
        else if (existing) results.push({ noteKey: input.noteKey, status: "skipped", recordId: existing, fingerprint: entry.fingerprint, ...(entry.productCard ? { productCard: entry.productCard } : {}) });
        else { entries.push(entry); results.push({ noteKey: input.noteKey, status: "preview", title: input.title, description: input.body, tags: input.tags || [], fingerprint: entry.fingerprint, accountName: input.accountName, scheduledAt: input.scheduledAt, ...(entry.productCard ? { productCard: entry.productCard } : {}) }); }
      } catch (error) { results.push({ noteKey: input?.noteKey || "", status: "failed", error: error instanceof ZhifaIntegrationError ? error.message : "笔记预检失败，请检查素材和飞书连接" }); }
    }
    // 同批和远端/本地占用使用同一原始规则，不相信客户端提供的reservation。
    if (entries.length) {
      try { const validation = await this.validateSchedule(projectId, { schedule: entries.map(e => ({ noteKey: e.input.noteKey, platform: e.input.platform, account: e.input.accountName, publishTime: `${e.input.scheduledAt.slice(0, 16)}+08:00` })), allowPartialSchedule: true }, entries); approvals = validation.approvals; }
      catch (error) { const message = error instanceof Error ? error.message : "排期校验失败"; for (const item of results) if (item.status === "preview") { item.status = "failed"; item.error = message; } entries.length = 0; }
    }
    const view: ZhifaImportPreview = { previewId, ...(approvals.length && entries.length ? { approvals } : {}), ...(entries.length && (approvals.length || entries.some(entry => entry.productCard)) ? { approvalFingerprint: this.#topicApprovalFingerprint(previewId, entries, approvals) } : {}), records: results, summary: { total: results.length, ready: entries.length, skipped: results.filter(r => r.status === "skipped").length, failed: results.filter(r => r.status === "failed").length } };
    this.#previews.set(view.previewId, { projectId, signature: c.signature, workspaceRevision: (await this.getWorkspaceState(projectId)).revision, entries, view, createdAt: Date.now(), productionJobIds: productionJobIds?.slice() });
    return structuredClone(view);
  }
  async confirmImport(projectId: string, previewId: string, approvalFingerprint?: string) {
    return this.#locked(projectId, async () => {
      const c = await this.#context(projectId); const preview = this.#previews.get(previewId);
      if (!preview || preview.projectId !== projectId || preview.signature !== c.signature || Date.now() - preview.createdAt > 30 * 60 * 1000) fail("预览已过期，请重新预览", 409);
      if (preview.jobId) return { jobId: preview.jobId };
      if (preview.workspaceRevision !== (await this.getWorkspaceState(projectId)).revision) fail("工作草稿已变化，请重新预览", 409);
      if (!preview.entries.length || preview.view.summary.failed) fail("请先修正预览中的失败项");
      const validation = await this.validateSchedule(projectId, { schedule: preview.entries.map(e => ({ noteKey: e.input.noteKey, platform: e.input.platform, account: e.input.accountName, publishTime: `${e.input.scheduledAt.slice(0, 16)}+08:00` })), allowPartialSchedule: true }, preview.entries);
      if (validation.approvals.length || preview.view.approvalFingerprint) {
        const expected = this.#topicApprovalFingerprint(previewId, preview.entries, validation.approvals);
        const hasCard = preview.entries.some(entry => entry.productCard);
        if (!preview.view.approvalFingerprint || expected !== preview.view.approvalFingerprint) fail(hasCard ? "商品卡预览审批内容已变化，请重新预览并确认" : "同主题审批内容已变化，请重新预览并确认", 409);
        if (typeof approvalFingerprint !== "string" || approvalFingerprint !== expected) fail(hasCard ? "含商品卡的笔记需要明确确认原发布预览" : "同店铺同主题跨账号排期需要明确确认，请核对预览后提供 approvalFingerprint");
      }
      const cards = new Map<string, Promise<ZhifaProductCard>>();
      if (preview.entries.some(entry => entry.productCard) && !(await c.runtime.feishu.getTableFields('xiaohongshu')).includes(XHS_PRODUCT_CARD_FIELD)) fail(`飞书表缺少「${XHS_PRODUCT_CARD_FIELD}」文本字段`);
      // 整批素材先核对，再创建任务，避免后一条失效时前面的记录已写入。
      for (const entry of preview.entries) {
        const current = await this.#freeze(c, entry.input, cards);
        if (JSON.stringify(current.productCard) !== JSON.stringify(entry.productCard)) fail("商品卡或账号已变化，请重新预览", 409);
        if (JSON.stringify(current.images.map(i => i.hash)) !== JSON.stringify(entry.images.map(i => i.hash)) || JSON.stringify(current.videos.map(i => i.hash)) !== JSON.stringify(entry.videos.map(i => i.hash))) fail("预览后素材发生变化，请重新预览", 409);
      }
      const copiedEntries = preview.entries.filter(entry => !entry.referenceSourceId);
      const snapshot = copiedEntries.length ? await this.#snapshotEntries(c, previewId, copiedEntries) : undefined;
      const job: ZhifaImportJob & { projectId: string } = { id: randomUUID(), projectId, state: "running", progress: { done: 0, total: preview.entries.length, imageDone: 0, imageTotal: 0 }, results: [],
        ...(snapshot ? { materialSnapshot: { previewId, root: snapshot.root, state: "retained" } } : {}) };
      try { await atomic(path.join(c.dir, `job-${job.id}.json`), job); }
      catch (error) {
        if (snapshot) {
          try { await fs.rm(snapshot.root, { recursive: true, force: true }); }
          catch { fail(`任务未启动，临时副本未能释放，请核对 ${snapshot.root}`, 503); }
        }
        throw error;
      }
      preview.jobId = job.id; this.#jobs.set(job.id, job);
      let copied = 0;
      const entries = preview.entries.map(entry => entry.referenceSourceId ? entry : snapshot!.entries[copied++]!);
      void this.#runImport(c, { ...preview, entries }, job, preview.entries).catch(() => { const current = this.#jobs.get(job.id); if (current) current.state = "failed"; });
      return { jobId: job.id };
    });
  }
  private async uploadReferenceMedia(c: Context, projectId: string, entry: FrozenEntry, items: FrozenEntry["images"], job: ZhifaImportJob) {
    const tokens: { fileToken: string }[] = [];
    for (const media of items) {
      await this.assertRegisteredReference(projectId, entry.referenceSourceId!, [media.path]);
      // Only the attachment being sent is frozen. It is never stored under the workbench.
      const scratch = await fs.mkdtemp(path.join(tmpdir(), 'workbench-attachment-'));
      try {
        const file = path.join(scratch, path.basename(media.path));
        const source = await fs.open(media.path, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          const info = await source.stat();
          if (!info.isFile() || info.size !== media.size) fail("原笔记图片已变化，请重新预览", 409);
          const target = await fs.open(file, 'wx', 0o600);
          let size = 0;
          const hash = createHash('sha256');
          try {
            for await (const chunk of source.createReadStream({autoClose:false})) {
              size += chunk.length;
              if (size > media.size) fail("原笔记图片已变化，请重新预览", 409);
              hash.update(chunk);
              await target.writeFile(chunk);
            }
          } finally { await target.close(); }
          if (size !== media.size || hash.digest('hex') !== media.hash) fail("原笔记图片已变化，请重新预览", 409);
        } finally { await source.close(); }
        await fs.chmod(file, 0o400);
        const [token] = await c.runtime.feishu.uploadLocalImagesToFeishu([file], {
          platform: entry.input.platform, useRecovery: false,
          onProgress: done => { job.progress.imageDone = tokens.length + done; job.progress.imageTotal = items.length; }
        });
        if (!token) fail("飞书未返回附件，请核对导入任务");
        tokens.push(token);
      } finally {
        await fs.rm(scratch, { recursive: true, force: true });
      }
    }
    return tokens;
  }
  private async verifyImportMedia(projectId: string, entry: FrozenEntry) {
    const media = [...entry.images, ...entry.videos];
    if (entry.referenceSourceId) await this.assertRegisteredReference(projectId, entry.referenceSourceId, media.map(item => item.path));
    for (const item of media) if (await fileHash(item.path) !== item.hash) fail("已批准素材发生变化，请重新预览", 409);
  }
  async #runImport(c: Context, preview: Preview, job: ZhifaImportJob, originals: FrozenEntry[] = []) {
    for (const entry of preview.entries) {
      let creating = false;
      let linkFields: JsonObject | undefined;
      const result: ZhifaImportResult = { noteKey: entry.input.noteKey, status: "failed" };
      const journal = path.join(c.dir, `import-${entry.fingerprint}.json`);
      const importIdentity = { fingerprint: entry.fingerprint, jobId: job.id, noteKey: entry.input.noteKey, platform: entry.input.platform, topic: entry.input.topic };
      const claim = `${entry.input.platform}:${entry.fingerprint}`;
      let claimed = false;
      try {
        if (this.#claimedFingerprints.has(claim)) fail("相同内容正在另一导入任务中处理，已跳过以免重复建单", 409);
        this.#claimedFingerprints.add(claim); claimed = true;
        await this.verifyImportMedia(preview.projectId, entry);
        const existing = await c.runtime.feishu.findRecordByFingerprint(entry.fingerprint, entry.input.platform);
        if (entry.recoverRecordId && existing !== entry.recoverRecordId) fail("预览中的原飞书记录已变化，未重新上传或关联其他记录", 409);
        if (existing) {
          if (entry.productCard) {
            const approved = await this.#approvedProductCard(await this.#factsRoot(), c.config, existing);
            if (approved?.skuId !== entry.productCard.skuId || approved.accountId !== entry.productCard.accountId) fail('同一篇笔记已有记录，但商品卡与原记录不一致，请核对原笔记');
          }
          result.status = "skipped"; result.recordId = existing;
          if(entry.input.channel === "bitbrowser") {
            const saved=await json<{ fields?: JsonObject; imageHashes?: string[] } | null>(journal,null);
            if(!saved?.fields || JSON.stringify(saved.imageHashes)!==JSON.stringify(entry.images.map(i=>i.hash))) fail("既有比特记录缺少一致素材证据，保留原记录待核对");
            linkFields=saved.fields;
          }
        }
        else {
          const previous = await json<{ state: string } | null>(journal, null);
          if (previous && ["creating", "unknown", "created"].includes(previous.state)) fail("上次建单结果尚待核实，已阻止重复提交", 409);
          const upload = (items: FrozenEntry["images"]) => entry.referenceSourceId ? this.uploadReferenceMedia(c, preview.projectId, entry, items, job)
            : c.runtime.feishu.uploadLocalImagesToFeishu(items.map(i => i.path), { platform: entry.input.platform, useRecovery: true, onProgress: (done, total) => { job.progress.imageDone = done; job.progress.imageTotal = total; } });
          const images = await upload(entry.images); const videos = entry.videos.length ? await upload(entry.videos) : [];
          if (entry.referenceSourceId) await this.verifyImportMedia(preview.projectId, entry);
          const fields = { ...entry.fields, "素材": (videos.length ? videos : images).map(i => ({ file_token: i.fileToken })), ...(videos.length ? { "视频封面": images.map(i => ({ file_token: i.fileToken })) } : {}) };
          const linkEvidence=entry.input.channel === "bitbrowser" ? { fields, imageHashes: entry.images.map(i=>i.hash) } : {};
          linkFields=fields;
          await atomic(journal, { ...importIdentity, ...linkEvidence, state: "creating" }); creating = true;
          const created = await c.runtime.createRecordOnce(fields, entry.input.platform);
          result.status = "created"; result.recordId = created.recordId;
          if (entry.productCard) await atomic(this.#productBindingPath(await this.#factsRoot(), c.config, created.recordId), entry.productCard);
          await atomic(journal, { ...importIdentity, ...linkEvidence, state: "created", recordId: created.recordId });
        }
        if(entry.input.channel === "bitbrowser") {
          creating=false;
          if(!result.recordId || !linkFields || !this.options.bitbrowser)fail("比特建档关联证据不完整");
          result.feishuTaskId=await this.options.bitbrowser.attach(preview.projectId,{input:entry.input,recordId:result.recordId,fields:linkFields,images:entry.images.map(i=>i.path),
            ...(entry.referenceSourceId?{reference:{sourceId:entry.referenceSourceId,imageHashes:entry.images.map(i=>i.hash)}}:{})});
        }
      } catch (error) {
        if (creating) {
          result.status = "unknown"; result.error = "建单结果待核实；重试前先查询飞书记录";
          await atomic(journal, { ...importIdentity, state: "unknown", recordId: result.recordId });
        } else {
          result.status="failed";
          result.error = result.recordId ? "飞书记录已存在，发布任务关联未完成；请查原记录与任务，勿重新上传" : error instanceof ZhifaIntegrationError ? error.message : "导入失败，请检查素材或飞书连接";
        }
      } finally { if (claimed) this.#claimedFingerprints.delete(claim); }
      job.results.push(result); job.progress.done++;
      await atomic(path.join(c.dir, `job-${job.id}.json`), job);
      if (result.status === "unknown") break;
    }
    const failed = job.results.some(r => r.status === "failed" || r.status === "unknown");
    if (!failed && job.materialSnapshot) {
      try { await fs.rm(job.materialSnapshot.root, { recursive: true, force: true }); job.materialSnapshot.state = "released"; }
      catch { job.materialSnapshot.cleanupError = "建档已完成，冻结副本未能释放，请按本任务路径核对"; }
    }
    job.uploadCopyCleanup = await this.#releaseUploadCopies(c, originals, job, failed).catch(error => ({ state: "kept" as const, removed: [], reason: error instanceof Error ? error.message : "副本清理异常，已保留" }));
    if (this.options.releaseProduction && this.options.releaseUploadCopies !== false
        && !failed && job.results.length === preview.view.summary.total
        && job.results.every(result => result.status === "created" && result.recordId)) {
      const release = this.options.releaseProduction;
      const paths = (entries: FrozenEntry[]) => entries.flatMap(entry => [...entry.images, ...entry.videos].map(media => media.path));
      const cleanup: ZhifaUploadCopyCleanup = await this.#locked(preview.projectId, async () => {
        const inUse = [...this.#previews.values()].filter(other => other.jobId
          ? other.jobId !== job.id && this.#jobs.get(other.jobId)?.state === "running"
          : Date.now() - other.createdAt <= 30 * 60 * 1000).flatMap(other => paths(other.entries));
        return release(preview.productionJobIds ?? [], paths(originals), inUse);
      }).catch(error => ({ state: "kept" as const, removed: [], reason: error instanceof Error ? error.message : "制作副本清理异常，已保留" }));
      if (cleanup.state !== "none") {
        const earlier = job.uploadCopyCleanup;
        const removed = [...earlier.removed, ...cleanup.removed];
        const state = earlier.state === "partial" || cleanup.state === "partial" || (cleanup.state === "kept" && removed.length)
          ? "partial" : cleanup.state;
        job.uploadCopyCleanup = { ...cleanup, state, removed, errors: [...earlier.errors ?? [], ...cleanup.errors ?? []] };
      }
    }
    job.state = failed ? "failed" : "completed";
    await atomic(path.join(c.dir, `job-${job.id}.json`), job);
  }
  // 只删除上传会话（zhifa-imports/<uploadId>）里已成功建档的笔记目录；引用目录和项目内登记目录永不删除。
  async #releaseUploadCopies(c: Context, entries: FrozenEntry[], job: ZhifaImportJob, failed: boolean): Promise<ZhifaUploadCopyCleanup> {
    const log = async (value: ZhifaUploadCopyCleanup) => {
      try { await fs.appendFile(path.join(c.dir, "upload-copy-cleanup.log"), JSON.stringify({ at: new Date().toISOString(), jobId: job.id, ...value }) + "\n", { mode: 0o600 }); } catch { /* 日志失败不影响建档结果 */ }
      return value;
    };
    const uploadSources = new Map(c.sources.filter(s => !s.absolutePath && /^zhifa-imports[\\/][a-f0-9-]{36}$/i.test(s.relativePath)).map(s => [s.sourceId, s]));
    const candidates = entries.filter(entry => uploadSources.has(entry.input.sourceId));
    if (!candidates.length) return log({ state: "none", removed: [], reason: "本批素材为引用或项目内目录，无工作台副本" });
    if (this.options.releaseUploadCopies === false) return log({ state: "kept", removed: [], reason: "已关闭自动清理工作台副本" });
    if (failed || job.results.length !== entries.length) return log({ state: "kept", removed: [], reason: "本批未全部上传成功，保留全部副本" });
    const succeeded = new Set(job.results.filter(r => (r.status === "created" || r.status === "skipped") && r.recordId).map(r => r.noteKey));
    const removed: string[] = []; const errors: string[] = [];
    for (const entry of candidates) {
      const source = uploadSources.get(entry.input.sourceId)!;
      if (!succeeded.has(entry.input.noteKey)) { errors.push(`${entry.input.noteKey}: 未确认建档，保留`); continue; }
      try {
        const uploadRoot = path.join(c.root, source.relativePath);
        if (await fs.realpath(uploadRoot) !== uploadRoot) fail("上传目录已变化");
        const dirs = new Set([...entry.images, ...entry.videos].map(media => path.dirname(media.path)));
        if (dirs.size !== 1) fail("笔记素材不在同一目录");
        const noteDir = [...dirs][0]!;
        const rel = path.relative(uploadRoot, noteDir);
        if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) fail("笔记目录不在上传副本内");
        const info = await fs.lstat(noteDir);
        if (!info.isDirectory() || info.isSymbolicLink() || await fs.realpath(noteDir) !== noteDir) fail("笔记副本目录包含异常链接");
        for (const item of await fs.readdir(noteDir, { withFileTypes: true })) {
          if (item.name === ".DS_Store") continue;
          if (!item.isFile() || !/\.(png|jpe?g|webp|gif|mp4|mov|avi|mkv)$/i.test(item.name)) fail("笔记副本目录含其他内容，已保留");
        }
        await fs.rm(noteDir, { recursive: true });
        removed.push(path.relative(c.root, noteDir));
        c.notes.delete(entry.input.noteKey);
        for (let parent = path.dirname(noteDir); parent !== uploadRoot && path.relative(uploadRoot, parent) && !path.relative(uploadRoot, parent).startsWith(".."); parent = path.dirname(parent)) {
          try { await fs.rmdir(parent); } catch { break; }
        }
      } catch (error) { errors.push(`${entry.input.noteKey}: ${error instanceof Error ? error.message : "删除失败"}`); }
    }
    return log({ state: errors.length ? "partial" : "released", removed, ...(errors.length ? { errors } : {}) });
  }
  async importJob(projectId: string, jobId: string): Promise<ZhifaImportJob> {
    if (!/^[a-f0-9-]{36}$/i.test(jobId)) fail("任务编号无效");
    const c = await this.#context(projectId);
    const job = this.#jobs.get(jobId) || await json<(ZhifaImportJob & { projectId: string }) | null>(path.join(c.dir, `job-${jobId}.json`), null);
    if (!job || job.projectId !== projectId) fail("导入任务不存在", 404);
    const { projectId: _, ...view } = job;
    return structuredClone(view);
  }
  stopPublisher() {
    if (this.#publishLease) this.#publishLease.stopRequested = true;
    for (const [id,context] of this.#contexts) {this.options.bitbrowser?.stop?.(id);context.runtime.dispose();}
    this.#publishLease?.runtime?.dispose();
    this.#releaseIdleLease();
  }
  async scheduler(projectId: string, action: "start" | "stop" | "publish", input: { platforms?: string[]; recordId?: string; recovery?: ZhifaRecoveryConfirmation } = {}) {
    text(projectId, "项目编号", 200);
    if (input.recordId !== undefined && (typeof input.recordId !== 'string' || !/^[\w-]{1,200}$/.test(input.recordId))) fail('记录编号无效');
    if (input.recovery) {
      const r = input.recovery;
      if (action !== 'publish' || !input.recordId || typeof r !== 'object' || !/^[a-f0-9-]{36}$/i.test(r.token)
        || (r.confirmUnpublished === true) === (r.confirmExisting === true)
        || Object.keys(r).some(key => !['token', 'confirmUnpublished', 'confirmExisting', 'taskId'].includes(key))
        || r.confirmExisting === true && (typeof r.taskId !== 'string' || !r.taskId || r.taskId.length > 200)) fail('恢复确认须绑定本次核验和唯一记录');
    }
    if (this.options.publishingWorkspaceManaged && action !== 'stop') fail('发布已统一到「发布管理」，请在统一任务中选择比特浏览器或蚁小二渠道');
    this.#releaseIdleLease();
    if (action === "stop") {
      const owned = this.#publishLease?.projectId === projectId ? this.#publishLease : null;
      if (owned) owned.stopRequested = true;
      const c = this.#contexts.get(projectId) || await this.#context(projectId);
      // stop只撤回后续任务；原运行实例仍可能正在扫描、提交或收尾。
      this.options.bitbrowser?.stop?.(projectId);
      (owned?.runtime || c.runtime).dispose();
      this.#releaseIdleLease();
      return (owned?.runtime || c.runtime).status();
    }
    if (this.#disposed) fail("知发服务正在关闭，不能开始发布", 503);
    let lease = this.#publishLease;
    if (lease) {
      if (lease.projectId !== projectId) fail("另一个项目已在发布或等待收尾，请先等待其结束", 409);
      if (lease.preparing || lease.manualInFlight || action === "start" || !lease.schedulerOwned || lease.stopRequested) fail("当前项目已有发布任务或正在收尾，请等待其结束", 409);
      // 同一调度器内允许显式立即补发，但每次只能有一个manual调用。
      lease.manualInFlight = true;
    } else {
      lease = { token: randomUUID(), projectId, context: null, runtime: null, preparing: true, manualInFlight: action === "publish", schedulerOwned: action === "start", stopRequested: false };
      // 任何await前占位，避免两个项目在准备期间同时穿过空标记。
      this.#publishLease = lease;
    }
    try {
      const c = await this.#context(projectId);
      lease.context = c;
      this.#require(c, "feishu", "xiaohongshu"); this.#require(c, "yixiaoer");
      if (!c.config.schedule.isMasterPublisher) fail("请先在设置中启用本机发布主机");
      await this.#rejectLegacyFacts(c);
      if (lease.stopRequested || this.#disposed) fail("发布已停止，尚未开始新的提交", 409);
      if (!lease.runtime) {
        // 每次新租约重读共享ledger/history；运行期只使用这个实例。
        const fresh = await this.#createRuntime(c.dir, c.config);
        if (lease.stopRequested || this.#disposed) { fresh.dispose(); fail("发布已停止，尚未开始新的提交", 409); }
        c.runtime.dispose(); c.runtime = fresh; lease.runtime = fresh;
      }
      const runtime = lease.runtime;
      lease.preparing = false;
      if (action === "start") {
        if (JSON.stringify(input.platforms) !== '["xiaohongshu"]') fail("当前调度仅支持小红书");
        const scheduler = runtime.getScheduler();
        if (this.options.accountCadence) useAccountCadence(scheduler, this.options.accountCadence);
        scheduler.start({ platforms: input.platforms! });
        try { await this.options.bitbrowser?.start?.(projectId); }
        catch(error){runtime.dispose();throw error;}
        return runtime.status();
      }
      if (input.recordId) { if (!/^[\w-]+$/.test(input.recordId)) fail("记录编号无效"); await runtime.getScheduler().publishSpecificRecord(input.recordId, { recovery: input.recovery }); }
      else await runtime.getScheduler().manualPublishNow();
      return runtime.status();
    } finally {
      lease.preparing = false;
      lease.manualInFlight = false;
      // 只有租约对应的实例真正idle才释放；stop/running=false本身不够。
      if (this.#publishLease?.token === lease.token) this.#releaseIdleLease();
    }
  }
  async music(projectId: string, action: "categories", accountId: string, input?: JsonObject): Promise<ZhifaMusicItem[]>;
  async music(projectId: string, action: "library", accountId: string, input?: JsonObject): Promise<ZhifaMusicLibrary>;
  async music(projectId: string, action: "validate", accountId: string, input?: JsonObject): Promise<ZhifaMusicValidation>;
  async music(projectId: string, action: "categories" | "library" | "validate", accountId: string, input: JsonObject = {}): Promise<ZhifaMusicItem[] | ZhifaMusicLibrary | ZhifaMusicValidation> {
    const c = await this.#context(projectId); this.#require(c, "yixiaoer"); text(accountId, "抖音账号编号", 200);
    const { accounts } = await this.accounts(projectId);
    if (!accounts.some(a => a.id === accountId && ["douyin", "抖音"].includes(a.platformName))) fail("请选择已连接的抖音账号");
    if (action === "categories") { const categories = await c.runtime.publisher.getMusicCategories(accountId); if (!Array.isArray(categories)) fail("音乐分类返回无效"); return categories; }
    if (action === "library") { const result = await c.runtime.publisher.browseMusicByAccount(accountId, input) as { list?: ZhifaMusicItem[]; nextPage?: unknown }; if (!result || !Array.isArray(result.list)) fail("音乐库返回无效"); return { list: result.list, nextPage: result.nextPage == null ? null : String(result.nextPage) }; }
    const result = await c.runtime.publisher.validateMusicSelection(accountId, input.music) as { valid?: boolean; reason?: unknown; music?: { id?: unknown; text?: unknown } };
    if (typeof result?.valid !== "boolean") fail("音乐校验返回无效");
    return { valid: result.valid, ...(typeof result.reason === "string" ? { reason: result.reason } : {}), ...(result.music?.id && result.music?.text ? { music: { id: String(result.music.id), text: String(result.music.text) } } : {}) };
  }
  async getWorkspaceState(projectId: string): Promise<ZhifaWorkspaceSnapshot> { const c = await this.#context(projectId); return json(path.join(path.dirname(c.dir), "workspace.json"), { revision: 0, state: null }); }
  async saveWorkspaceState(projectId: string, expectedRevision: number, state: ZhifaWorkspaceState): Promise<ZhifaWorkspaceSnapshot> {
    return this.#locked(projectId, async () => {
      const c = await this.#context(projectId); const current = await this.getWorkspaceState(projectId);
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision !== current.revision) fail("工作草稿已在其他窗口更新，请刷新后重试", 409);
      this.#validateWorkspace(c, state);
      const next = { revision: current.revision + 1, state };
      await atomic(path.join(path.dirname(c.dir), "workspace.json"), next); return next;
    });
  }
  #validateWorkspace(c: Context, state: ZhifaWorkspaceState) {
    const allowed = ["schemaVersion", "sourceIds", "activeTopic", "selectedNoteKey", "accounts", "windows", "intervalMin", "startDate", "assignments", "topicOverrides", "noteDrafts"];
    if (!state || state.schemaVersion !== 1 || Object.keys(state).some(k => !allowed.includes(k)) || Buffer.byteLength(JSON.stringify(state)) > 512 * 1024) fail("工作草稿格式或体积不正确");
    if (!Array.isArray(state.sourceIds) || state.sourceIds.length > 50 || state.sourceIds.some(id => !c.sources.some(s => s.sourceId === id))) fail("工作草稿含其他项目的素材目录");
    text(state.activeTopic, "主题", 2000, true); text(state.selectedNoteKey, "选中笔记", 2000, true); text(state.startDate, "起始日期", 20, true);
    if (!Array.isArray(state.accounts) || state.accounts.length > 200 || !Array.isArray(state.windows) || state.windows.length > 10 || !Number.isInteger(state.intervalMin) || state.intervalMin < 1 || state.intervalMin > 1440) fail("工作草稿参数不正确");
    for (const a of state.accounts) { if (Object.keys(a).some(k => !["id", "label", "platform", "storeGroup"].includes(k))) fail("账号字段不正确"); platform(a.platform); text(a.label, "账号", 200); text(a.storeGroup, "店铺组", 200, true); if (a.id !== undefined) text(a.id, "账号编号", 200); }
    for (const w of state.windows) if (Object.keys(w).some(k => !["start", "end"].includes(k)) || !/^\d{2}:\d{2}$/.test(w.start) || !/^\d{2}:\d{2}$/.test(w.end)) fail("时间窗口不正确");
    for (const [key, value] of Object.entries(state.assignments || {})) { text(key, "笔记编号", 2000); if (!value || Object.keys(value).some(k => !["xhs", "dy", "time", "manual"].includes(k)) || typeof value.manual !== "boolean") fail("排期草稿不正确"); text(value.xhs, "小红书账号", 200, true); text(value.dy, "抖音账号", 200, true); text(value.time, "排期时间", 100, true); }
    for (const [key, value] of Object.entries(state.topicOverrides || {})) { text(key, "主题编号", 2000); text(value, "主题覆盖", 2000, true); }
    for (const [key, value] of Object.entries(state.noteDrafts || {})) { text(key, "笔记编号", 2000); if (!value || Object.keys(value).some(k => !["title", "body", "tags", "imageIndexes", "skipped"].includes(k)) || typeof value.skipped !== "boolean" || !Array.isArray(value.tags) || value.tags.some(t => typeof t !== "string" || t.length > 200) || !Array.isArray(value.imageIndexes) || value.imageIndexes.some(i => !Number.isInteger(i) || i < 0)) fail("笔记草稿不正确"); text(value.title, "标题", 1000, true); text(value.body, "正文", 30000, true); }
  }
  async dispose() { this.#disposed = true; if (this.#publishLease) this.#publishLease.stopRequested = true; for (const [id,context] of this.#contexts) {this.options.bitbrowser?.stop?.(id);context.runtime.dispose();} this.#releaseIdleLease(); }
}
