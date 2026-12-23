import { useEffect, useRef, useState } from "react";
import type { RongjingSettings as Settings } from "@core/integration-settings-types.js";
import type { RongjingBackupResult, RongjingRestorePlan, RongjingRestoreResult, RongjingCacheStats, RongjingCachePlan, RongjingCacheResult } from "@core/rongjing-backup.js";
import { getWorkbenchApi } from "../lib/workbench-api.js";
import { isTauriRuntime } from "../lib/tauri-bridge.js";
import { WorkbenchModal } from "./WorkbenchModal.js";
import { WorkbenchSelect } from "./WorkbenchSelect.js";
import { SettingsActions, SettingsCard, SettingsRow, SettingsSwitch } from "./SettingsKit.js";

const nativeCapabilities = { cacheCleanup: true, cacheStats: true, manualCacheCleanup: true, backup: true, restore: true };
type MaintenanceSettings = { cache: Settings["cache"]; capabilities: typeof nativeCapabilities | Settings["capabilities"] };

export function RongjingSettings({ slot, onRestored }: { slot?: "cleanup" | "export" | "import"; onRestored?: () => void } = {}) {
  const api = getWorkbenchApi();
  const native = isTauriRuntime();
  const [settings, setSettings] = useState<MaintenanceSettings>();
  const [loadError, setLoadError] = useState(false);
  const [loadRevision, setLoadRevision] = useState(0);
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
    try {
      const value = await api.commitRongjingRestore({ planId: restorePlan.planId, confirm: true, otherInstancesClosed: true });
      setRestoreResult(value);
      if (value.status === "restored") {
        if (!slot) setLoadRevision(revision => revision + 1);
        onRestored?.();
      }
    }
    catch { setError("恢复结果尚未确认，请先检查恢复状态，不要重复提交。旧数据恢复副本应予保留。"); }
    finally { setCommitting(false); setBusy(false); }
  }
  const size = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(2)} MB`;
  const needsSettings = !native || !slot || slot === "cleanup";
  useEffect(() => {
    if (!needsSettings) return;
    const controller = new AbortController();
    setSettings(undefined);
    setLoadError(false);
    const reading = native
      ? api.getRongjingCachePreferences(controller.signal).then(cache => ({ cache, capabilities: nativeCapabilities }))
      : api.getRongjingSettings(controller.signal);
    void reading.then(value => { if (!controller.signal.aborted) setSettings(value); })
      .catch(() => { if (!controller.signal.aborted) setLoadError(true); });
    return () => controller.abort();
  }, [api, native, needsSettings, loadRevision]);

  async function save() {
    if (!settings) return;
    setBusy(true); setError(''); setMessage('');
    try {
      const updated = native
        ? { ...settings, cache: await api.saveRongjingCachePreferences(settings.cache) }
        : await api.updateRongjingSettings({ cache: settings.cache });
      setSettings(updated);
      setMessage("已保存");
    }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  }
  const capabilities = native ? nativeCapabilities : settings?.capabilities;
  const days = settings?.cache.retentionDays;
  const validDays = days !== undefined && Number.isInteger(days) && days >= 1 && days <= 365;
  const automaticLabel = native ? "生成模板预览时自动清理" : "启动时自动清理";
  const settingsStatus = loadError
    ? <SettingsActions><p className="sc__alert" role="alert">图文合成设置读取失败</p><button type="button" className="ghost-button" onClick={() => setLoadRevision(revision => revision + 1)}>重新读取</button></SettingsActions>
    : <p className="sc__hint" role="status">正在读取设置…</p>;

  if (slot) return <>
    {error && <p className="sc__alert" role="alert">{error}</p>}
    {needsSettings && !settings ? settingsStatus : slot === "cleanup" ? settings && <>
        <SettingsSwitch label={automaticLabel} checked={settings.cache.autoCleanup} disabled={busy || !settings.capabilities.cacheCleanup} onChange={checked => setSettings({ ...settings, cache: { ...settings.cache, autoCleanup: checked } })} />
        <SettingsRow label="保留最近（天）"><input type="number" aria-label="保留最近（天）" min={1} max={365} value={settings.cache.retentionDays} disabled={busy} onChange={event => setSettings({ ...settings, cache: { ...settings.cache, retentionDays: Number(event.target.value) } })} /></SettingsRow>
        
        <SettingsActions>
          <button type="button" className="ghost-button" disabled={busy || !validDays || !settings.capabilities.cacheStats} onClick={() => void prepare(signal => api.getRongjingCacheStats(settings.cache.retentionDays, signal), setCacheStats)}>重新统计缓存</button>
          <button type="button" className="ghost-button" disabled={busy || !validDays || !settings.capabilities.manualCacheCleanup} onClick={() => void prepare(signal => api.previewRongjingCacheCleanup({ days: settings.cache.retentionDays }, signal), value => { setCachePlan(value); setCacheResult(undefined); })}>清理过期预览</button>
          <button type="button" className="ghost-button" disabled={busy || !validDays} onClick={() => void save()}>{busy ? "保存中…" : "保存"}</button>
        </SettingsActions>
        {cacheStats && <p className="sc__hint" role="status">预览 {cacheStats.totalCount} 项（{size(cacheStats.totalBytes)}）；过期 {cacheStats.expiredCount} 项；正在使用 {cacheStats.activeCount} 项。</p>}
        {cacheResult && <p className="sc__hint" role="status">已移除 {cacheResult.removedCount} 项，文件逻辑大小 {size(cacheResult.removedBytes)}；保留 {cacheResult.retainedCount} 项。{cacheResult.errors.length ? `有 ${cacheResult.errors.length} 项未成功，请重新统计后检查。` : ""}</p>}
        {message && <p className="sc__hint" role="status">{message}</p>}
      {cachePlan && <WorkbenchModal label="确认清理过期预览" onClose={() => { if (!busy) setCachePlan(undefined); }}><p>保留最近 {cachePlan.days} 天，计划移除 {cachePlan.entries.length} 项（逻辑大小 {size(cachePlan.entries.reduce((total, entry) => total + entry.bytes, 0))}）；正在使用 {cachePlan.stats.activeCount} 项将跳过。</p><p>只移除可重新生成的工作台预览；原图、正式成品与音乐保持保留。文件逻辑大小不等于实际释放的磁盘空间。</p>{error && <p role="alert">{error}</p>}<button type="button" className="rj-primary" disabled={busy || !cachePlan.entries.length || cachePlan.expiresAt <= Date.now()} onClick={() => { const planId = cachePlan.planId; setBusy(true); setError(""); void getWorkbenchApi().commitRongjingCacheCleanup({ planId, confirm: true }).then(value => { setCacheResult(value); setCachePlan(undefined); setCacheStats(undefined); }).catch(() => { setCachePlan(undefined); setError("清理结果尚未确认，请先重新统计，不要重复执行原计划。"); }).finally(() => setBusy(false)); }}>确认清理</button></WorkbenchModal>}
    </> : slot === "export" ? <>
      <SettingsRow label="图文合成"><button type="button" className="ghost-button" disabled={busy || !capabilities?.backup} onClick={() => void prepare(() => api.createRongjingBackup(), setBackup)}>导出</button></SettingsRow>
        {backup && <p className="sc__hint" role="status">备份已准备：模板 {backup.counts.templates} 个，背景 {backup.counts.backgrounds} 张，拼图模板 {backup.counts.collages} 个。<a href={backup.downloadUrl} download>下载备份 ZIP</a></p>}
    </> : <>
      <SettingsRow label="图文合成"><button type="button" className="ghost-button" disabled={busy || committing || !capabilities?.restore} onClick={() => restoreInput.current?.click()}>选择备份</button><input ref={restoreInput} className="sc-hidden-file" aria-label="导入笔记制作备份" type="file" accept=".zip,application/zip" disabled={busy || committing || !capabilities?.restore} onChange={event => { const file = event.target.files?.[0]; event.target.value = ""; if (!file) return; setRestoreMode("merge"); setRestoreResult(undefined); setRestorePlan(undefined); setRestoreSubmitted(false); setInstancesClosed(false); setRestoreOpen(true); void prepare(async signal => { const uploaded = await api.uploadRongjingRestoreArchive(file, signal); const plan = await api.previewRongjingRestore({ archiveId: uploaded.archiveId, mode: "merge" }, signal); return { archiveId: uploaded.archiveId, plan }; }, value => { setArchiveId(value.archiveId); setRestorePlan(value.plan); }); }} /></SettingsRow>
      {restoreOpen && <WorkbenchModal label="预览恢复笔记制作数据" onClose={closeRestore}>
        <WorkbenchSelect label="恢复方式" value={restoreMode} options={[{ value: "merge", label: "合并，保留已有数据（默认）" }, { value: "replace", label: "覆盖笔记制作管理的数据" }]} disabled={busy || committing || restoreSubmitted} onChange={value => { const mode = value as "merge" | "replace"; setRestoreMode(mode); setRestorePlan(undefined); setInstancesClosed(false); void prepare(signal => getWorkbenchApi().previewRongjingRestore({ archiveId, mode }, signal), setRestorePlan); }} />
        {busy && <p role="status">正在检查备份与变更…</p>}{error && <p role="alert">{error}</p>}
        {restorePlan && <><p>新增 {restorePlan.changes.added.length} 项，跳过 {restorePlan.changes.skipped.length} 项，替换 {restorePlan.changes.replaced.length} 项，移出 {restorePlan.changes.removed.length} 项。</p><p>冲突处理：{restoreMode === "merge" ? "已有同名数据保留，计入跳过项" : "使用备份中的版本，计入替换项"}。</p><p>偏好变化：缓存保留 {restorePlan.preferences.before.cache.retentionDays} → {restorePlan.preferences.after.cache.retentionDays} 天；自动清理 {restorePlan.preferences.before.cache.autoCleanup ? "开" : "关"} → {restorePlan.preferences.after.cache.autoCleanup ? "开" : "关"}；图片模型「{restorePlan.preferences.before.ai.model}」→「{restorePlan.preferences.after.ai.model}」。</p>{restorePlan.warnings.map((warning, index) => <p className="rj-hint" key={index}>{warning}</p>)}<p>{restoreMode === "replace" ? "将覆盖本次预览列出的笔记制作管理数据；旧数据会保留恢复副本。" : "同名数据优先保留已有版本，旧数据会保留恢复副本。"}</p><label className="rj-check"><input type="checkbox" checked={instancesClosed} disabled={committing || restoreSubmitted} onChange={event => setInstancesClosed(event.target.checked)} />已退出其他工作台版本</label><p className="rj-hint">这是恢复前的人工确认，不代表能够自动阻止其他版本写入。</p><button type="button" className="rj-primary" disabled={busy || committing || restoreSubmitted || !instancesClosed || restorePlan.expiresAt <= Date.now()} onClick={() => void commitRestore()}>{committing ? "正在恢复，请勿关闭…" : restoreMode === "replace" ? "确认覆盖并恢复" : "确认合并并恢复"}</button></>}
        {restoreResult && <p role={restoreResult.status === "restored" ? "status" : "alert"}>{restoreResult.status === "restored" ? "恢复完成。" : restoreResult.status === "rolled_back" ? "恢复未完成，已还原旧数据。" : "恢复需要检查，已保留旧数据恢复副本；请勿重复提交。"}{restoreResult.recoveryId ? "恢复副本已保留，可用于恢复旧数据。" : ""}</p>}
      </WorkbenchModal>}
    </>}
  </>;
  return <div className="rj-settings settings-page-stack" aria-label="笔记制作设置">
    {error && <p className="sc__alert" role="alert">{error}</p>}
    {!settings ? settingsStatus : <>
      <SettingsCard title="图文合成预览缓存" description={settings.capabilities.cacheCleanup ? "按保留天数自动清理派生预览缓存。" : "当前环境未启用派生预览缓存清理。"}>
        <SettingsSwitch label={automaticLabel} checked={settings.cache.autoCleanup} disabled={busy || !settings.capabilities.cacheCleanup} onChange={checked => setSettings({ ...settings, cache: { ...settings.cache, autoCleanup: checked } })} />
        <SettingsRow label="保留最近（天）"><input type="number" aria-label="保留最近（天）" min={1} max={365} value={settings.cache.retentionDays} disabled={busy} onChange={event => setSettings({ ...settings, cache: { ...settings.cache, retentionDays: Number(event.target.value) } })} /></SettingsRow>
        <SettingsActions>
          <button type="button" className="ghost-button" disabled={busy || !validDays || !settings.capabilities.cacheStats} onClick={() => void prepare(signal => api.getRongjingCacheStats(settings.cache.retentionDays, signal), setCacheStats)}>重新统计缓存</button>
          <button type="button" className="ghost-button" disabled={busy || !validDays || !settings.capabilities.manualCacheCleanup} onClick={() => void prepare(signal => api.previewRongjingCacheCleanup({ days: settings.cache.retentionDays }, signal), value => { setCachePlan(value); setCacheResult(undefined); })}>预览清理计划</button>
        </SettingsActions>
        
        {cacheStats && <p className="sc__hint" role="status">预览 {cacheStats.totalCount} 项（{size(cacheStats.totalBytes)}）；过期 {cacheStats.expiredCount} 项；正在使用 {cacheStats.activeCount} 项。</p>}
        {cacheResult && <p className="sc__hint" role="status">已移除 {cacheResult.removedCount} 项，文件逻辑大小 {size(cacheResult.removedBytes)}；保留 {cacheResult.retainedCount} 项。{cacheResult.errors.length ? `有 ${cacheResult.errors.length} 项未成功，请重新统计后检查。` : ""}</p>}
      </SettingsCard>
      <SettingsCard title="图文合成数据备份与恢复" description="备份包含模板、模板引用的背景、拼图模板，以及缓存偏好。连接地址、密钥、授权信息、音乐原件、原图、正式成品、预览缓存与回收区不包含在内。">
        <SettingsActions>
          <button type="button" className="ghost-button" disabled={busy || committing || !settings.capabilities.backup} onClick={() => void prepare(() => getWorkbenchApi().createRongjingBackup(), setBackup)}>导出备份 (.zip)</button>
          <button type="button" className="ghost-button" disabled={busy || committing || !settings.capabilities.restore} onClick={() => restoreInput.current?.click()}>导入备份 (.zip)</button>
          <input ref={restoreInput} className="sc-hidden-file" aria-label="导入笔记制作备份" type="file" accept=".zip,application/zip" disabled={busy || committing || !settings.capabilities.restore} onChange={event => { const file = event.target.files?.[0]; event.target.value = ""; if (!file) return; setRestoreMode("merge"); setRestoreResult(undefined); setRestorePlan(undefined); setRestoreSubmitted(false); setInstancesClosed(false); setRestoreOpen(true); void prepare(async signal => { const uploaded = await getWorkbenchApi().uploadRongjingRestoreArchive(file, signal); const plan = await getWorkbenchApi().previewRongjingRestore({ archiveId: uploaded.archiveId, mode: "merge" }, signal); return { archiveId: uploaded.archiveId, plan }; }, value => { setArchiveId(value.archiveId); setRestorePlan(value.plan); }); }} />
        </SettingsActions>
        {backup && <p className="sc__hint" role="status">备份已准备：模板 {backup.counts.templates} 个，背景 {backup.counts.backgrounds} 张，拼图模板 {backup.counts.collages} 个。<a href={backup.downloadUrl} download>下载备份 ZIP</a></p>}
      </SettingsCard>
      <div className="sc-savebar">{message && <p role="status">{message}</p>}<button type="button" className="primary-button" disabled={busy || !validDays} onClick={() => void save()}>{busy ? "保存中…" : "保存缓存设置"}</button></div>
      {restoreOpen && <WorkbenchModal label="预览恢复笔记制作数据" onClose={closeRestore}>
        <WorkbenchSelect label="恢复方式" value={restoreMode} options={[{ value: "merge", label: "合并，保留已有数据（默认）" }, { value: "replace", label: "覆盖笔记制作管理的数据" }]} disabled={busy || committing || restoreSubmitted} onChange={value => { const mode = value as "merge" | "replace"; setRestoreMode(mode); setRestorePlan(undefined); setInstancesClosed(false); void prepare(signal => getWorkbenchApi().previewRongjingRestore({ archiveId, mode }, signal), setRestorePlan); }} />
        {busy && <p role="status">正在检查备份与变更…</p>}{error && <p role="alert">{error}</p>}
        {restorePlan && <><p>新增 {restorePlan.changes.added.length} 项，跳过 {restorePlan.changes.skipped.length} 项，替换 {restorePlan.changes.replaced.length} 项，移出 {restorePlan.changes.removed.length} 项。</p><p>冲突处理：{restoreMode === "merge" ? "已有同名数据保留，计入跳过项" : "使用备份中的版本，计入替换项"}。</p><p>偏好变化：缓存保留 {restorePlan.preferences.before.cache.retentionDays} → {restorePlan.preferences.after.cache.retentionDays} 天；自动清理 {restorePlan.preferences.before.cache.autoCleanup ? "开" : "关"} → {restorePlan.preferences.after.cache.autoCleanup ? "开" : "关"}；图片模型「{restorePlan.preferences.before.ai.model}」→「{restorePlan.preferences.after.ai.model}」。</p>{restorePlan.warnings.map((warning, index) => <p className="rj-hint" key={index}>{warning}</p>)}<p>{restoreMode === "replace" ? "将覆盖本次预览列出的笔记制作管理数据；旧数据会保留恢复副本。" : "同名数据优先保留已有版本，旧数据会保留恢复副本。"}</p><label className="rj-check"><input type="checkbox" checked={instancesClosed} disabled={committing || restoreSubmitted} onChange={event => setInstancesClosed(event.target.checked)} />已退出其他工作台版本</label><p className="rj-hint">这是恢复前的人工确认，不代表能够自动阻止其他版本写入。</p><button type="button" className="rj-primary" disabled={busy || committing || restoreSubmitted || !instancesClosed || restorePlan.expiresAt <= Date.now()} onClick={() => void commitRestore()}>{committing ? "正在恢复，请勿关闭…" : restoreMode === "replace" ? "确认覆盖并恢复" : "确认合并并恢复"}</button></>}
        {restoreResult && <p role={restoreResult.status === "restored" ? "status" : "alert"}>{restoreResult.status === "restored" ? "恢复完成。" : restoreResult.status === "rolled_back" ? "恢复未完成，已还原旧数据。" : "恢复需要检查，已保留旧数据恢复副本；请勿重复提交。"}{restoreResult.recoveryId ? "恢复副本已保留，可用于恢复旧数据。" : ""}</p>}
      </WorkbenchModal>}
      {cachePlan && <WorkbenchModal label="确认清理过期预览" onClose={() => { if (!busy) setCachePlan(undefined); }}><p>保留最近 {cachePlan.days} 天，计划移除 {cachePlan.entries.length} 项（逻辑大小 {size(cachePlan.entries.reduce((total, entry) => total + entry.bytes, 0))}）；正在使用 {cachePlan.stats.activeCount} 项将跳过。</p><p>只移除可重新生成的工作台预览；原图、正式成品与音乐保持保留。文件逻辑大小不等于实际释放的磁盘空间。</p>{error && <p role="alert">{error}</p>}<button type="button" className="rj-primary" disabled={busy || !cachePlan.entries.length || cachePlan.expiresAt <= Date.now()} onClick={() => { const planId = cachePlan.planId; setBusy(true); setError(""); void getWorkbenchApi().commitRongjingCacheCleanup({ planId, confirm: true }).then(value => { setCacheResult(value); setCachePlan(undefined); setCacheStats(undefined); }).catch(() => { setCachePlan(undefined); setError("清理结果尚未确认，请先重新统计，不要重复执行原计划。"); }).finally(() => setBusy(false)); }}>确认清理</button></WorkbenchModal>}
    </>}
  </div>;
}
