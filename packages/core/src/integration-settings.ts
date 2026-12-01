import type { SettingsStore } from "./settings-store.js";
import { createHash } from "node:crypto";
import type { IntegrationConnectionResult, IntegrationSettings, IntegrationSecretName, RongjingSettings, ZhifaSettings, ProductConfig, ProductSettings } from "./integration-settings-types.js";
import {rongjingPreferencesSHA,type RongjingBackupPreferences} from './rongjing-backup.js';
import { allowedSettingsView, normalizeAssistedSettingsPatch, settingsAssistanceHash, type AssistedSettingsTarget } from './settings-assistance-schema.js';

export class IntegrationSettingsError extends Error {}
const productDefaults: ProductConfig = {
  mcp: { url: "https://mcp-pan.baidu.com/sse" }, upload: { clientId: "" },
  qianfan: { bitBrowserUrl: "", windowId: "", shopName: "" },
  feishu: { appId: "", appToken: "", productTableId: "", skuTableId: "" }
};
const defaults: IntegrationSettings = {
  products: productDefaults,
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
  if (key === "products") return productConfig(patch, current as ProductConfig);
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
  async read(kind: "rongjing" | "zhifa"): Promise<RongjingSettings | ZhifaSettings> {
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
  async setSecret(kind: "rongjing" | "zhifa", input: unknown) {
    const value = object(input);
    if (Object.keys(value).some(k => !["name", "value", "remember"].includes(k)) || !isIntegrationSecret(kind, value.name) || value.remember !== undefined && typeof value.remember !== "boolean") invalid();
    if (value.value !== null && (typeof value.value !== "string" || !value.value.trim() || value.value.length > 8192)) invalid();
    if (!this.vault || !await this.vault.available()) throw new IntegrationSettingsError("当前环境未提供本机凭据存储。");
    await this.vault.write(value.name, value.value as string | null, value.remember as boolean | undefined);
    return kind === "rongjing" ? this.read("rongjing") : this.read("zhifa");
  }
  update(kind: "rongjing" | "zhifa", patch: unknown): Promise<RongjingSettings | ZhifaSettings> {
    const job = this.#queue.then(async () => {
      const saved = await this.store.update(settings => {
      const integrations = validateIntegrationSettings(settings.integrations ?? {});
      const next = merge(integrations, { [kind]: patch }) as IntegrationSettings;
      return { ...settings, integrations: next };
      });
      if (kind === 'zhifa' && !saved.integrations!.zhifa.schedule.isMasterPublisher) this.options.onZhifaPublisherDisabled?.();
      return kind === "rongjing" ? this.read("rongjing") : this.read("zhifa");
    });
    this.#queue = job.catch(() => undefined);
    return job;
  }
  async readRongjingBackupPreferences():Promise<RongjingBackupPreferences>{
    const value=validateIntegrationSettings((await this.store.load()).integrations??{}).rongjing;
    return {cache:{autoCleanup:value.cache.autoCleanup,retentionDays:value.cache.retentionDays},ai:{model:value.ai.model}};
  }
  /** Local user confirmation only; shares the ordinary settings queue and never accesses credentials. */
  applyAssisted(kind: AssistedSettingsTarget, patch: unknown, expectedBaseHash: string): Promise<Record<string, unknown>> {
    const job = this.#queue.then(async () => {
      const normalized = normalizeAssistedSettingsPatch(kind, patch);
      const saved = await this.store.update(settings => {
      const integrations = validateIntegrationSettings(settings.integrations ?? {});
      if (settingsAssistanceHash(allowedSettingsView(kind, integrations[kind])) !== expectedBaseHash) throw new IntegrationSettingsError('设置已变化，请重新生成建议并确认');
      const next = validateIntegrationSettings(merge(integrations, { [kind]: normalized }));
      return { ...settings, integrations: next };
      });
      return allowedSettingsView(kind, saved.integrations![kind]);
    });
    this.#queue = job.catch(() => undefined);
    return job;
  }
  async readZhifaBackupSettings() { return validateIntegrationSettings((await this.store.load()).integrations ?? {}).zhifa; }
  applyZhifaBackupSettings(expected: string, value: import("./integration-settings-types.js").ZhifaConfig): Promise<void> {
    const job = this.#queue.then(async () => {
      await this.store.update(settings => {
      const integrations = validateIntegrationSettings(settings.integrations ?? {});
      if (createHash("sha256").update(JSON.stringify(integrations.zhifa)).digest("hex") !== expected) throw new IntegrationSettingsError("连接设置已变化，请重新预览");
      const next = validateIntegrationSettings({ ...integrations, zhifa: value });
      return { ...settings, integrations: next };
      });
    });
    this.#queue = job.catch(() => undefined); return job;
  }
  applyRongjingBackupPreferences(expectedSha256:string,value:RongjingBackupPreferences):Promise<void>{
    const job=this.#queue.then(async()=>{
      await this.store.update(settings=>{
      const integrations=validateIntegrationSettings(settings.integrations??{});
      const before:RongjingBackupPreferences={cache:integrations.rongjing.cache,ai:{model:integrations.rongjing.ai.model}};
      if(rongjingPreferencesSHA(before)!==expectedSha256)throw new IntegrationSettingsError('偏好设置在预览后发生变化，请重新预览恢复');
      if(!value||Object.keys(value).sort().join(',')!=='ai,cache'||Object.keys(value.ai??{}).join(',')!=='model'||Object.keys(value.cache??{}).sort().join(',')!=='autoCleanup,retentionDays')throw new IntegrationSettingsError('恢复偏好字段无效');
      const next=merge(integrations,{rongjing:{cache:value.cache,ai:{model:value.ai.model}}}) as IntegrationSettings;
      return {...settings,integrations:next};
      });
    });
    this.#queue=job.catch(()=>undefined);return job;
  }
}
export type IntegrationRuntimePurpose = "rongjingImage" | "zhifaFeishu" | "zhifaWriting" | "zhifaYixiaoer" | "product";
export interface IntegrationRuntimeSecrets {
  product: { mcpToken: string | null; baiduAccessToken: string | null; feishuAppSecret: string | null };
  rongjingImage: { apiKey: string | null };
  zhifaFeishu: { appSecret: string | null; appToken: string | null; xiaohongshuAppToken: string | null; douyinAppToken: string | null };
  zhifaWriting: { apiKey: string | null };
  zhifaYixiaoer: { apiKey: string | null };
}
/** Host-to-service only. This interface must not be exposed through HTTP or preload. */
export interface IntegrationKeyVault { available(purpose?: IntegrationRuntimePurpose): Promise<boolean>; has(name: IntegrationSecretName): Promise<boolean>; write(name: IntegrationSecretName, value: string | null, remember?: boolean): Promise<void>; readRuntime?<P extends IntegrationRuntimePurpose>(purpose: P): Promise<IntegrationRuntimeSecrets[P]> }
export interface IntegrationRuntimeCredentials {
  product(): Promise<IntegrationRuntimeSecrets["product"]>;
  rongjingImage(): Promise<IntegrationSettings["rongjing"]["ai"] & { apiKey: string | null }>;
  zhifaFeishu(): Promise<IntegrationSettings["zhifa"]["feishu"] & { appSecret: string | null; appToken: string | null; tables: { xiaohongshu: { tableId: string; appToken: string | null }; douyin: { tableId: string; appToken: string | null } } }>;
  zhifaWriting(): Promise<IntegrationSettings["zhifa"]["aiWriting"] & { apiKey: string | null }>;
  zhifaYixiaoer(): Promise<IntegrationSettings["zhifa"]["yixiaoer"] & { apiKey: string | null }>;
}
export function createIntegrationRuntimeCredentials(store: SettingsStore, vault?: IntegrationKeyVault): IntegrationRuntimeCredentials {
  const config = async () => validateIntegrationSettings((await store.load()).integrations ?? {});
  const read = async <P extends IntegrationRuntimePurpose>(purpose: P): Promise<IntegrationRuntimeSecrets[P]> => {
    try {
      if (!vault || !await vault.available(purpose)) {
        const empty: IntegrationRuntimeSecrets = { product: { mcpToken: null, baiduAccessToken: null, feishuAppSecret: null }, rongjingImage: { apiKey: null }, zhifaFeishu: { appSecret: null, appToken: null, xiaohongshuAppToken: null, douyinAppToken: null }, zhifaWriting: { apiKey: null }, zhifaYixiaoer: { apiKey: null } };
        return empty[purpose];
      }
      if (!vault.readRuntime) throw new Error("运行时凭据通道缺失。");
      return await vault.readRuntime(purpose);
    } catch { throw new IntegrationSettingsError("安全凭据读取失败，请检查连接设置与系统安全存储。"); }
  };
  return {
    product: () => read("product"),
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

function productConfig(patch: unknown, current = productDefaults): ProductConfig {
  const next = structuredClone(current), input = object(patch);
  for (const [group, fields] of Object.entries(input)) {
    if (!Object.hasOwn(productDefaults, group)) invalid();
    const values = object(fields), target = next[group as keyof ProductConfig] as Record<string, string>;
    for (const [key, value] of Object.entries(values)) {
      if (!Object.hasOwn(target, key) || typeof value !== "string" || value.length > 2048 || /[\u0000-\u001f]|Bearer\s|access_token=|client_secret=/i.test(value)) invalid();
      if (["url", "bitBrowserUrl"].includes(key) && value) {
        let url: URL; try { url = new URL(value); } catch { return invalid(); }
        if (url.username || url.password || url.search || url.hash || !["https:", "http:"].includes(url.protocol)) invalid();
        if (key === "url" && (url.origin !== "https://mcp-pan.baidu.com" || url.pathname !== "/sse")) invalid();
        if (key === "bitBrowserUrl" && !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) invalid();
      } else if (key !== "url" && key !== "bitBrowserUrl" && (value.length > 256 || /:\/\/|sk-[A-Za-z0-9]{16}/.test(value))) invalid();
      target[key] = value;
    }
  }
  return next;
}

const productSlots = { mcpToken: "productMcpToken", baiduAccessToken: "productBaiduAccessToken", feishuAppSecret: "productFeishuAppSecret" } as const;
const productTools = ["user_info", "get_quota", "file_list", "file_meta", "file_keyword_search", "file_sharelink_set"] as const;
const productDiagnosticStages = ["settings", "credentials", "sse", "initialize", "initialized", "tools_list", "schema", "tool_call", "payload", "privacy", "account"] as const;
type ProductDiagnosticStage = typeof productDiagnosticStages[number];
type ProductDiagnostic = { stage: ProductDiagnosticStage; httpStatus?: number; apiCode?: number; networkCode?: string };
function productDiagnostic(error: unknown, fallback: ProductDiagnosticStage): ProductDiagnostic {
  const candidate = error && typeof error === "object" ? (error as { productDiagnostic?: unknown }).productDiagnostic : undefined;
  const raw = candidate && typeof candidate === "object" ? candidate as Record<string, unknown> : {};
  const stage = productDiagnosticStages.includes(raw.stage as ProductDiagnosticStage) ? raw.stage as ProductDiagnosticStage : fallback;
  const result: ProductDiagnostic = { stage };
  if (typeof raw.httpStatus === "number" && Number.isInteger(raw.httpStatus) && raw.httpStatus >= 100 && raw.httpStatus <= 599) result.httpStatus = raw.httpStatus;
  if (typeof raw.apiCode === "number" && Number.isSafeInteger(raw.apiCode)) result.apiCode = raw.apiCode;
  const cause = error && typeof error === "object" ? (error as { cause?: { code?: unknown } }).cause : undefined;
  const code = raw.networkCode ?? cause?.code;
  if (["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "CERT_HAS_EXPIRED", "UNABLE_TO_VERIFY_LEAF_SIGNATURE"].includes(String(code))) result.networkCode = String(code);
  return result;
}
function productFailure(unknownWrite = false, diagnostic?: ProductDiagnostic) {
  return Object.assign(new IntegrationSettingsError(unknownWrite ? "分享结果尚未确认，请先核对，勿重复创建。" : "连接或响应未通过核验，请检查已保存的设置与授权。"), Object.assign(unknownWrite ? { metadata: { status: "unknown", retryable: false } } : {}, diagnostic ? { productDiagnostic: diagnostic } : {}));
}
async function productHttpFailure(response: Response, stage: ProductDiagnosticStage) {
  const diagnostic: ProductDiagnostic = { stage, httpStatus: response.status };
  const reader = response.body?.getReader();
  if (reader) {
    try {
      let length = 0; const chunks: Uint8Array[] = [];
      for (;;) { const part = await reader.read(); if (part.done) break; length += part.value.byteLength; if (length > 65536) break; chunks.push(part.value); }
      if (length <= 65536) {
        const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (payload && typeof payload === "object" && !Array.isArray(payload)) {
          const code = [payload.errno, payload.error_code, payload.code].find(value => typeof value === "number" && Number.isSafeInteger(value) && value !== 0);
          if (typeof code === "number") diagnostic.apiCode = code;
        }
      }
    } catch {} finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  }
  return productFailure(false, diagnostic);
}
async function boundedJson(response: Response): Promise<Record<string, unknown>> {
  if (!response.ok || !response.body) throw productFailure();
  const reader = response.body.getReader(); let bytes = 0; const chunks: Uint8Array[] = [];
  try { for (;;) { const part = await reader.read(); if (part.done) break; bytes += part.value.length; if (bytes > 1024 * 1024) throw productFailure(); chunks.push(part.value); } }
  finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  return object(JSON.parse(Buffer.concat(chunks).toString("utf8")));
}
/** Deliberately limited JSON-schema subset. Unsupported constraints fail closed. */
function productSchema(schema: unknown, value: unknown, depth = 0): void {
  if (depth > 12) invalid(); const s = object(schema);
  const known = ["type", "properties", "required", "additionalProperties", "items", "enum", "description", "title", "default", "minimum", "maximum", "minLength", "maxLength", "minItems", "maxItems", "anyOf", "oneOf", "const"];
  if (Object.keys(s).some(key => !known.includes(key))) invalid();
  if (s.anyOf || s.oneOf) {
    const variants = s.anyOf ?? s.oneOf; if (!Array.isArray(variants) || variants.length > 16) invalid();
    let matches = 0; for (const variant of variants) { try { productSchema(variant, value, depth + 1); matches++; } catch {} }
    if (!matches || s.oneOf && matches !== 1) invalid();
  }
  if (s.enum !== undefined && (!Array.isArray(s.enum) || !s.enum.some(item => JSON.stringify(item) === JSON.stringify(value)))) invalid();
  if (Object.hasOwn(s, "const") && JSON.stringify(s.const) !== JSON.stringify(value)) invalid();
  if (s.type === "object" || s.properties) {
    const input = object(value), properties = object(s.properties ?? {});
    if (Array.isArray(s.required) && s.required.some(key => typeof key !== "string" || !Object.hasOwn(input, key))) invalid();
    for (const [key, field] of Object.entries(input)) {
      if (["__proto__", "constructor", "prototype"].includes(key)) invalid();
      if (Object.hasOwn(properties, key)) productSchema(properties[key], field, depth + 1);
      else if (s.additionalProperties === false || s.additionalProperties === undefined) invalid();
      else if (typeof s.additionalProperties === "object") productSchema(s.additionalProperties, field, depth + 1);
    }
  } else if (s.type === "array") {
    if (!Array.isArray(value) || value.length > 1000 || typeof s.minItems === "number" && value.length < s.minItems || typeof s.maxItems === "number" && value.length > s.maxItems) invalid();
    if (s.items) for (const item of value) productSchema(s.items, item, depth + 1);
  } else if (s.type === "string") {
    if (typeof value !== "string" || value.length > 8192 || typeof s.minLength === "number" && value.length < s.minLength || typeof s.maxLength === "number" && value.length > s.maxLength) invalid();
  } else if (s.type === "number" || s.type === "integer") {
    if (typeof value !== "number" || !Number.isFinite(value) || s.type === "integer" && !Number.isInteger(value) || typeof s.minimum === "number" && value < s.minimum || typeof s.maximum === "number" && value > s.maximum) invalid();
  } else if (s.type === "boolean" ? typeof value !== "boolean" : s.type === "null" ? value !== null : s.type !== undefined) invalid();
}

/** One bounded SSE session per call; write requests are never retried. */
async function productSseCall(endpoint: string, token: string, tool: string, args: Record<string, unknown>, send: typeof fetch): Promise<Record<string, unknown>> {
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 20000);
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let messageUrl: URL | undefined, nextId = 0, stopped = false;
  let stage: ProductDiagnosticStage = "sse", httpStatus: number | undefined;
  let endpointResolve!: () => void, endpointReject!: (reason: unknown) => void;
  const ready = new Promise<void>((resolve, reject) => { endpointResolve = resolve; endpointReject = reject; });
  void ready.catch(() => {});
  const pending = new Map<number, { resolve: (value: Record<string, unknown>) => void; reject: (reason: unknown) => void }>();
  const fail = () => { const error = productFailure(false, { stage, httpStatus }); endpointReject(error); for (const value of pending.values()) value.reject(error); pending.clear(); };
  controller.signal.addEventListener("abort", fail, { once: true });
  let pump: Promise<void> | undefined;
  try {
    const url = new URL(endpoint); url.searchParams.set("access_token", token);
    const response = await send(url, { method: "GET", headers: { Accept: "text/event-stream" }, redirect: "error", signal: controller.signal });
    httpStatus = response.status;
    if (!response.ok) throw await productHttpFailure(response, stage);
    if (!response.headers.get("content-type")?.includes("text/event-stream") || !response.body) throw productFailure(false, { stage, httpStatus });
    reader = response.body.getReader();
    pump = (async () => {
      const decoder = new TextDecoder(); let buffer = "", bytes = 0;
      try {
        while (!stopped) {
          const part = await reader!.read(); if (part.done) break;
          bytes += part.value.length; if (bytes > 2 * 1024 * 1024) throw productFailure();
          buffer = (buffer + decoder.decode(part.value, { stream: true })).replace(/\r\n/g, "\n");
          let split: number;
          while ((split = buffer.indexOf("\n\n")) >= 0) {
            const frame = buffer.slice(0, split); buffer = buffer.slice(split + 2);
            const lines = frame.split("\n"), event = lines.find(line => line.startsWith("event:"))?.slice(6).trim();
            const data = lines.filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
            if (event === "endpoint") {
              if (messageUrl || !data) throw productFailure();
              const target = new URL(data, endpoint);
              if (target.origin !== new URL(endpoint).origin || target.username || target.password || target.hash || target.searchParams.has("access_token") && target.searchParams.get("access_token") !== token) throw productFailure();
              messageUrl = target; endpointResolve();
            } else if ((!event || event === "message") && data) {
              const message = object(JSON.parse(data));
              if (message.jsonrpc !== "2.0") throw productFailure();
              if (message.id === undefined && typeof message.method === "string") continue;
              if (typeof message.id !== "number" || !pending.has(message.id)) throw productFailure();
              const call = pending.get(message.id)!; pending.delete(message.id);
              if (message.error || !message.result || typeof message.result !== "object") {
                const apiCode = message.error && typeof message.error === "object" ? (message.error as { code?: unknown }).code : undefined;
                call.reject(productFailure(false, { stage, httpStatus, ...(typeof apiCode === "number" && Number.isSafeInteger(apiCode) ? { apiCode } : {}) }));
              } else call.resolve(object(message.result));
            }
          }
          if (buffer.length > 1024 * 1024) throw productFailure();
        }
        if (!stopped) fail();
      } catch { if (!stopped) fail(); }
    })();
    await ready;
    async function rpc(method: string, params: unknown, notification = false) {
      stage = method === "initialize" ? "initialize" : method === "notifications/initialized" ? "initialized" : method === "tools/list" ? "tools_list" : "tool_call";
      const id = ++nextId;
      let waiting: Promise<Record<string, unknown>> | undefined;
      if (!notification) { waiting = new Promise((resolve, reject) => pending.set(id, { resolve, reject })); void waiting.catch(() => {}); }
      const posted = await send(messageUrl!, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", ...(notification ? {} : { id }), method, params }), redirect: "error", signal: controller.signal });
      httpStatus = posted.status;
      if (!posted.ok) throw await productHttpFailure(posted, stage);
      await posted.body?.cancel();
      return waiting ? await waiting : {};
    }
    const initialized = await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "workbench-products", version: "1" } });
    if (typeof initialized.protocolVersion !== "string" || !initialized.capabilities || !initialized.serverInfo) throw productFailure();
    await rpc("notifications/initialized", {}, true);
    let schema: unknown, cursor: unknown; const names = new Set<string>();
    for (let page = 0; page < 20; page++) {
      const listed = await rpc("tools/list", cursor ? { cursor } : {});
      if (!Array.isArray(listed.tools)) throw productFailure();
      for (const item of listed.tools) { const definition = object(item); if (typeof definition.name !== "string" || names.has(definition.name)) throw productFailure(); names.add(definition.name); if (definition.name === tool) schema = definition.inputSchema; }
      cursor = listed.nextCursor; if (!cursor) break; if (typeof cursor !== "string" || page === 19) throw productFailure();
    }
    if (!schema) throw productFailure(false, { stage: "tools_list", httpStatus });
    stage = "schema"; productSchema(schema, args);
    const result = await rpc("tools/call", { name: tool, arguments: args });
    if (result.isError === true) {
      let detail = result.structuredContent;
      if (!detail && Array.isArray(result.content)) {
        const texts = result.content.filter(item => item && typeof item === "object" && item.type === "text" && typeof item.text === "string");
        if (texts.length === 1 && texts[0].text.length <= 65536) { try { detail = JSON.parse(texts[0].text); } catch {} }
      }
      const fields = detail && typeof detail === "object" && !Array.isArray(detail) ? detail as Record<string, unknown> : {};
      const codes = [fields.errno, fields.error_code, fields.code];
      const apiCode = codes.find(code => typeof code === "number" && Number.isSafeInteger(code) && code !== 0);
      throw productFailure(false, { stage, httpStatus, ...(typeof apiCode === "number" ? { apiCode } : {}) });
    }
    stage = "payload";
    let payload = result.structuredContent;
    if (!payload) {
      if (!Array.isArray(result.content)) throw productFailure();
      const texts = result.content.filter(item => item && typeof item === "object" && item.type === "text" && typeof item.text === "string");
      if (texts.length !== 1) throw productFailure(); payload = JSON.parse(texts[0].text);
    }
    const value = object(payload);
    if (value.success === false || ["errno", "error_code"].some(key => Object.hasOwn(value, key) && value[key] !== 0)) {
      const apiCode = [value.errno, value.error_code].find(code => typeof code === "number" && Number.isSafeInteger(code) && code !== 0);
      throw productFailure(false, { stage, httpStatus, ...(typeof apiCode === "number" ? { apiCode } : {}) });
    }
    return value;
  } catch (error) {
    throw productFailure(false, { httpStatus, ...productDiagnostic(error, stage) });
  } finally { stopped = true; clearTimeout(timer); controller.abort(); await reader?.cancel().catch(() => {}); await pump; reader?.releaseLock(); }
}

/** Host-only adapter. Runtime hooks and returned tokens must never be HTTP endpoints. */
export function createProductSettingsAdapter(store: SettingsStore, vault?: IntegrationKeyVault, options: { fetch?: typeof fetch } = {}) {
  const send = options.fetch ?? fetch;
  let queue: Promise<unknown> = Promise.resolve();
  const config = async () => validateIntegrationSettings((await store.load()).integrations ?? {}).products!;
  const runtime = () => createIntegrationRuntimeCredentials(store, vault).product();
  const adapter = {
    async read(): Promise<ProductSettings> {
      try { const value = await config(), available = await vault?.available("product") ?? false;
        return { ...value, mcp: { ...value.mcp, tokenConfigured: available ? await vault!.has("productMcpToken") : false }, upload: { ...value.upload, accessTokenConfigured: available ? await vault!.has("productBaiduAccessToken") : false }, capabilities: { secretStorage: available } };
      } catch { throw productFailure(); }
    },
    update(patch: unknown): Promise<ProductSettings> {
      const job = queue.then(async () => {
        await store.update(async current => {
        const integrations = validateIntegrationSettings(current.integrations ?? {});
        const products = productConfig(patch, integrations.products!);
        // Public fields must not become an alternate path for any already configured secret.
        if (vault?.readRuntime && await vault.available("product")) { const secrets = await runtime(); const publicJson = JSON.stringify(products); if (Object.values(secrets).some(value => value && publicJson.includes(value))) invalid(); }
        return { ...current, integrations: { ...integrations, products } };
        }); return adapter.read();
      }); queue = job.catch(() => {}); return job.catch(() => { throw new IntegrationSettingsError("商品设置字段或取值无效，未保存。 ".trim()); });
    },
    async setSecret(input: unknown, value?: unknown): Promise<ProductSettings> {
      try {
        const item = typeof input === "string" ? { name: input, value } : object(input);
        if (Object.keys(item).some(key => !["name", "value"].includes(key)) || typeof item.name !== "string" || !Object.hasOwn(productSlots, item.name)) invalid();
        if (item.value !== null && (typeof item.value !== "string" || !item.value.trim() || item.value.length > 8192 || /\s|:\/\//.test(item.value))) invalid();
        if (!vault || !await vault.available("product")) throw productFailure();
        await vault.write(productSlots[item.name as keyof typeof productSlots], item.value as string | null); return await adapter.read();
      } catch { throw new IntegrationSettingsError("凭据未保存，请检查格式与本机安全存储。"); }
    },
    async readAccessToken(): Promise<string | null> { return (await runtime()).baiduAccessToken; },
    /** Host only: a directory batch uses the same official account as its readback. */
    async readOfficialUploadToken(): Promise<string | null> { return (await runtime()).mcpToken; },
    async directoryUploadCall(tool: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
      if (!['user_info', 'file_list', 'make_dir'].includes(tool)) throw productFailure();
      try {
        const token = (await runtime()).mcpToken;
        if (!token || JSON.stringify(args).length > 65536) throw productFailure();
        const value = await productSseCall((await config()).mcp.url, token, tool, args, send);
        const privateValues = Object.values(await runtime()).filter((item): item is string => !!item);
        if (privateValues.some(secret => JSON.stringify(value).includes(secret))) throw productFailure();
        return value;
      } catch { throw productFailure(tool === 'make_dir'); }
    },
    async mcpCall(tool: string, args: unknown): Promise<Record<string, unknown>> {
      const share = tool === "file_sharelink_set";
      let stage: ProductDiagnosticStage = "settings";
      try {
        if (!productTools.some(name => name === tool)) invalid();
        const argumentsObject = object(args);
        if (JSON.stringify(argumentsObject).length > 65536) invalid();
        stage = "credentials";
        const token = (await runtime()).mcpToken; if (!token) throw productFailure();
        const value = await productSseCall((await config()).mcp.url, token, tool, argumentsObject, send);
        stage = "privacy";
        const privateValues = Object.values(await runtime()).filter((item): item is string => !!item);
        if (privateValues.some(secret => JSON.stringify(value).includes(secret))) throw productFailure();
        return value;
      } catch (error) { throw productFailure(share, productDiagnostic(error, stage)); }
    },
    async check(target: unknown): Promise<IntegrationConnectionResult> {
      let stage: ProductDiagnosticStage = "settings";
      if (!["mcp", "upload", "qianfan"].includes(String(target))) throw new IntegrationSettingsError("连接检查目标无效。");
      try {
        const value = await config();
        if (target === "mcp") {
          stage = "credentials";
          if (!(await runtime()).mcpToken) return { status: "unconfigured", message: "请先保存百度网盘资料连接凭据。" };
          const user = await adapter.mcpCall("user_info", {}), data = user.data && typeof user.data === "object" ? object(user.data) : user;
          stage = "account";
          if (![data.uk, data.baidu_name, data.netdisk_name].some(item => typeof item === "string" && item.length > 0 || typeof item === "number" && Number.isFinite(item))) throw productFailure();
          return { status: "connected", message: "资料连接与账号查询通过。" };
        }
        if (target === "upload") {
          const token = await adapter.readAccessToken(); if (!token) return { status: "unconfigured", message: "请先保存独立的百度网盘上传凭据。" };
          const url = new URL("https://pan.baidu.com/rest/2.0/xpan/nas"); url.searchParams.set("method", "uinfo"); url.searchParams.set("access_token", token);
          const response = await boundedJson(await send(url, { method: "GET", redirect: "error", signal: AbortSignal.timeout(10000) }));
          if (response.errno !== 0 || ![response.uk, response.baidu_name, response.netdisk_name].some(item => typeof item === "string" && item.length > 0 || typeof item === "number" && Number.isFinite(item))) throw productFailure();
          return { status: "connected", message: "上传凭据的只读账号查询通过，尚未上传文件。" };
        }
        if (!value.qianfan.bitBrowserUrl) return { status: "unconfigured", message: "请先保存本机浏览器连接地址。" };
        const url = new URL(value.qianfan.bitBrowserUrl); url.pathname = "/health";
        const response = await boundedJson(await send(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}", redirect: "error", signal: AbortSignal.timeout(10000) }));
        if (response.success !== true) throw productFailure();
        return { status: "connected", message: "仅验证本机浏览器服务连接，尚未核对窗口、店铺身份或登录状态。" };
      } catch (error) {
        if (target === "mcp") return { status: "error", message: "网盘连接检查未通过；诊断：" + JSON.stringify(productDiagnostic(error, stage)) };
        return { status: "error", message: "连接检查未通过，请检查已保存的设置、授权与服务状态。" };
      }
    }
  };
  return adapter;
}
