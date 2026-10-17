import { useEffect, useState } from "react";
import type { RongjingSettings as Settings } from "@core/integration-settings-types.js";
import { getWorkbenchApi } from "../lib/workbench-api.js";

export function RongjingSettings({ onOpenSkills }: { onOpenSkills?: () => void } = {}) {
  const [settings, setSettings] = useState<Settings>();
  const [key, setKey] = useState("");
  const [connectionJSON, setConnectionJSON] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  useEffect(() => { let active = true; void getWorkbenchApi().getRongjingSettings().then(value => { if (active) setSettings(value); }).catch(reason => { if (active) setError(String(reason.message ?? reason)); }); return () => { active = false; }; }, []);
  async function save(secret?: string | null) {
    if (!settings) return;
    setBusy(true); setError(""); setMessage("");
    try {
      const value = secret === undefined
        ? await getWorkbenchApi().updateRongjingSettings({ ai: { baseUrl: settings.ai.baseUrl, model: settings.ai.model }, cache: settings.cache })
        : await getWorkbenchApi().setIntegrationSecret("rongjing", "aiApiKey", secret);
      setSettings(previous => secret === undefined || !previous ? value : { ...previous, ai: { ...previous.ai, apiKeyConfigured: value.ai.apiKeyConfigured }, capabilities: value.capabilities }); setKey(""); setMessage(secret === null ? "密钥已清除" : "已保存");
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  }
  async function saveConnectionJSON() {
    if (!settings) return;
    setBusy(true); setError(""); setMessage("");
    try {
      let value: unknown;
      try { value = JSON.parse(connectionJSON); } catch { throw new Error("请输入有效的连接 JSON。"); }
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("连接配置需要是 JSON 对象。");
      const payload = value as Record<string, unknown>;
      const text = (field: unknown) => typeof field === "string" ? field.trim() : "";
      const secret = text(payload.key) || text(payload.api_key);
      let baseUrl = text(payload.url) || text(payload.base_url);
      const model = text(payload.model);
      if (!secret && !baseUrl && !model) throw new Error("未找到 key、base_url 或 model 字段。");
      if (secret && !settings.capabilities.secretStorage) throw new Error("当前环境无法安全保存 JSON 中的密钥，请在桌面版设置。");
      if (baseUrl) { const normalized = new URL(baseUrl); if (!normalized.pathname || normalized.pathname === "/") normalized.pathname = "/v1"; baseUrl = normalized.toString().replace(/\/$/, ""); }
      const configured = await getWorkbenchApi().updateRongjingSettings({ ai: { ...(baseUrl ? { baseUrl } : {}), ...(model ? { model } : {}) } });
      setSettings(configured);
      if (secret) setSettings(await getWorkbenchApi().setIntegrationSecret("rongjing", "aiApiKey", secret));
      setConnectionJSON(""); setKey(""); setMessage("连接配置已保存");
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  }
  return <div className="rj-settings" aria-label="融景设置">
    {error && <p role="alert">{error}</p>}
    {!settings ? <p>{error ? "融景设置读取失败" : "正在读取设置…"}</p> : <>
      <section className="settings-card"><h3>AI 背景图 — API 配置</h3>
        <label>粘贴连接 JSON<input type="password" aria-label="连接 JSON" autoComplete="off" placeholder="支持 key / api_key、url / base_url、model" value={connectionJSON} disabled={busy} onChange={event => setConnectionJSON(event.target.value)} onPaste={event => { event.preventDefault(); setConnectionJSON(event.clipboardData.getData("text/plain")); }} /></label>
        <button type="button" disabled={busy || !connectionJSON.trim()} onClick={() => void saveConnectionJSON()}>解析并保存连接配置</button>
        <label>API Key<input type="password" autoComplete="new-password" value={key} disabled={busy || !settings.capabilities.secretStorage} placeholder={settings.ai.apiKeyConfigured ? "已保存密钥，输入可替换" : "输入 API Key"} onChange={event => setKey(event.target.value)} /></label>
        {!settings.capabilities.secretStorage && <p className="rj-hint">当前环境不支持安全保存密钥，请在桌面版设置。</p>}
        <div className="rj-actions"><button type="button" disabled={busy || !settings.capabilities.secretStorage || !key.trim()} onClick={() => void save(key.trim())}>保存密钥</button><button type="button" disabled={busy || !settings.capabilities.secretStorage || !settings.ai.apiKeyConfigured} onClick={() => void save(null)}>清除密钥</button></div>
        <label>Base URL<input value={settings.ai.baseUrl} disabled={busy} onChange={event => setSettings({ ...settings, ai: { ...settings.ai, baseUrl: event.target.value } })} /></label>
        <label>模型名<input value={settings.ai.model} disabled={busy} onChange={event => setSettings({ ...settings, ai: { ...settings.ai, model: event.target.value } })} /></label>
        <p className="rj-hint">支持兼容 OpenAI Images API 的服务。</p>
        <button type="button" disabled={busy || !settings.capabilities.secretStorage || !settings.ai.apiKeyConfigured} onClick={() => {
          setBusy(true); setError(""); setMessage("");
          void getWorkbenchApi().checkRongjingConnection().then(result => { if (result.status === "error") setError(result.message); else setMessage(result.message); }).catch(() => setError("连接检查失败，请稍后重试。")).finally(() => setBusy(false));
        }}>检查已保存的连接</button>
        <p className="rj-hint">仅查询模型列表，不生成图片。尚未保存的修改不参与检查。</p>
      </section>
      <section className="settings-card"><h3>缓存清理</h3>
        <label className="rj-check"><input type="checkbox" checked={settings.cache.autoCleanup} disabled={busy || !settings.capabilities.cacheCleanup} onChange={event => setSettings({ ...settings, cache: { ...settings.cache, autoCleanup: event.target.checked } })} />启动时自动清理</label>
        <label>保留最近（天）<input type="number" min={1} max={365} value={settings.cache.retentionDays} disabled={busy} onChange={event => setSettings({ ...settings, cache: { ...settings.cache, retentionDays: Number(event.target.value) } })} /></label>
        <p className="rj-hint">{settings.capabilities.cacheCleanup ? "按保留天数自动清理派生预览缓存。" : "当前环境未启用派生预览缓存清理。"}</p>
        <div className="rj-actions"><button type="button" disabled title="缓存统计尚未接通">重新统计缓存</button><button type="button" disabled title="缓存清理尚未接通">立即清理缓存</button></div>
      </section>
      <button type="button" className="rj-primary" disabled={busy || !settings.ai.baseUrl.trim() || !settings.ai.model.trim() || !Number.isInteger(settings.cache.retentionDays) || settings.cache.retentionDays < 1 || settings.cache.retentionDays > 365} onClick={() => void save()}>{busy ? "保存中…" : "保存融景设置"}</button>
      {message && <p role="status">{message}</p>}
      <section className="settings-card"><h3>数据备份与恢复</h3><p className="rj-hint">备份和恢复尚未接通。</p><div className="rj-actions"><button type="button" disabled>导出备份 (.zip)</button><button type="button" disabled>导入备份 (.zip)</button></div></section>
      <section className="settings-card"><h3>Agent 技能</h3><p className="rj-hint">在图言中查看与管理技能。</p><button type="button" disabled={!onOpenSkills} onClick={onOpenSkills}>打开技能管理</button></section>
      <section className="settings-card"><h3>数据管理</h3><button type="button" disabled title="数据清除尚未接通">清除所有数据（卸载前使用）</button></section>
      <section className="settings-card"><h3>关于融景</h3><p>将图片通过透视变换嵌入实拍背景图，制作合成图片或视频。</p></section>
    </>}
  </div>;
}
