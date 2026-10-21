import { useEffect, useRef, useState } from "react";
import type { RongjingSettings as Settings } from "@core/integration-settings-types.js";
import type { RongjingBackupResult, RongjingRestorePlan, RongjingRestoreResult, RongjingCacheStats, RongjingCachePlan, RongjingCacheResult } from "@core/rongjing-backup.js";
import { getWorkbenchApi } from "../lib/workbench-api.js";
import { WorkbenchModal } from "./WorkbenchModal.js";
import { WorkbenchSelect } from "./WorkbenchSelect.js";
import { SettingsActions, SettingsCard, SettingsFold, SettingsRow, SettingsStatus, SettingsSwitch } from "./SettingsKit.js";

export function RongjingSettings({ onOpenSkills }: { onOpenSkills?: () => void } = {}) {
  const [settings, setSettings] = useState<Settings>();
  const [key, setKey] = useState("");
  const [remember, setRemember] = useState(true);
  const [connectionJSON, setConnectionJSON] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [backup, setBackup] = useState<RongjingBackupResult>();
  const [archiveId, setArchiveId] = useState(""), [restoreMode, setRestoreMode] = useState<"merge" | "replace">("merge");
  const [restorePlan, setRestorePlan] = useState<RongjingRestorePlan>(), [restoreResult, setRestoreResult] = useState<RongjingRestoreResult>();
  const [restoreOpen, setRestoreOpen] = useState(false), [instancesClosed, setInstancesClosed] = useState(false), [restoreSubmitted, setRestoreSubmitted] = useState(false), [committing, setCommitting] = useState(false);
  const [cacheStats, setCacheStats] = useState<RongjingCacheStats>(), [cachePlan, setCachePlan] = useState<RongjingCachePlan>(), [cacheResult, setCacheResult] = useState<RongjingCacheResult>();
  const pending = useRef<AbortController | null>(null), request = useRef(0), restoreInput = useRef<HTMLInputElement>(null);
  useEffect(() => () => { pending.current?.abort(); request.current++; }, []);
  async function prepare<T>(action: (signal: AbortSignal) => Promise<T>, apply: (value: T) => void) {
    pending.current?.abort(); const controller = new AbortController(); pending.current = controller; const revision = ++request.current;
    setBusy(true); setError(""); setMessage("");
    try { const value = await action(controller.signal); if (revision === request.current) apply(value); }
    catch { if (revision === request.current && !controller.signal.aborted) setError("读取或预览失败，请检查所选文件或当前资源后重试。"); }
    finally { if (revision === request.current) { pending.current = null; setBusy(false); } }
  }
  function closeRestore() { if (committing) return; pending.current?.abort(); request.current++; setBusy(false); setRestoreOpen(false); }
  async function commitRestore() {
    if (!restorePlan || !instancesClosed || restoreSubmitted) return;
    setRestoreSubmitted(true); setCommitting(true); setBusy(true); setError("");
    try { const value = await getWorkbenchApi().commitRongjingRestore({ planId: restorePlan.planId, confirm: true, otherInstancesClosed: true }); setRestoreResult(value); if (value.status === "restored") void getWorkbenchApi().getRongjingSettings().then(setSettings).catch(() => setMessage("恢复完成，偏好设置可在重新打开本页后查看。")); }
    catch { setError("恢复结果尚未确认，请先检查恢复状态，不要重复提交。旧数据恢复副本应予保留。"); }
    finally { setCommitting(false); setBusy(false); }
  }
  const size = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(2)} MB`;
  useEffect(() => { let active = true; void getWorkbenchApi().getRongjingSettings().then(value => { if (active) setSettings(value); }).catch(reason => { if (active) setError(String(reason.message ?? reason)); }); return () => { active = false; }; }, []);
  async function save(secret?: string | null) {
    if (!settings) return;
    setBusy(true); setError(""); setMessage("");
    try {
      const value = secret === undefined
        ? await getWorkbenchApi().updateRongjingSettings({ ai: { baseUrl: settings.ai.baseUrl, model: settings.ai.model }, cache: settings.cache })
        : await getWorkbenchApi().setIntegrationSecret("rongjing", "aiApiKey", secret, remember);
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
      if (secret && !settings.capabilities.secretStorage) throw new Error("当前环境无法保存 JSON 中的密钥，请在桌面版设置。");
      if (baseUrl) { const normalized = new URL(baseUrl); if (!normalized.pathname || normalized.pathname === "/") normalized.pathname = "/v1"; baseUrl = normalized.toString().replace(/\/$/, ""); }
      const configured = await getWorkbenchApi().updateRongjingSettings({ ai: { ...(baseUrl ? { baseUrl } : {}), ...(model ? { model } : {}) } });
      setSettings(configured);
      if (secret) setSettings(await getWorkbenchApi().setIntegrationSecret("rongjing", "aiApiKey", secret, remember));
      setConnectionJSON(""); setKey(""); setMessage("连接配置已保存");
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  }
  return <div className="rj-settings settings-page-stack" aria-label="融景设置">
    {error && <p className="sc__alert" role="alert">{error}</p>}
    {!settings ? <p className="sc__hint">{error ? "融景设置读取失败" : "正在读取设置…"}</p> : <>
      <SettingsCard title="AI 背景图 — API 配置" description="支持兼容 OpenAI Images API 的服务。">
        <SettingsStatus tone={!settings.capabilities.secretStorage ? "warn" : settings.ai.apiKeyConfigured ? "ok" : "off"}>{!settings.capabilities.secretStorage ? "当前环境不支持保存密钥，请在桌面版设置。" : settings.ai.apiKeyConfigured ? "密钥已保存" : "尚未保存密钥"}</SettingsStatus>
        <SettingsFold summary="粘贴连接 JSON 快速填写">
          <input type="password" aria-label="连接 JSON" autoComplete="off" placeholder="支持 key / api_key、url / base_url、model" value={connectionJSON} disabled={busy} onChange={event => setConnectionJSON(event.target.value)} onPaste={event => { event.preventDefault(); setConnectionJSON(event.clipboardData.getData("text/plain")); }} />
          <SettingsActions><button type="button" className="ghost-button" disabled={busy || !connectionJSON.trim()} onClick={() => void saveConnectionJSON()}>解析并保存连接配置</button></SettingsActions>
        </SettingsFold>
        <SettingsRow label="API Key"><input type="password" aria-label="API Key" autoComplete="new-password" value={key} disabled={busy || !settings.capabilities.secretStorage} placeholder={settings.ai.apiKeyConfigured ? "已保存密钥，输入可替换" : "输入 API Key"} onChange={event => setKey(event.target.value)} /></SettingsRow>
        <SettingsSwitch label="在这台电脑记住密钥" hint="勾选后保存在当前系统账户的工作台私有目录，同一账户下的其他程序可能读取；不勾选则只在本次运行中使用。" checked={remember} disabled={busy} onChange={setRemember} />
        <SettingsActions>
          <button type="button" className="primary-button" disabled={busy || !settings.capabilities.secretStorage || !key.trim()} onClick={() => void save(key.trim())}>保存密钥</button>
          <button type="button" className="ghost-button sc__danger" disabled={busy || !settings.capabilities.secretStorage || !settings.ai.apiKeyConfigured} onClick={() => void save(null)}>清除密钥</button>
        </SettingsActions>
        <hr className="sc__divider" />
        <SettingsRow label="Base URL"><input aria-label="Base URL" value={settings.ai.baseUrl} disabled={busy} onChange={event => setSettings({ ...settings, ai: { ...settings.ai, baseUrl: event.target.value } })} /></SettingsRow>
        <SettingsRow label="模型名"><input aria-label="模型名" value={settings.ai.model} disabled={busy} onChange={event => setSettings({ ...settings, ai: { ...settings.ai, model: event.target.value } })} /></SettingsRow>
        <SettingsActions><button type="button" className="ghost-button" disabled={busy || !settings.capabilities.secretStorage || !settings.ai.apiKeyConfigured} onClick={() => {
          setBusy(true); setError(""); setMessage("");
          void getWorkbenchApi().checkRongjingConnection().then(result => { if (result.status === "error") setError(result.message); else setMessage(result.message); }).catch(() => setError("连接检查失败，请稍后重试。")).finally(() => setBusy(false));
        }}>检查已保存的连接</button></SettingsActions>
        <p className="sc__hint">仅查询模型列表，不生成图片。尚未保存的修改不参与检查。</p>
      </SettingsCard>
      <SettingsCard title="缓存清理" description={settings.capabilities.cacheCleanup ? "按保留天数自动清理派生预览缓存。" : "当前环境未启用派生预览缓存清理。"}>
        <SettingsSwitch label="启动时自动清理" checked={settings.cache.autoCleanup} disabled={busy || !settings.capabilities.cacheCleanup} onChange={checked => setSettings({ ...settings, cache: { ...settings.cache, autoCleanup: checked } })} />
        <SettingsRow label="保留最近（天）"><input type="number" aria-label="保留最近（天）" min={1} max={365} value={settings.cache.retentionDays} disabled={busy} onChange={event => setSettings({ ...settings, cache: { ...settings.cache, retentionDays: Number(event.target.value) } })} /></SettingsRow>
        <SettingsActions>
          <button type="button" className="ghost-button" disabled={busy || !settings.capabilities.cacheStats} onClick={() => void prepare(signal => getWorkbenchApi().getRongjingCacheStats(settings.cache.retentionDays, signal), setCacheStats)}>重新统计缓存</button>
          <button type="button" className="ghost-button" disabled={busy || !settings.capabilities.manualCacheCleanup} onClick={() => void prepare(signal => getWorkbenchApi().previewRongjingCacheCleanup({ days: settings.cache.retentionDays }, signal), value => { setCachePlan(value); setCacheResult(undefined); })}>预览清理计划</button>
        </SettingsActions>
        <p className="sc__hint">仅清理工作台生成的过期预览，原图、正式成品和背景音乐不参与。清理后可重新生成；正在生成或播放的预览会跳过。</p>
        {cacheStats && <p className="sc__hint" role="status">预览 {cacheStats.totalCount} 项（{size(cacheStats.totalBytes)}）；过期 {cacheStats.expiredCount} 项；正在使用 {cacheStats.activeCount} 项。</p>}
        {cacheResult && <p className="sc__hint" role="status">已移除 {cacheResult.removedCount} 项，文件逻辑大小 {size(cacheResult.removedBytes)}；保留 {cacheResult.retainedCount} 项。{cacheResult.errors.length ? `有 ${cacheResult.errors.length} 项未成功，请重新统计后检查。` : ""}</p>}
      </SettingsCard>
      <SettingsCard title="数据备份与恢复" description="备份包含模板、模板引用的背景、拼图模板，以及缓存偏好和图片模型名称。连接地址、密钥、授权信息、音乐原件、原图、正式成品、预览缓存与回收区不包含在内。">
        <SettingsActions>
          <button type="button" className="ghost-button" disabled={busy || committing || !settings.capabilities.backup} onClick={() => void prepare(() => getWorkbenchApi().createRongjingBackup(), setBackup)}>导出备份 (.zip)</button>
          <button type="button" className="ghost-button" disabled={busy || committing || !settings.capabilities.restore} onClick={() => restoreInput.current?.click()}>导入备份 (.zip)</button>
          <input ref={restoreInput} className="sc-hidden-file" aria-label="导入融景备份" type="file" accept=".zip,application/zip" disabled={busy || committing || !settings.capabilities.restore} onChange={event => { const file = event.target.files?.[0]; event.target.value = ""; if (!file) return; setRestoreMode("merge"); setRestoreResult(undefined); setRestorePlan(undefined); setRestoreSubmitted(false); setInstancesClosed(false); setRestoreOpen(true); void prepare(async signal => { const uploaded = await getWorkbenchApi().uploadRongjingRestoreArchive(file, signal); const plan = await getWorkbenchApi().previewRongjingRestore({ archiveId: uploaded.archiveId, mode: "merge" }, signal); return { archiveId: uploaded.archiveId, plan }; }, value => { setArchiveId(value.archiveId); setRestorePlan(value.plan); }); }} />
        </SettingsActions>
        {backup && <p className="sc__hint" role="status">备份已准备：模板 {backup.counts.templates} 个，背景 {backup.counts.backgrounds} 张，拼图模板 {backup.counts.collages} 个。<a href={backup.downloadUrl} download>下载备份 ZIP</a></p>}
      </SettingsCard>
      <SettingsCard title="其他">
        <SettingsRow label="Agent 技能" hint="在工作台中查看与管理技能。"><button type="button" className="ghost-button" disabled={!onOpenSkills} onClick={onOpenSkills}>打开技能管理</button></SettingsRow>
        <SettingsRow label="数据管理" hint="数据清除尚未接通。"><button type="button" className="ghost-button" disabled title="数据清除尚未接通">清除所有数据（卸载前使用）</button></SettingsRow>
        <div className="sc-row sc-row--info"><div className="sc-row__text"><span className="sc-row__label">关于融景</span><small>将图片通过透视变换嵌入实拍背景图，制作合成图片或视频。</small></div></div>
      </SettingsCard>
      <div className="sc-savebar">{message && <p role="status">{message}</p>}<button type="button" className="primary-button" disabled={busy || !settings.ai.baseUrl.trim() || !settings.ai.model.trim() || !Number.isInteger(settings.cache.retentionDays) || settings.cache.retentionDays < 1 || settings.cache.retentionDays > 365} onClick={() => void save()}>{busy ? "保存中…" : "保存融景设置"}</button></div>
      {restoreOpen && <WorkbenchModal label="预览恢复融景数据" onClose={closeRestore}>
        <WorkbenchSelect label="恢复方式" value={restoreMode} options={[{ value: "merge", label: "合并，保留已有数据（默认）" }, { value: "replace", label: "覆盖融景管理的数据" }]} disabled={busy || committing || restoreSubmitted} onChange={value => { const mode = value as "merge" | "replace"; setRestoreMode(mode); setRestorePlan(undefined); setInstancesClosed(false); void prepare(signal => getWorkbenchApi().previewRongjingRestore({ archiveId, mode }, signal), setRestorePlan); }} />
        {busy && <p role="status">正在检查备份与变更…</p>}{error && <p role="alert">{error}</p>}
        {restorePlan && <><p>新增 {restorePlan.changes.added.length} 项，跳过 {restorePlan.changes.skipped.length} 项，替换 {restorePlan.changes.replaced.length} 项，移出 {restorePlan.changes.removed.length} 项。</p><p>冲突处理：{restoreMode === "merge" ? "已有同名数据保留，计入跳过项" : "使用备份中的版本，计入替换项"}。</p><p>偏好变化：缓存保留 {restorePlan.preferences.before.cache.retentionDays} → {restorePlan.preferences.after.cache.retentionDays} 天；自动清理 {restorePlan.preferences.before.cache.autoCleanup ? "开" : "关"} → {restorePlan.preferences.after.cache.autoCleanup ? "开" : "关"}；图片模型「{restorePlan.preferences.before.ai.model}」→「{restorePlan.preferences.after.ai.model}」。</p>{restorePlan.warnings.map((warning, index) => <p className="rj-hint" key={index}>{warning}</p>)}<p>{restoreMode === "replace" ? "将覆盖本次预览列出的融景管理数据；旧数据会保留恢复副本。" : "同名数据优先保留已有版本，旧数据会保留恢复副本。"}</p><label className="rj-check"><input type="checkbox" checked={instancesClosed} disabled={committing || restoreSubmitted} onChange={event => setInstancesClosed(event.target.checked)} />已退出其他工作台版本</label><p className="rj-hint">这是恢复前的人工确认，不代表能够自动阻止其他版本写入。</p><button type="button" className="rj-primary" disabled={busy || committing || restoreSubmitted || !instancesClosed || restorePlan.expiresAt <= Date.now()} onClick={() => void commitRestore()}>{committing ? "正在恢复，请勿关闭…" : restoreMode === "replace" ? "确认覆盖并恢复" : "确认合并并恢复"}</button></>}
        {restoreResult && <p role={restoreResult.status === "restored" ? "status" : "alert"}>{restoreResult.status === "restored" ? "恢复完成。" : restoreResult.status === "rolled_back" ? "恢复未完成，已还原旧数据。" : "恢复需要检查，已保留旧数据恢复副本；请勿重复提交。"}{restoreResult.recoveryId ? "恢复副本已保留，可用于恢复旧数据。" : ""}</p>}
      </WorkbenchModal>}
      {cachePlan && <WorkbenchModal label="确认清理过期预览" onClose={() => { if (!busy) setCachePlan(undefined); }}><p>保留最近 {cachePlan.days} 天，计划移除 {cachePlan.entries.length} 项（逻辑大小 {size(cachePlan.entries.reduce((total, entry) => total + entry.bytes, 0))}）；正在使用 {cachePlan.stats.activeCount} 项将跳过。</p><p>只移除可重新生成的工作台预览；原图、正式成品与音乐保持保留。文件逻辑大小不等于实际释放的磁盘空间。</p>{error && <p role="alert">{error}</p>}<button type="button" className="rj-primary" disabled={busy || !cachePlan.entries.length || cachePlan.expiresAt <= Date.now()} onClick={() => { const planId = cachePlan.planId; setBusy(true); setError(""); void getWorkbenchApi().commitRongjingCacheCleanup({ planId, confirm: true }).then(value => { setCacheResult(value); setCachePlan(undefined); setCacheStats(undefined); }).catch(() => { setCachePlan(undefined); setError("清理结果尚未确认，请先重新统计，不要重复执行原计划。"); }).finally(() => setBusy(false)); }}>确认清理</button></WorkbenchModal>}
    </>}
  </div>;
}
