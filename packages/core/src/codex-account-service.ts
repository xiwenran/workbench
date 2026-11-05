import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { CodexConversationClient } from './codex-conversation-client.js';
import type { ConversationEvent } from './conversation-types.js';
import { CodexAuthArchive, accountTypeForMode, modeForAccountType, readAuthFile, writeAuthFile } from './codex-auth-archive.js';
import type { CodexAccountStatus, CodexModelOption, CodexModelPreference, CodexRateLimitBucket, CodexRateLimitWindow } from './codex-account-types.js';
export type { CodexAccountStatus, CodexModelOption, CodexModelPreference, CodexRateLimitBucket } from './codex-account-types.js';
const numberOrNull = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) ? value : null;
const quotaUnavailable='额度暂时无法读取，可继续使用已读取的模型配置。';
function windowDto(raw: unknown): CodexRateLimitWindow | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  return { usedPercent: numberOrNull(r.usedPercent), windowDurationMins: numberOrNull(r.windowDurationMins), resetsAt: numberOrNull(r.resetsAt) };
}
function bucket(raw: unknown, id: string): CodexRateLimitBucket {
  const r = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  return { limitId: id, limitName: typeof r.limitName === 'string' ? r.limitName : null, primary: windowDto(r.primary), secondary: windowDto(r.secondary) };
}
export class CodexAccountService {
  #status: CodexAccountStatus = { engine: { managed: true, available: false, source: 'bundled', runtimeVersion: null, platform: null, arch: null }, state: 'disconnected', account: null, requiresOpenaiAuth: null, models: [], preference: null, rateLimits: [], retainedLogins: [], imageGeneration: 'unverified' };
  #authArchive: CodexAuthArchive;
  #pending?: { loginId: string; nonce: string; generation: number };
  #generation = 0;
  #startingLogin?: { nonce: string; generation: number; completed?: { loginId: string; success: boolean } };
  #loginQueue: Promise<unknown> = Promise.resolve();
  #listeners = new Set<(status: CodexAccountStatus) => void>();
  #preferencePath: string;
  #preferenceLoaded = false;
  #eventHandler = (event: ConversationEvent) => { void this.#event(event).catch(() => { this.#status.error = '账户状态刷新失败，请重试'; this.#publish(); }); };
  #disconnectHandler = () => {
    this.#generation++; this.#pending = undefined; this.#startingLogin = undefined;
    this.#status = { ...this.#status, state: 'disconnected', account: null, models: [], rateLimits: [], requiresOpenaiAuth: null };
    this.#publish();
  };
  constructor(readonly client: CodexConversationClient, appDataDir: string, readonly options: {
    getImageCapability?: () => 'unverified' | 'supported' | 'unsupported';
  } = {}) {
    if (client.runtime) this.#status.engine = { managed: true, available: true, source: 'bundled', runtimeVersion: client.runtime.version, platform: client.runtime.platform, arch: client.runtime.arch };
    this.#preferencePath = path.join(appDataDir, 'codex-managed-model-preference.json');
    this.#authArchive = new CodexAuthArchive(path.join(appDataDir, 'codex-auth-archive.json'));
    client.on('event', this.#eventHandler); client.on('disconnect', this.#disconnectHandler);
  }
  readStatus(): CodexAccountStatus {
    const status = structuredClone(this.#status);
    const runtime = this.client.runtime;
    status.engine = { managed: true, available: !!runtime, source: 'bundled', runtimeVersion: runtime?.version ?? null, platform: runtime?.platform ?? null, arch: runtime?.arch ?? null };
    const capability = this.options.getImageCapability?.();
    if (capability) status.imageGeneration = capability === 'supported' ? 'available' : capability === 'unsupported' ? 'failed' : 'unverified';
    return status;
  }
  notifyImageCapabilityChanged(): void { this.#publish(); }
  subscribe(listener: (status: CodexAccountStatus) => void): () => void { this.#listeners.add(listener); return () => this.#listeners.delete(listener); }
  #publish(): void { for (const listener of this.#listeners) listener(this.readStatus()); }
  async #loadPreference(): Promise<void> {
    if (this.#preferenceLoaded) return;
    try {
      const p = JSON.parse(await fs.readFile(this.#preferencePath, 'utf8'));
      if (typeof p.model !== 'string' || typeof p.effort !== 'string') throw new Error('模型偏好文件无效');
      this.#status.preference = { model: p.model, effort: p.effort };
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    this.#preferenceLoaded = true;
  }
  #refreshTask?: Promise<CodexAccountStatus>;
  refresh(): Promise<CodexAccountStatus> {
    return this.#refreshTask ??= this.#refresh().finally(() => { this.#refreshTask = undefined; });
  }
  async #refresh(): Promise<CodexAccountStatus> {
    await this.#loadPreference();
    const generation = this.#generation;
    try {
      const r = await this.client.request<{ account: Record<string, unknown> | null; requiresOpenaiAuth: boolean }>('account/read', { refreshToken: false });
      if (generation !== this.#generation) return this.readStatus();
      const a = r.account;
      this.#status.account = a ? { type: String(a.type), email: typeof a.email === 'string' ? a.email : null, planType: typeof a.planType === 'string' ? a.planType : null } : null;
      this.#status.requiresOpenaiAuth = typeof r.requiresOpenaiAuth === 'boolean' ? r.requiresOpenaiAuth : null;
      this.#status.state = this.#pending ? 'logging-in' : !a ? 'signed-out' : ['chatgpt', 'apiKey'].includes(String(a.type)) ? 'ready' : 'unsupported-account';
      this.#status.error = undefined;
      if (this.#status.state === 'ready') {
        this.#publish();
        const models = this.listModels();
        if(a?.type==='chatgpt'){
          const quota = this.readRateLimits().catch(() => { if(generation===this.#generation){this.#status.rateLimits=[];this.#status.error=quotaUnavailable;} });
          await Promise.all([models, quota]);
        }else { this.#status.rateLimits=[]; await models; }
        if(generation!==this.#generation)return this.readStatus();
      }
      else { this.#status.models = []; this.#status.rateLimits = []; }
    } catch (error) {
      if (generation !== this.#generation) return this.readStatus();
      this.#status.state = (error as { code?: string }).code === 'CODEX_RUNTIME_UNAVAILABLE' ? 'unavailable' : 'disconnected';
      this.#status.account = null; this.#status.models = []; this.#status.rateLimits = [];
      this.#status.error = this.#status.state === 'unavailable' ? '原生引擎不可用' : '原生账户连接失败，请重试';
    }
    if (generation === this.#generation) await this.#syncRetained();
    this.#publish(); return this.readStatus();
  }
  #codexHome(): string | null {
    const home = this.client.runtime?.codexHome;
    return typeof home === 'string' && path.isAbsolute(home) ? home : null;
  }
  async #archiveLive(): Promise<void> {
    const home = this.#codexHome();
    if (!home) return;
    const live = await readAuthFile(home);
    if (live) await this.#authArchive.save(live.mode, live.raw);
  }
  async #syncRetained(): Promise<void> {
    try {
      await this.#archiveLive();
      this.#status.retainedLogins = (await this.#authArchive.modes()).map(accountTypeForMode);
    } catch { /* 保留上一份已保存清单，避免读取失败把两种连接显示成没有。 */ }
  }
  activateRetained(type: 'chatgpt' | 'apiKey'): Promise<CodexAccountStatus> {
    return this.#serialize(() => this.#activateRetained(type));
  }
  async #activateRetained(type: 'chatgpt' | 'apiKey'): Promise<CodexAccountStatus> {
    const target = modeForAccountType(type);
    const home = this.#codexHome();
    if (!target || !home) throw new Error('无法确认要启用的连接');
    if (this.#pending) await this.#cancelLogin(this.#pending.loginId);
    const live = await readAuthFile(home);
    if (live) await this.#authArchive.save(live.mode, live.raw);
    if (live?.mode === target) return this.refresh();
    const saved = await this.#authArchive.read(target);
    if (!saved) throw new Error('这种连接还没有保存');
    if (target === 'apikey') {
      const key = (JSON.parse(saved) as { OPENAI_API_KEY: string }).OPENAI_API_KEY;
      ++this.#generation;
      await this.client.request('account/login/start', { type: 'apiKey', apiKey: key });
      return this.refresh();
    }
    ++this.#generation;
    await this.client.restart();
    await writeAuthFile(home, saved);
    const status = await this.refresh();
    if (status.account?.type !== 'chatgpt') throw new Error('已保存的 ChatGPT 登录未能启用');
    return status;
  }
  #serialize<T>(action: () => Promise<T>): Promise<T> {
    const result = this.#loginQueue.then(action, action);
    this.#loginQueue = result.catch(() => undefined); return result;
  }
  startLogin(): Promise<{ loginId: string; authUrl: string }> { return this.#serialize(() => this.#startLogin()); }
  loginApiKey(apiKey: string): Promise<CodexAccountStatus> {
    return this.#serialize(async () => {
      if (typeof apiKey !== 'string' || !apiKey.trim() || apiKey.length > 8192) throw new Error('API key 无效');
      if (this.#pending) await this.#cancelLogin(this.#pending.loginId);
      await this.#archiveLive();
      ++this.#generation;
      await this.client.request('account/login/start', { type: 'apiKey', apiKey: apiKey.trim() });
      return this.refresh();
    });
  }
  async #startLogin(): Promise<{ loginId: string; authUrl: string }> {
    if (this.#pending) await this.#cancelLogin(this.#pending.loginId);
    await this.#archiveLive();
    const generation = ++this.#generation;
    await this.client.connect();
    const nonce = this.client.connectionNonce;
    if (!nonce) throw new Error('账户连接不可用');
    const starting = { nonce, generation } as { nonce: string; generation: number; completed?: { loginId: string; success: boolean } };
    this.#startingLogin = starting;
    let r: { loginId: string; authUrl: string };
    try { r = await this.client.request('account/login/start', { type: 'chatgpt' }); }
    finally { if (this.#startingLogin === starting) this.#startingLogin = undefined; }
    if (generation !== this.#generation || nonce !== this.client.connectionNonce) throw new Error('登录连接已失效');
    if (typeof r.loginId !== 'string' || typeof r.authUrl !== 'string' || !/^https:\/\//.test(r.authUrl)) throw new Error('登录响应无效');
    this.#pending = { loginId: r.loginId, nonce, generation }; this.#status.state = 'logging-in'; this.#publish();
    if (starting.completed?.loginId === r.loginId) await this.#event({ method: 'account/login/completed', params: starting.completed, connectionNonce: nonce });
    return { loginId: r.loginId, authUrl: r.authUrl };
  }
  cancelLogin(loginId: string): Promise<void> { return this.#serialize(() => this.#cancelLogin(loginId)); }
  async #cancelLogin(loginId: string): Promise<void> {
    const p = this.#pending;
    if (!p || p.loginId !== loginId || p.nonce !== this.client.connectionNonce) throw new Error('登录请求已失效');
    this.#pending = undefined; ++this.#generation;
    try { await this.client.request('account/login/cancel', { loginId }); }
    catch (error) {
      if (p.nonce === this.client.connectionNonce) this.#pending = { ...p, generation: this.#generation };
      throw error;
    }
    await this.refresh();
  }
  logout(): Promise<CodexAccountStatus> { return this.#serialize(() => this.#logout()); }
  async #logout(): Promise<CodexAccountStatus> {
    if (this.#pending) await this.#cancelLogin(this.#pending.loginId);
    const active = modeForAccountType(this.#status.account?.type ?? '');
    ++this.#generation;
    await this.client.request('account/logout', {});
    if (active) await this.#authArchive.remove(active);
    return this.refresh();
  }
  async listModels(): Promise<CodexModelOption[]> {
    const generation = this.#generation; const models: CodexModelOption[] = []; const cursors = new Set<string>(); let cursor: string | undefined;
    do {
      const r = await this.client.request<{ data: Array<Record<string, unknown>>; nextCursor: string | null }>('model/list', { limit: 20, includeHidden: false, ...(cursor ? { cursor } : {}) });
      for (const m of r.data) {
        if (typeof m.id !== 'string' || typeof m.model !== 'string') continue;
        const supportedReasoningEfforts = Array.isArray(m.supportedReasoningEfforts) ? m.supportedReasoningEfforts.flatMap((e) => e && typeof e === 'object' && typeof e.reasoningEffort === 'string' ? [e.reasoningEffort] : []) : [];
        models.push({ id: m.id, model: m.model, displayName: typeof m.displayName === 'string' ? m.displayName : m.model, isDefault: m.isDefault === true,
          defaultReasoningEffort: supportedReasoningEfforts.includes('high') ? 'high' : typeof m.defaultReasoningEffort === 'string' ? m.defaultReasoningEffort : null,
          supportedReasoningEfforts,
          inputModalities: Array.isArray(m.inputModalities) ? m.inputModalities.filter((v): v is string => typeof v === 'string') : ['text', 'image'],
          serviceTiers: Array.isArray(m.serviceTiers) ? m.serviceTiers.flatMap((v) => v && typeof v === 'object' && typeof v.id === 'string' && typeof v.name === 'string' ? [{ id: v.id, name: v.name, ...(typeof v.description === 'string' ? { description: v.description } : {}) }] : []) : [],
          defaultServiceTier: typeof m.defaultServiceTier === 'string' ? m.defaultServiceTier : null });
      }
      cursor = r.nextCursor ?? undefined;
      if (cursor && cursors.has(cursor)) throw new Error('模型分页游标重复');
      if (cursor) cursors.add(cursor);
    } while (cursor);
    if (generation === this.#generation) { this.#status.models = models; this.#publish(); }
    return models;
  }
  async setPreference(preference: CodexModelPreference): Promise<CodexModelPreference> {
    await this.getExecutionConfig(preference);
    await fs.mkdir(path.dirname(this.#preferencePath), { recursive: true });
    const temp = `${this.#preferencePath}.${randomUUID()}.tmp`;
    await fs.writeFile(temp, JSON.stringify({ model: preference.model, effort: preference.effort }), 'utf8');
    await fs.rename(temp, this.#preferencePath);
    this.#status.preference = { model: preference.model, effort: preference.effort }; this.#publish(); return { ...this.#status.preference };
  }
  async getExecutionConfig(override?: CodexModelPreference): Promise<CodexModelPreference> {
    await this.refresh();
    if (this.#status.state !== 'ready') throw new Error('请先登录个人 Codex 账户');
    const p = override ?? this.#status.preference;
    const m = p ? this.#status.models.find((m) => m.model === p.model) : this.#status.models.find((m) => m.isDefault);
    const effort = p?.effort ?? m?.defaultReasoningEffort;
    if (!m || !effort || !(m.supportedReasoningEfforts.includes(effort) || !m.supportedReasoningEfforts.length && m.defaultReasoningEffort === effort)) throw new Error('当前账户不支持已保存的模型或思考强度，请重新选择');
    return { model: m.model, effort };
  }
  async readRateLimits(): Promise<CodexRateLimitBucket[]> {
    const generation = this.#generation;
    const r = await this.client.request<{ rateLimitsByLimitId?: Record<string, unknown> | null; rateLimits?: unknown }>('account/rateLimits/read', {});
    const values = r.rateLimitsByLimitId != null ? Object.entries(r.rateLimitsByLimitId).map(([id, value]) => bucket(value, id)) : r.rateLimits ? [bucket(r.rateLimits, 'codex')] : [];
    if (generation === this.#generation) { this.#status.rateLimits = values; this.#publish(); }
    return values;
  }
  async #event(event: ConversationEvent): Promise<void> {
    if (!event.connectionNonce || event.connectionNonce !== this.client.connectionNonce) return;
    if (event.method === 'account/login/completed') {
      const p = this.#pending;
      if (!p && this.#startingLogin?.nonce === event.connectionNonce && this.#startingLogin.generation === this.#generation && typeof event.params.loginId === 'string') {
        this.#startingLogin.completed = { loginId: event.params.loginId, success: event.params.success === true }; return;
      }
      if (!p || p.nonce !== event.connectionNonce || p.generation !== this.#generation || p.loginId !== event.params.loginId) return;
      this.#pending = undefined;
      if (event.params.success !== true) { this.#status.state = 'signed-out'; this.#status.error = '登录未完成，请重试'; this.#publish(); return; }
      await this.refresh();
    } else if (event.method === 'account/updated') {
      if (!this.#pending) await this.refresh();
    }
    else if (event.method === 'account/rateLimits/updated') {
      const raw = event.params.rateLimits;
      const id = raw && typeof raw === 'object' && typeof (raw as Record<string, unknown>).limitId === 'string' ? (raw as Record<string, unknown>).limitId as string : 'codex';
      const value = bucket(raw, id);
      this.#status.rateLimits = [...this.#status.rateLimits.filter((entry) => entry.limitId !== id), value];
      if(this.#status.error===quotaUnavailable)this.#status.error=undefined;
      this.#publish();
    }
  }
  dispose(): void { this.client.off('event', this.#eventHandler); this.client.off('disconnect', this.#disconnectHandler); this.#listeners.clear(); this.#pending = undefined; ++this.#generation; }
}
