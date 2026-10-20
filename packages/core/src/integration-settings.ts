import type { SettingsStore } from "./settings-store.js";
import { createHash } from "node:crypto";
import type { IntegrationConnectionResult, IntegrationSettings, IntegrationSecretName, RongjingSettings, ZhifaSettings } from "./integration-settings-types.js";
import {rongjingPreferencesSHA,type RongjingBackupPreferences} from './rongjing-backup.js';

export class IntegrationSettingsError extends Error {}
const defaults: IntegrationSettings = {
  rongjing: { ai: { baseUrl: "https://api.openai.com/v1", model: "gpt-image-2" }, cache: { autoCleanup: false, retentionDays: 30 } },
  zhifa: {
    yixiaoer: { teamId: "", clientId: "" },
    feishu: { appId: "", tableId: "", wikiUrl: "", tables: { xiaohongshu: { tableId: "" }, douyin: { tableId: "" } } },
    schedule: { periods: [{ startTime: "06:00", endTime: "22:00", intervalMinutes: 30 }], isMasterPublisher: false }, defaultMusic: null,
    aiWriting: { enabled: false, provider: "openai", apiBaseUrl: "", model: "" }
  }
};
function invalid(): never { throw new IntegrationSettingsError("设置字段或取值无效。"); }
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
}
function merge(current: unknown, patch: unknown, key = ""): unknown {
  if (key === "apiKey" || key === "appSecret") throw new IntegrationSettingsError("当前环境未提供此服务的安全密钥存储。");
  if (key === "defaultMusic") {
    if (patch === null) return null;
    const item = object(patch);
    if (Object.keys(item).some(k => !["id", "text"].includes(k)) || typeof item.id !== "string" || typeof item.text !== "string" || item.id.length > 200 || item.text.length > 2000) invalid();
    return { id: item.id, text: item.text };
  }
  if (Array.isArray(current)) {
    if (!Array.isArray(patch) || patch.length > 24) invalid();
    return patch.map(item => {
      const period = object(item);
      if (Object.keys(period).length !== 3 || Object.keys(period).some(k => !["startTime", "endTime", "intervalMinutes"].includes(k))) invalid();
      if (typeof period.startTime !== "string" || typeof period.endTime !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(period.startTime) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(period.endTime) || typeof period.intervalMinutes !== "number" || !Number.isInteger(period.intervalMinutes) || period.intervalMinutes < 1 || period.intervalMinutes > 1440) invalid();
      return { startTime: period.startTime, endTime: period.endTime, intervalMinutes: period.intervalMinutes };
    });
  }
  if (current && typeof current === "object") {
    const result = { ...object(current) }; const input = object(patch);
    for (const field of Object.keys(input)) {
      if (field === "apiKey" || field === "appSecret") throw new IntegrationSettingsError("当前环境未提供此服务的安全密钥存储。");
      if (!Object.hasOwn(result, field)) invalid();
      result[field] = merge(result[field], input[field], field);
    }
    return result;
  }
  if (typeof current !== typeof patch) invalid();
  if (typeof patch === "string") {
    if (patch.length > 4096) invalid();
    if (key === "provider" && !["openai", "anthropic", "gemini"].includes(patch)) invalid();
    if (["baseUrl", "apiBaseUrl", "wikiUrl"].includes(key) && patch) {
      let url: URL; try { url = new URL(patch); } catch { return invalid(); }
      if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) invalid();
    }
  }
  if (key === "retentionDays" && (typeof patch !== "number" || !Number.isInteger(patch) || patch < 1 || patch > 365)) invalid();
  return patch;
}
/** Validate even typed input: the general settings endpoint is also an external boundary. */
export function validateIntegrationSettings(value: unknown): IntegrationSettings {
  return merge(structuredClone(defaults), value) as IntegrationSettings;
}
export class IntegrationSettingsService {
  #queue: Promise<unknown> = Promise.resolve();
  constructor(private store: SettingsStore, private vault?: IntegrationKeyVault, private options: { fetch?: typeof fetch; zhifaRuntime?: boolean; onZhifaPublisherDisabled?: () => void; rongjingCache?: boolean;rongjingManagement?:()=>Promise<{backup:boolean;restore:boolean;cacheStats:boolean;manualCacheCleanup:boolean}> } = {}) {}
  async checkRongjingConnection(): Promise<IntegrationConnectionResult> {
    if (!this.vault?.readRuntime || !await this.vault.available()) return { status: "unconfigured", message: "当前环境无法读取安全凭据，请使用桌面版。" };
    const connection = await createIntegrationRuntimeCredentials(this.store, this.vault).rongjingImage();
    if (!connection.apiKey || !connection.baseUrl || !connection.model) return { status: "unconfigured", message: "请先保存服务地址、模型和 API Key。" };
    const url = new URL(connection.baseUrl); url.pathname = `${url.pathname.replace(/\/$/, "")}/models`; url.search = ""; url.hash = "";
    try {
      const response = await (this.options.fetch ?? fetch)(url, { method: "GET", headers: { Authorization: `Bearer ${connection.apiKey}` }, redirect: "error", signal: AbortSignal.timeout(10000) });
      if (response.status === 401 || response.status === 403) return { status: "error", message: "服务鉴权失败，请检查保存的 API Key 与访问权限。" };
      if (response.status === 404 || response.status === 405) return { status: "unsupported", message: "此服务未提供只读模型查询，无法据此验证连接。" };
      if (!response.ok) return { status: "error", message: "服务暂时不可用，请稍后重试。" };
      const length = response.headers.get("content-length");
      if (length && Number(length) > 1024 * 1024) return { status: "unsupported", message: "模型列表过大，未继续读取。" };
      const reader = response.body?.getReader(); if (!reader) return { status: "unsupported", message: "服务未返回可识别的模型列表。" };
      let bytes = 0; const chunks: Uint8Array[] = [];
      try { for (;;) { const part = await reader.read(); if (part.done) break; bytes += part.value.byteLength; if (bytes > 1024 * 1024) { await reader.cancel(); return { status: "unsupported", message: "模型列表过大，未继续读取。" }; } chunks.push(part.value); } } finally { reader.releaseLock(); }
      const payload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { data?: unknown };
      if (!Array.isArray(payload.data)) return { status: "unsupported", message: "服务未返回可识别的模型列表。" };
      const modelVisible = payload.data.some(item => item && typeof item === "object" && (item as { id?: unknown }).id === connection.model);
      return { status: "connected", modelVisible, message: modelVisible ? "服务鉴权与模型查询通过，尚未生成图片。" : "服务可连接，模型列表未包含当前模型，尚未验证图片生成。" };
    } catch { return { status: "error", message: "连接检查失败，请检查服务地址与网络后重试。" }; }
  }
  async read(kind: "rongjing"): Promise<RongjingSettings>;
  async read(kind: "zhifa"): Promise<ZhifaSettings>;
  async read(kind: keyof IntegrationSettings): Promise<RongjingSettings | ZhifaSettings> {
    const settings = await this.store.load();
    const values = validateIntegrationSettings(settings.integrations ?? {});
    const secretStorage = await this.vault?.available() ?? false;
    const has = async (name: IntegrationSecretName) => secretStorage ? this.vault!.has(name) : false;
    if (kind === "rongjing") {
      const management=await this.options.rongjingManagement?.();
      return { ...values.rongjing, ai: { ...values.rongjing.ai, apiKeyConfigured: await has("aiApiKey") }, capabilities: { secretStorage, cacheCleanup: this.options.rongjingCache === true, backup: management?.backup===true, restore:management?.restore===true,cacheStats:management?.cacheStats===true,manualCacheCleanup:management?.manualCacheCleanup===true, clearData: false, skillInstall: false } };
    }
    return { ...values.zhifa, yixiaoer: { ...values.zhifa.yixiaoer, apiKeyConfigured: await has("yixiaoerApiKey") }, feishu: { ...values.zhifa.feishu, appSecretConfigured: await has("feishuAppSecret"), appTokenConfigured: await has("feishuAppToken"), tables: { xiaohongshu: { ...values.zhifa.feishu.tables.xiaohongshu, appTokenConfigured: await has("xiaohongshuAppToken") }, douyin: { ...values.zhifa.feishu.tables.douyin, appTokenConfigured: await has("douyinAppToken") } } }, aiWriting: { ...values.zhifa.aiWriting, apiKeyConfigured: await has("aiWritingApiKey") }, capabilities: { secretStorage, publisherControl: this.options.zhifaRuntime === true, remoteAccounts: this.options.zhifaRuntime === true, musicValidation: this.options.zhifaRuntime === true, backup: this.options.zhifaRuntime === true, agentInstall: false } };
  }
  async setSecret(kind: keyof IntegrationSettings, input: unknown) {
    const value = object(input);
    if (Object.keys(value).some(k => !["name", "value", "remember"].includes(k)) || !isIntegrationSecret(kind, value.name) || value.remember !== undefined && typeof value.remember !== "boolean") invalid();
    if (value.value !== null && (typeof value.value !== "string" || !value.value.trim() || value.value.length > 8192)) invalid();
    if (!this.vault || !await this.vault.available()) throw new IntegrationSettingsError("当前环境未提供本机凭据存储。");
    await this.vault.write(value.name, value.value as string | null, value.remember as boolean | undefined);
    return kind === "rongjing" ? this.read("rongjing") : this.read("zhifa");
  }
  update(kind: keyof IntegrationSettings, patch: unknown): Promise<RongjingSettings | ZhifaSettings> {
    const job = this.#queue.then(async () => {
      const settings = await this.store.load();
      const integrations = validateIntegrationSettings(settings.integrations ?? {});
      const next = merge(integrations, { [kind]: patch }) as IntegrationSettings;
      await this.store.save({ ...settings, integrations: next });
      if (kind === 'zhifa' && !next.zhifa.schedule.isMasterPublisher) this.options.onZhifaPublisherDisabled?.();
      return kind === "rongjing" ? this.read("rongjing") : this.read("zhifa");
    });
    this.#queue = job.catch(() => undefined);
    return job;
  }
  async readRongjingBackupPreferences():Promise<RongjingBackupPreferences>{
    const value=validateIntegrationSettings((await this.store.load()).integrations??{}).rongjing;
    return {cache:{autoCleanup:value.cache.autoCleanup,retentionDays:value.cache.retentionDays},ai:{model:value.ai.model}};
  }
  async readZhifaBackupSettings() { return validateIntegrationSettings((await this.store.load()).integrations ?? {}).zhifa; }
  applyZhifaBackupSettings(expected: string, value: import("./integration-settings-types.js").ZhifaConfig): Promise<void> {
    const job = this.#queue.then(async () => {
      const settings = await this.store.load(), integrations = validateIntegrationSettings(settings.integrations ?? {});
      if (createHash("sha256").update(JSON.stringify(integrations.zhifa)).digest("hex") !== expected) throw new IntegrationSettingsError("连接设置已变化，请重新预览");
      const next = validateIntegrationSettings({ ...integrations, zhifa: value });
      await this.store.save({ ...settings, integrations: next });
    });
    this.#queue = job.catch(() => undefined); return job;
  }
  applyRongjingBackupPreferences(expectedSha256:string,value:RongjingBackupPreferences):Promise<void>{
    const job=this.#queue.then(async()=>{
      const settings=await this.store.load(),integrations=validateIntegrationSettings(settings.integrations??{});
      const before:RongjingBackupPreferences={cache:integrations.rongjing.cache,ai:{model:integrations.rongjing.ai.model}};
      if(rongjingPreferencesSHA(before)!==expectedSha256)throw new IntegrationSettingsError('偏好设置在预览后发生变化，请重新预览恢复');
      if(!value||Object.keys(value).sort().join(',')!=='ai,cache'||Object.keys(value.ai??{}).join(',')!=='model'||Object.keys(value.cache??{}).sort().join(',')!=='autoCleanup,retentionDays')throw new IntegrationSettingsError('恢复偏好字段无效');
      const next=merge(integrations,{rongjing:{cache:value.cache,ai:{model:value.ai.model}}}) as IntegrationSettings;
      await this.store.save({...settings,integrations:next});
    });
    this.#queue=job.catch(()=>undefined);return job;
  }
}
export type IntegrationRuntimePurpose = "rongjingImage" | "zhifaFeishu" | "zhifaWriting" | "zhifaYixiaoer";
export interface IntegrationRuntimeSecrets {
  rongjingImage: { apiKey: string | null };
  zhifaFeishu: { appSecret: string | null; appToken: string | null; xiaohongshuAppToken: string | null; douyinAppToken: string | null };
  zhifaWriting: { apiKey: string | null };
  zhifaYixiaoer: { apiKey: string | null };
}
/** Host-to-service only. This interface must not be exposed through HTTP or preload. */
export interface IntegrationKeyVault { available(): Promise<boolean>; has(name: IntegrationSecretName): Promise<boolean>; write(name: IntegrationSecretName, value: string | null, remember?: boolean): Promise<void>; readRuntime?<P extends IntegrationRuntimePurpose>(purpose: P): Promise<IntegrationRuntimeSecrets[P]> }
export interface IntegrationRuntimeCredentials {
  rongjingImage(): Promise<IntegrationSettings["rongjing"]["ai"] & { apiKey: string | null }>;
  zhifaFeishu(): Promise<IntegrationSettings["zhifa"]["feishu"] & { appSecret: string | null; appToken: string | null; tables: { xiaohongshu: { tableId: string; appToken: string | null }; douyin: { tableId: string; appToken: string | null } } }>;
  zhifaWriting(): Promise<IntegrationSettings["zhifa"]["aiWriting"] & { apiKey: string | null }>;
  zhifaYixiaoer(): Promise<IntegrationSettings["zhifa"]["yixiaoer"] & { apiKey: string | null }>;
}
export function createIntegrationRuntimeCredentials(store: SettingsStore, vault?: IntegrationKeyVault): IntegrationRuntimeCredentials {
  const config = async () => validateIntegrationSettings((await store.load()).integrations ?? {});
  const read = async <P extends IntegrationRuntimePurpose>(purpose: P): Promise<IntegrationRuntimeSecrets[P]> => {
    try {
      if (!vault || !await vault.available()) {
        const empty: IntegrationRuntimeSecrets = { rongjingImage: { apiKey: null }, zhifaFeishu: { appSecret: null, appToken: null, xiaohongshuAppToken: null, douyinAppToken: null }, zhifaWriting: { apiKey: null }, zhifaYixiaoer: { apiKey: null } };
        return empty[purpose];
      }
      if (!vault.readRuntime) throw new Error("运行时凭据通道缺失。");
      return await vault.readRuntime(purpose);
    } catch { throw new IntegrationSettingsError("安全凭据读取失败，请检查连接设置与系统安全存储。"); }
  };
  return {
    rongjingImage: async () => ({ ...(await config()).rongjing.ai, ...await read("rongjingImage") }),
    zhifaWriting: async () => ({ ...(await config()).zhifa.aiWriting, ...await read("zhifaWriting") }),
    zhifaYixiaoer: async () => ({ ...(await config()).zhifa.yixiaoer, ...await read("zhifaYixiaoer") }),
    zhifaFeishu: async () => {
      const fields = (await config()).zhifa.feishu; const secrets = await read("zhifaFeishu");
      return { ...fields, appSecret: secrets.appSecret, appToken: secrets.appToken, tables: { xiaohongshu: { ...fields.tables.xiaohongshu, appToken: secrets.xiaohongshuAppToken }, douyin: { ...fields.tables.douyin, appToken: secrets.douyinAppToken } } };
    }
  };
}
export function isIntegrationSecret(kind: string, name: unknown): name is IntegrationSecretName {
  return typeof name === "string" && (kind === "rongjing" ? name === "aiApiKey" : kind === "zhifa" && ["feishuAppSecret", "feishuAppToken", "xiaohongshuAppToken", "douyinAppToken", "aiWritingApiKey", "yixiaoerApiKey"].includes(name));
}
