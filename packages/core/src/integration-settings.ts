import type { SettingsStore } from "./settings-store.js";
import type { IntegrationSettings, IntegrationSecretName, RongjingSettings, ZhifaSettings } from "./integration-settings-types.js";

export class IntegrationSettingsError extends Error {}
const defaults: IntegrationSettings = {
  rongjing: { ai: { baseUrl: "https://api.openai.com/v1", model: "gpt-image-2" }, cache: { autoCleanup: false, retentionDays: 30 } },
  zhifa: {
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
  if (key === "isMasterPublisher" && patch !== false) throw new IntegrationSettingsError("发布主机控制尚未接入。");
  return patch;
}
/** Validate even typed input: the general settings endpoint is also an external boundary. */
export function validateIntegrationSettings(value: unknown): IntegrationSettings {
  return merge(structuredClone(defaults), value) as IntegrationSettings;
}
export class IntegrationSettingsService {
  #queue: Promise<unknown> = Promise.resolve();
  constructor(private store: SettingsStore, private vault?: IntegrationKeyVault) {}
  async read(kind: "rongjing"): Promise<RongjingSettings>;
  async read(kind: "zhifa"): Promise<ZhifaSettings>;
  async read(kind: keyof IntegrationSettings): Promise<RongjingSettings | ZhifaSettings> {
    const settings = await this.store.load();
    const values = validateIntegrationSettings(settings.integrations ?? {});
    const secretStorage = await this.vault?.available() ?? false;
    const has = async (name: IntegrationSecretName) => secretStorage ? this.vault!.has(name) : false;
    if (kind === "rongjing") return { ...values.rongjing, ai: { ...values.rongjing.ai, apiKeyConfigured: await has("aiApiKey") }, capabilities: { secretStorage, cacheCleanup: false, backup: false, restore: false, clearData: false, skillInstall: false } };
    return { ...values.zhifa, feishu: { ...values.zhifa.feishu, appSecretConfigured: await has("feishuAppSecret"), appTokenConfigured: await has("feishuAppToken"), tables: { xiaohongshu: { ...values.zhifa.feishu.tables.xiaohongshu, appTokenConfigured: await has("xiaohongshuAppToken") }, douyin: { ...values.zhifa.feishu.tables.douyin, appTokenConfigured: await has("douyinAppToken") } } }, aiWriting: { ...values.zhifa.aiWriting, apiKeyConfigured: await has("aiWritingApiKey") }, capabilities: { secretStorage, publisherControl: false, remoteAccounts: false, musicValidation: false, backup: false, agentInstall: false } };
  }
  async setSecret(kind: keyof IntegrationSettings, input: unknown) {
    const value = object(input);
    if (Object.keys(value).some(k => !["name", "value"].includes(k)) || !isIntegrationSecret(kind, value.name)) invalid();
    if (value.value !== null && (typeof value.value !== "string" || !value.value.trim() || value.value.length > 8192)) invalid();
    if (!this.vault || !await this.vault.available()) throw new IntegrationSettingsError("当前环境未提供安全密钥存储。");
    await this.vault.write(value.name, value.value as string | null);
    return kind === "rongjing" ? this.read("rongjing") : this.read("zhifa");
  }
  update(kind: keyof IntegrationSettings, patch: unknown): Promise<RongjingSettings | ZhifaSettings> {
    const job = this.#queue.then(async () => {
      const settings = await this.store.load();
      const integrations = validateIntegrationSettings(settings.integrations ?? {});
      const next = merge(integrations, { [kind]: patch }) as IntegrationSettings;
      await this.store.save({ ...settings, integrations: next });
      return kind === "rongjing" ? this.read("rongjing") : this.read("zhifa");
    });
    this.#queue = job.catch(() => undefined);
    return job;
  }
}
export interface IntegrationKeyVault { available(): Promise<boolean>; has(name: IntegrationSecretName): Promise<boolean>; write(name: IntegrationSecretName, value: string | null): Promise<void> }
export function isIntegrationSecret(kind: string, name: unknown): name is IntegrationSecretName {
  return typeof name === "string" && (kind === "rongjing" ? name === "aiApiKey" : kind === "zhifa" && ["feishuAppSecret", "feishuAppToken", "xiaohongshuAppToken", "douyinAppToken", "aiWritingApiKey"].includes(name));
}
