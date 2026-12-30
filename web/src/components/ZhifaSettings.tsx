import { useEffect, useRef, useState } from "react";
import type { IntegrationSecretName, ZhifaSettings as Settings, ZhifaSettingsPatch } from "@core/integration-settings-types.js";
import { getWorkbenchApi } from "../lib/workbench-api.js";
import { isTauriRuntime } from "../lib/tauri-bridge.js";
import { WorkbenchSelect } from "./WorkbenchSelect.js";
import { WorkbenchModal } from "./WorkbenchModal.js";
import { WorkbenchFileField } from "./WorkbenchFileField.js";
import { SettingsRow } from "./SettingsKit.js";
import { CloudPublisherInstall } from "./CloudPublisherInstall.js";
import { ZhifaBackupPanel } from "./ZhifaBackupPanel.js";
import { ZhifaImportPreferences } from './zhifa/ZhifaImportPreferences.js';
import { ConfirmDialog } from "./ConfirmDialog.js";
import { schedulerConfirmation } from "./zhifa/scheduler-confirmation.js";
import type { ZhifaAccounts, ZhifaMusicItem, ZhifaWorkspaceState } from "@core/zhifa-integration-types.js";

const PARTS = { feishu: ["feishu"], schedule: ["schedule", "import", "music"], accounts: ["accounts", "host"], backup: ["backup"] } as const;

export function ZhifaSettings({ projectId, onOpenSkills, part }: { projectId?: string | null; onOpenSkills?: () => void; part?: "yixiaoer" | "draftExport" | "draftImport" | keyof typeof PARTS } = {}) {
  const api = getWorkbenchApi();
  const tauri = isTauriRuntime();
  const draftOnly = part === "draftExport" || part === "draftImport";
  const [settings, setSettings] = useState<Awaited<ReturnType<typeof api.getZhifaSettings>>>();
  const [readRevision, setReadRevision] = useState(0);
  const [hostConfirmation, setHostConfirmation] = useState<{ enabled: boolean; revision: string }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [secrets, setSecrets] = useState<Partial<Record<IntegrationSecretName, string>>>({});
  const [rememberSecrets, setRememberSecrets] = useState<Partial<Record<IntegrationSecretName, boolean>>>({});
  const [pane, setPane] = useState("feishu");
  const [accounts, setAccounts] = useState<ZhifaAccounts>();
  const [accountsLoading, setAccountsLoading] = useState(false);
  const [accountsError, setAccountsError] = useState("");
  const [accountRevision, setAccountRevision] = useState(0);
  useEffect(() => {
    if (part !== "accounts" || !projectId) return;
    let active = true;
    setAccounts(undefined); setAccountsLoading(true); setAccountsError("");
    void api.listZhifaAccounts(projectId).then(value => { if (active) setAccounts(value); })
      .catch(cause => { if (active) setAccountsError(cause instanceof Error ? cause.message : String(cause)); })
      .finally(() => { if (active) setAccountsLoading(false); });
    return () => { active = false; };
  }, [api, part, projectId, accountRevision]);
  const [musicPicker, setMusicPicker] = useState(false);
  const [musicAccountId, setMusicAccountId] = useState("");
  const [musicKeyword, setMusicKeyword] = useState("");
  const [musicItems, setMusicItems] = useState<ZhifaMusicItem[]>([]);
  const [musicNextPage, setMusicNextPage] = useState<string | null>(null);
  const [musicMode, setMusicMode] = useState<"search" | "hot">("search");
  const [musicBusy, setMusicBusy] = useState(false);
  const musicRequest = useRef<{ generation: number; controller: AbortController | null }>({ generation: 0, controller: null });
  const musicPage = useRef<{ projectId: string; accountId: string; mode: "search" | "hot"; keyword?: string; categoryId?: string; categoryName?: string; token: string | null } | null>(null);
  const latestProject = useRef(projectId); latestProject.current = projectId;
  const [restorePreview, setRestorePreview] = useState<{ projectId: string; expectedRevision: number; before: ZhifaWorkspaceState | null; state: ZhifaWorkspaceState }>();
  useEffect(() => {
    if (draftOnly) return;
    let active = true;
    if (tauri) { setSettings(undefined); setError(""); setHostConfirmation(undefined); }
    void api.getZhifaSettings(tauri ? projectId ?? undefined : undefined).then((value) => { if (active) setSettings(value); }).catch((cause) => { if (active) setError(cause instanceof Error ? cause.message : String(cause)); });
    return () => { active = false; };
  }, [api, draftOnly, tauri, tauri ? projectId : null, readRevision]);
  useEffect(() => {
    resetMusic(); setMusicPicker(false); setMusicAccountId("");
    return () => { musicRequest.current.controller?.abort(); musicRequest.current.generation++; };
  }, [projectId]);
  useEffect(() => { if (pane !== "music") closeMusicPicker(); }, [pane]);
  function resetMusic() {
    musicRequest.current.controller?.abort(); musicRequest.current.generation++; musicRequest.current.controller = null;
    musicPage.current = null; setMusicBusy(false); setMusicItems([]); setMusicNextPage(null);
  }
  function closeMusicPicker() { resetMusic(); setMusicPicker(false); }
  async function musicAction(action: (signal: AbortSignal, current: () => boolean) => Promise<void>) {
    musicRequest.current.controller?.abort();
    const controller = new AbortController(); const generation = ++musicRequest.current.generation; const targetProject = projectId;
    musicRequest.current.controller = controller; setMusicBusy(true); setError(""); setNotice("");
    const current = () => !controller.signal.aborted && musicRequest.current.generation === generation && latestProject.current === targetProject;
    try { await action(controller.signal, current); }
    catch (cause) { if (current() && !(cause instanceof Error && cause.name === "AbortError")) setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { if (current()) { setMusicBusy(false); musicRequest.current.controller = null; } }
  }
  async function act(action: () => Promise<void>) {
    setBusy(true); setError(""); setNotice("");
    try { await action(); } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  }
  async function save(key: "feishu" | "schedule" | "defaultMusic" | "aiWriting" | "yixiaoer", patch: ZhifaSettingsPatch) {
    await act(async () => {
      const value = await api.updateZhifaSettings(patch);
      setSettings((old) => old ? { ...old, [key]: value[key] } : value);
      setNotice("已保存工作台中的发布管理设置。连接状态以检查结果为准。");
    });
  }
  function accountPlatform(platformName: string): "xiaohongshu" | "douyin" | null {
    const normalized = platformName.trim().toLowerCase();
    if (normalized === "xiaohongshu" || platformName.includes("小红书")) return "xiaohongshu";
    if (normalized === "douyin" || platformName.includes("抖音")) return "douyin";
    return null;
  }
  function isAccountAuthorized(account: ZhifaAccounts["accounts"][number]): boolean {
    const platform = accountPlatform(account.platformName);
    const name = account.platformAccountName?.trim();
    if (!platform || !name || !accounts) return false;
    return accounts.authorization[platform].includes(name);
  }
  async function toggleAccountAuthorization(account: ZhifaAccounts["accounts"][number], enabled: boolean) {
    if (!projectId || !accounts) return;
    const platform = accountPlatform(account.platformName);
    const name = account.platformAccountName?.trim();
    if (!platform || !name) return;
    const current = accounts.authorization[platform];
    const next = enabled
      ? Array.from(new Set([...current, name]))
      : current.filter((item) => item !== name);
    await act(async () => {
      const authorization = await api.authorizeZhifaAccounts(projectId, platform, next);
      setAccounts({ ...accounts, authorization });
      setNotice(enabled ? `已授权「${name}」自动发布。` : `已取消「${name}」的自动发布授权。`);
    });
  }
  async function authorizeAllAccounts() {
    if (!projectId || !accounts) return;
    const grouped: Record<"xiaohongshu" | "douyin", string[]> = { xiaohongshu: [], douyin: [] };
    const counts: Record<"xiaohongshu" | "douyin", Map<string, number>> = {
      xiaohongshu: new Map(),
      douyin: new Map(),
    };
    for (const account of accounts.accounts) {
      const platform = accountPlatform(account.platformName);
      const name = account.platformAccountName?.trim();
      if (!platform || !name) continue;
      counts[platform].set(name, (counts[platform].get(name) ?? 0) + 1);
    }
    for (const account of accounts.accounts) {
      const platform = accountPlatform(account.platformName);
      const name = account.platformAccountName?.trim();
      if (!platform || !name || account.frozen || account.operable === false) continue;
      if (counts[platform].get(name) === 1 && !grouped[platform].includes(name)) {
        grouped[platform].push(name);
      }
    }
    await act(async () => {
      let latest = accounts.authorization;
      for (const platform of ["xiaohongshu", "douyin"] as const) {
        if (grouped[platform].length) {
          latest = await api.authorizeZhifaAccounts(projectId, platform, grouped[platform]);
        }
      }
      setAccounts({ ...accounts, authorization: latest });
      const total = latest.xiaohongshu.length + latest.douyin.length;
      setNotice(`已授权全部可用账号（共 ${total} 个），请回到发布排期点击刷新。`);
    });
  }
  async function saveNativeSchedule(change: Parameters<typeof api.saveNativeZhifaSchedule>[1], revision: string) {
    if (!projectId || !revision) return;
    await act(async () => {
      try {
        const saved = await api.saveNativeZhifaSchedule(projectId, change, revision);
        if (latestProject.current !== projectId) return;
        setSettings(old => old ? {
          ...old, scheduleRevision: saved.revision,
          schedule: change.type === "setPublishingHost"
            ? { ...old.schedule, isMasterPublisher: saved.schedule.isMasterPublisher }
            : saved.schedule
        } : old);
        setNotice(change.type === "setPublishingHost" ? "发布主机状态已更新。" : "排期时段已保存。");
      } catch (cause) {
        if (latestProject.current === projectId) setSettings(old => old ? { ...old, scheduleRevision: undefined } : old);
        throw cause;
      }
    });
  }
  async function saveSecret(name: IntegrationSecretName, clear = false) {
    await act(async () => {
      const value = await api.setIntegrationSecret("zhifa", name, clear ? null : secrets[name] ?? "", rememberSecrets[name] ?? true);
      setSettings((old) => old ? { ...old, capabilities: value.capabilities, yixiaoer: { ...old.yixiaoer, apiKeyConfigured: value.yixiaoer.apiKeyConfigured }, feishu: { ...old.feishu, appSecretConfigured: value.feishu.appSecretConfigured, appTokenConfigured: value.feishu.appTokenConfigured, tables: { xiaohongshu: { ...old.feishu.tables.xiaohongshu, appTokenConfigured: value.feishu.tables.xiaohongshu.appTokenConfigured }, douyin: { ...old.feishu.tables.douyin, appTokenConfigured: value.feishu.tables.douyin.appTokenConfigured } } }, aiWriting: { ...old.aiWriting, apiKeyConfigured: value.aiWriting.apiKeyConfigured } } : value);
      setSecrets((old) => ({ ...old, [name]: "" }));
      setNotice(clear ? "已清除密钥。" : "密钥已保存，不回显原文。账号和服务连接尚未验证。");
    });
  }
  async function checkConnection(target: "feishu" | "yixiaoer") {
    if (!projectId) return;
    await act(async () => { await api.testZhifaConnection(projectId, target); setNotice(`${target === "feishu" ? "飞书" : "蚁小二"}连接检查通过，未导入或发布内容。`); });
  }
  async function openMusicPicker(mode: "search" | "hot" = "search") {
    if (!projectId) return;
    resetMusic(); setMusicMode(mode); setMusicKeyword(""); setMusicAccountId(""); setMusicPicker(true);
    await musicAction(async (_signal, current) => { const value = await api.listZhifaAccounts(projectId); if (current()) setAccounts(value); });
  }
  async function browseMusic(nextPage?: string) {
    if (!projectId || !musicAccountId) return;
    const target = { projectId, accountId: musicAccountId, mode: musicMode };
    const previous = musicPage.current;
    if (nextPage && (!previous || previous.projectId !== projectId || previous.accountId !== musicAccountId || previous.mode !== musicMode || previous.token !== nextPage)) return;
    if (!nextPage) { setMusicItems([]); setMusicNextPage(null); musicPage.current = null; }
    await musicAction(async (signal, current) => {
      let query: { keyword?: string; categoryId?: string; categoryName?: string };
      if (nextPage && previous) query = { ...(previous.categoryId ? { categoryId: previous.categoryId, categoryName: previous.categoryName } : { keyword: previous.keyword }) };
      else if (musicMode === "hot") {
        const categories = await api.getZhifaMusicCategories(projectId, musicAccountId, signal);
        if (!current()) return;
        if (!Array.isArray(categories)) throw new Error("未取得可用热门榜：音乐分类格式异常。");
        const hot = categories.filter(item => item && item.yixiaoerName === "热门榜" && typeof item.yixiaoerId === "string" && item.yixiaoerId.trim());
        if (hot.length !== 1) throw new Error("未取得可用热门榜，请稍后重试或改用音乐搜索。");
        query = { categoryId: hot[0].yixiaoerId, categoryName: hot[0].yixiaoerName };
      } else query = { keyword: musicKeyword.trim() };
      const value = await api.getZhifaMusicLibrary(projectId, musicAccountId, { ...query, ...(nextPage ? { nextPage } : {}) }, signal);
      if (!current()) return;
      if (!value || !Array.isArray(value.list) || value.nextPage !== null && typeof value.nextPage !== "string" || nextPage && value.nextPage === nextPage) throw new Error("音乐列表或分页标识异常，请重新查询。");
      setMusicItems(items => [...new Map([...(nextPage ? items : []), ...value.list].map((item, index) => [item.yixiaoerId || item.id || `item-${index}`, item])).values()]);
      setMusicNextPage(value.nextPage); musicPage.current = { ...target, ...query, token: value.nextPage };
    });
  }
  async function chooseMusic(item: ZhifaMusicItem) {
    if (!projectId || !settings) return;
    const id = item.yixiaoerId || item.id; const text = item.yixiaoerName || item.text;
    if (!id || !text) { setError("此音乐缺少可用标识或名称，请选择其他音乐。"); return; }
    await musicAction(async (signal, current) => { const result = await api.validateZhifaMusic(projectId, musicAccountId, { id, text }, signal); if (!current()) return; if (!result.valid) throw new Error(result.reason || "此音乐当前不可用。"); setSettings(previous => previous ? { ...previous, defaultMusic: result.music ?? { id, text } } : previous); setMusicPicker(false); setNotice("音乐检查通过，点保存后生效。"); });
  }
  async function exportWorkspace() {
    if (!projectId) return;
    await act(async () => {
      const snapshot = await api.getZhifaWorkspaceState(projectId);
      if (!snapshot.state) { setNotice("当前项目还没有可备份的发布管理工作草稿。"); return; }
      const payload = { format: "tuyan.zhifa.workspace", version: 1, projectId, state: snapshot.state };
      const url = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" }));
      const link = document.createElement("a"); link.href = url; link.download = `zhifa-workspace-${projectId.replace(/[^\w-]/g, "_")}.json`; document.body.append(link); link.click(); link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 0); setNotice("项目工作草稿已导出，素材文件需随项目目录另外保留。");
    });
  }
  async function prepareRestore(file: File) {
    if (!projectId) return;
    const targetProject = projectId;
    await act(async () => {
      if (file.size > 2 * 1024 * 1024) throw new Error("工作草稿备份须小于 2 MB。");
      let payload: unknown; try { payload = JSON.parse(await file.text()); } catch { throw new Error("备份文件格式无效。"); }
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("请选择工作台发布管理工作草稿备份。");
      const value = payload as Record<string, unknown>;
      if (value.format !== "tuyan.zhifa.workspace" || value.version !== 1 || value.projectId !== targetProject || Object.keys(value).some(key => !["format", "version", "projectId", "state"].includes(key))) throw new Error("备份格式或版本不支持，或不属于当前项目。");
      const state = value.state as ZhifaWorkspaceState | null;
      const fields = ["schemaVersion", "sourceIds", "activeTopic", "selectedNoteKey", "accounts", "windows", "intervalMin", "startDate", "assignments", "topicOverrides", "noteDrafts"];
      if (!state || typeof state !== "object" || state.schemaVersion !== 1 || Object.keys(state).some(key => !fields.includes(key)) || fields.some(key => !Object.hasOwn(state, key)) || !Array.isArray(state.accounts) || !Array.isArray(state.windows) || !Array.isArray(state.sourceIds) || !state.assignments || !state.topicOverrides || !state.noteDrafts || Array.isArray(state.noteDrafts)) throw new Error("备份中没有可识别的完整工作草稿。");
      const current = await api.getZhifaWorkspaceState(targetProject);
      setRestorePreview({ projectId: targetProject, expectedRevision: current.revision, before: current.state, state });
    });
  }
  async function confirmRestore() {
    if (!restorePreview) return;
    const frozen = restorePreview;
    await act(async () => {
      try {
        if (projectId !== frozen.projectId) throw new Error("项目已切换，请在对应项目重新导入备份。");
        const saved = await api.saveZhifaWorkspaceState(frozen.projectId, frozen.expectedRevision, frozen.state);
        setRestorePreview(undefined);
        window.dispatchEvent(new window.CustomEvent("tuyan:zhifa-workspace-restored", { detail: { projectId: frozen.projectId, revision: saved.revision } }));
        setNotice("项目工作草稿已恢复，未启动调度或发布内容。");
      } catch (cause) { setRestorePreview(undefined); throw cause; }
    });
  }
  if (part === "draftExport" || part === "draftImport") return <>
    <SettingsRow label="项目工作草稿">{part === "draftExport" ? <button type="button" className="ghost-button" disabled={busy || !projectId} onClick={() => void exportWorkspace()}>导出</button> : <WorkbenchFileField compact ariaLabel="恢复项目工作草稿" buttonText="选择备份" selection="" accept=".json,application/json" disabled={busy || !projectId} onFiles={files => { const file = files[0]; if (file) void prepareRestore(file); }} />}</SettingsRow>
    {error && <p className="sc__alert" role="alert">{error}</p>}{notice && <p className="sc__hint" role="status">{notice}</p>}
    {restorePreview && <WorkbenchModal label="恢复项目工作草稿" onClose={() => setRestorePreview(undefined)}>
      <p>恢复会替换当前项目的账号池、时间窗、本地稿与安排。请核对变化后确认。</p>
      <dl className="zf-meta"><dt>账号池</dt><dd>{restorePreview.before?.accounts.length ?? 0} → {restorePreview.state.accounts.length}</dd><dt>时间窗</dt><dd>{restorePreview.before?.windows.length ?? 0} → {restorePreview.state.windows.length}</dd><dt>本地稿</dt><dd>{Object.keys(restorePreview.before?.noteDrafts ?? {}).length} → {Object.keys(restorePreview.state.noteDrafts).length}</dd><dt>安排</dt><dd>{Object.keys(restorePreview.before?.assignments ?? {}).length} → {Object.keys(restorePreview.state.assignments).length}</dd></dl>
      <details><summary>查看备份内容</summary><pre>{JSON.stringify(restorePreview.state, null, 2)}</pre></details>
      <p className="zf-intro">不恢复素材文件、密钥、授权或已发布账本，不启动调度。</p>
      <div className="zf-actions"><button type="button" disabled={busy} onClick={() => setRestorePreview(undefined)}>取消</button><button type="button" disabled={busy} onClick={() => void confirmRestore()}>确认恢复工作草稿</button></div>
    </WorkbenchModal>}
  </>;
  const reread = () => setReadRevision(value => value + 1);
  if (!settings) return <div className="zhifa-settings">{error ? <><p role="alert">{error}</p>{tauri && <button type="button" onClick={reread}>重新读取</button>}</> : <p>正在读取发布管理设置…</p>}</div>;
  const scheduleRevision = settings.scheduleRevision;
  const hostSwitch = <label className="zf-row zf-row--switch"><span className="zf-row__label">此设备作为发布主机</span>{tauri && !scheduleRevision
    ? <span className="zf-row__control"><span>{settings.scheduleReadError || "状态不可用"}</span><button type="button" disabled={busy} onClick={reread}>重新读取</button></span>
    : <span className="sc-switch"><input type="checkbox" role="switch" aria-label="此设备作为发布主机" checked={settings.schedule.isMasterPublisher} disabled={busy || (tauri && !projectId)} onChange={event => {
      const enabled = event.target.checked;
      if (tauri && scheduleRevision) setHostConfirmation({ enabled, revision: scheduleRevision });
      else if (!tauri) void save("schedule", { schedule: { periods: settings.schedule.periods, isMasterPublisher: enabled } });
    }} /><span className="sc-switch__track" /></span>}</label>;
  const hostPrompt = schedulerConfirmation(hostConfirmation?.enabled ?? false, ["xiaohongshu", "douyin"]);
  const updateFeishu = (patch: Partial<Settings["feishu"]>) => setSettings({ ...settings, feishu: { ...settings.feishu, ...patch } });
  const secretField = (label: string, name: IntegrationSecretName, configured: boolean) => <div className="zf-row" key={name}><span className="zf-row__label">{label}</span><div className="zf-row__control">
    <input type="password" className="zf-wide" autoComplete="new-password" aria-label={label} disabled={busy || !settings.capabilities.secretStorage} value={secrets[name] ?? ""} placeholder={configured ? "已保存，填写可替换" : settings.capabilities.secretStorage ? "未保存" : "本机未启用密钥存储"} onChange={(event) => setSecrets({ ...secrets, [name]: event.target.value })} />
    <label className="zf-remember" title="取消勾选则只在本次运行有效"><input type="checkbox" checked={rememberSecrets[name] ?? true} disabled={busy} onChange={event => setRememberSecrets(current => ({ ...current, [name]: event.target.checked }))} />记住</label>
    <button type="button" disabled={busy || !settings.capabilities.secretStorage || !secrets[name]?.trim()} onClick={() => void saveSecret(name)}>保存</button><button type="button" disabled={busy || !settings.capabilities.secretStorage || !configured} onClick={() => void saveSecret(name, true)}>清除</button>
  </div></div>;
  if (part === "yixiaoer") return <div className="zhifa-settings">{error && <p className="zf-feedback zf-error" role="alert">{error}</p>}{notice && <p className="zf-feedback" role="status">{notice}</p>}<section className="settings-card zf-settings-card"><h3>蚁小二</h3><div className="zf-card__body">
      <div className="zf-row"><span className="zf-row__label">Team ID</span><div className="zf-row__control"><input className="zf-wide" aria-label="Team ID" disabled={busy} value={settings.yixiaoer.teamId} onChange={event => setSettings({ ...settings, yixiaoer: { ...settings.yixiaoer, teamId: event.target.value } })} /></div></div>
      <div className="zf-row"><span className="zf-row__label">Client ID</span><div className="zf-row__control"><input className="zf-wide" aria-label="Client ID" disabled={busy} value={settings.yixiaoer.clientId} placeholder="留空使用云端" onChange={event => setSettings({ ...settings, yixiaoer: { ...settings.yixiaoer, clientId: event.target.value } })} /></div></div>
      {secretField("蚁小二 API Key", "yixiaoerApiKey", settings.yixiaoer.apiKeyConfigured)}
      <div className="zf-foot"><button type="button" disabled={busy || !projectId} title={!projectId ? "请先在「设置 → 常规与导航」配置数据与默认导出目录" : undefined} onClick={() => void checkConnection("yixiaoer")}>检查蚁小二连接</button><button type="button" className="zf-primary" disabled={busy} onClick={() => void save("yixiaoer", { yixiaoer: { teamId: settings.yixiaoer.teamId, clientId: settings.yixiaoer.clientId } })}>保存蚁小二连接</button></div>
    </div></section></div>;
  const show = (key: string) => part ? (PARTS[part] as readonly string[]).includes(key) : pane === key || key === "host" && pane === "schedule";
  const sections = [{ key: "feishu", label: "飞书接入" }, { key: "accounts", label: "账号授权" }, { key: "schedule", label: "定时任务" }, { key: "import", label: "导入排期" }, { key: "music", label: "默认音乐" }, { key: "agent", label: "Agent 技能" }, { key: "cloud", label: "云端助手" }, { key: "backup", label: "数据与备份" }];
  return <div className="zhifa-settings">
    <ConfirmDialog open={Boolean(hostConfirmation)} {...hostPrompt} busy={busy} onCancel={() => setHostConfirmation(undefined)} onConfirm={() => {
      if (!hostConfirmation) return;
      setHostConfirmation(undefined);
      void saveNativeSchedule({ type: "setPublishingHost", enabled: hostConfirmation.enabled }, hostConfirmation.revision);
    }} />
    {restorePreview && <WorkbenchModal label="恢复项目工作草稿" onClose={() => setRestorePreview(undefined)}>
      <p>恢复会替换当前项目的账号池、时间窗、本地稿与安排。请核对变化后确认。</p>
      <dl className="zf-meta"><dt>账号池</dt><dd>{restorePreview.before?.accounts.length ?? 0} → {restorePreview.state.accounts.length}</dd><dt>时间窗</dt><dd>{restorePreview.before?.windows.length ?? 0} → {restorePreview.state.windows.length}</dd><dt>本地稿</dt><dd>{Object.keys(restorePreview.before?.noteDrafts ?? {}).length} → {Object.keys(restorePreview.state.noteDrafts).length}</dd><dt>安排</dt><dd>{Object.keys(restorePreview.before?.assignments ?? {}).length} → {Object.keys(restorePreview.state.assignments).length}</dd></dl>
      <details><summary>查看备份内容</summary><pre>{JSON.stringify(restorePreview.state, null, 2)}</pre></details>
      <p className="zf-intro">不恢复素材文件、密钥、授权或已发布账本，不启动调度。</p>
      <div className="zf-actions"><button type="button" disabled={busy} onClick={() => setRestorePreview(undefined)}>取消</button><button type="button" disabled={busy} onClick={() => void confirmRestore()}>确认恢复工作草稿</button></div>
    </WorkbenchModal>}

    {!part && <p className="zf-intro">设置独立保存在工作台中。连接检查使用已保存配置，不导入或发布内容。密钥勾选「在这台电脑记住」后保存在当前账户的本地文件中，不通过钥匙串读取；同一账户下有读取权限的程序也可能取得。取消勾选则仅本次运行可用。</p>}
    {!part && <nav className="zf-settings-tabs" aria-label="发布管理设置分类">{sections.map((section) => <button type="button" key={section.key} aria-pressed={pane === section.key} className={pane === section.key ? "active" : ""} onClick={() => setPane(section.key)}>{section.label}</button>)}</nav>}
    {error && <p className="zf-feedback zf-error" role="alert">{error}</p>}{notice && <p className="zf-feedback" role="status">{notice}</p>}
    {show("feishu") && <section className="settings-card zf-settings-card"><h3>飞书发布表格</h3><div className="zf-card__body">
      <div className="zf-row"><span className="zf-row__label">App ID</span><div className="zf-row__control"><input className="zf-wide" aria-label="App ID" value={settings.feishu.appId} disabled={busy} onChange={(event) => updateFeishu({ appId: event.target.value })} /></div></div>
      {secretField("App Secret", "feishuAppSecret", settings.feishu.appSecretConfigured)}
      <div className="zf-row"><span className="zf-row__label">Table ID</span><div className="zf-row__control"><input className="zf-wide" aria-label="Table ID" value={settings.feishu.tableId} disabled={busy} onChange={(event) => updateFeishu({ tableId: event.target.value })} /></div></div>
      {secretField("App Token", "feishuAppToken", settings.feishu.appTokenConfigured)}
      <div className="zf-row"><span className="zf-row__label">文档链接</span><div className="zf-row__control"><input className="zf-wide" aria-label="飞书文档／知识库链接" placeholder="可选" value={settings.feishu.wikiUrl} disabled={busy} onChange={(event) => updateFeishu({ wikiUrl: event.target.value })} /></div></div>
      <details className="sc__fold"><summary>小红书、抖音分表</summary><div className="sc__fold-body">{(["xiaohongshu", "douyin"] as const).map((platform) => <div key={platform}><div className="zf-row"><span className="zf-row__label">{platform === "xiaohongshu" ? "小红书" : "抖音"} Table ID</span><div className="zf-row__control"><input className="zf-wide" aria-label={`${platform === "xiaohongshu" ? "小红书" : "抖音"} Table ID`} disabled={busy} value={settings.feishu.tables[platform].tableId} onChange={(event) => updateFeishu({ tables: { ...settings.feishu.tables, [platform]: { ...settings.feishu.tables[platform], tableId: event.target.value } } })} /></div></div>{secretField(`${platform === "xiaohongshu" ? "小红书" : "抖音"} App Token`, platform === "xiaohongshu" ? "xiaohongshuAppToken" : "douyinAppToken", settings.feishu.tables[platform].appTokenConfigured)}</div>)}</div></details>
      <div className="zf-foot"><button type="button" disabled={busy || !projectId} title={!projectId ? "请先在「设置 → 常规与导航」配置数据与默认导出目录" : undefined} onClick={() => void checkConnection("feishu")}>检查飞书连接</button><button type="button" className="zf-primary" disabled={busy} onClick={() => void save("feishu", { feishu: { appId: settings.feishu.appId, tableId: settings.feishu.tableId, wikiUrl: settings.feishu.wikiUrl, tables: { xiaohongshu: { tableId: settings.feishu.tables.xiaohongshu.tableId }, douyin: { tableId: settings.feishu.tables.douyin.tableId } } } })}>保存飞书配置</button></div>
    </div></section>}
    {part === "accounts" ? <section className="settings-card zf-settings-card"><h3>蚁小二账号</h3><div className="zf-card__body">
      <div className="zf-row"><span className="zf-row__label">已连接账号</span><div className="zf-row__control"><span className="zf-row__value">{accountsLoading ? "正在读取…" : accounts ? `${accounts.accounts.length} 个 · 已授权 ${accounts.authorization.xiaohongshu.length + accounts.authorization.douyin.length} 个` : "未取得账号列表"}</span>{accounts && accounts.accounts.length > 0 && <button type="button" className="zf-primary" disabled={busy || accountsLoading || !projectId} onClick={() => void authorizeAllAccounts()}>授权全部可用账号</button>}<button type="button" disabled={busy || accountsLoading || !projectId} onClick={() => setAccountRevision(value => value + 1)}>刷新</button></div></div>
      {accountsError && <p role="alert" className="zf-feedback zf-error">{accountsError}</p>}
      {!projectId && <p className="sc__alert">发布工作区尚未准备好，请重新打开设置。</p>}
      {accounts && !accounts.accounts.length && <p className="sc__hint">蚁小二当前没有返回账号，请检查连接设置。</p>}
      {accounts?.accounts.map(account => {
        const authorized = isAccountAuthorized(account);
        const canAuthorize = Boolean(projectId && accountPlatform(account.platformName) && account.platformAccountName?.trim());
        return <div className="zf-row" key={account.id}><span className="zf-row__label">{account.platformAccountName || account.id}</span><div className="zf-row__control"><span>{account.platformName}</span>{account.frozen && <span className="zf-tag is-warn">已冻结</span>}{account.operable === false && <span className="zf-tag is-warn">暂不可操作</span>}{canAuthorize && <label className="sc-switch" title={authorized ? "已授权自动发布，点击取消" : "点击授权该账号自动发布"}><input type="checkbox" role="switch" aria-label={`授权 ${account.platformAccountName || account.id}`} checked={authorized} disabled={busy || accountsLoading} onChange={(event) => void toggleAccountAuthorization(account, event.target.checked)} /><span className="sc-switch__track" /></label>}</div></div>;
      })}
      {hostSwitch}
    </div></section> : <>
    {show("accounts") && <><section className="settings-card zf-settings-card"><h3>账号连接状态</h3><div className="zf-card__body"><dl className="zf-meta"><dt>账号总数</dt><dd>{accounts?.accounts.length ?? "—"}</dd><dt>发布管理账号范围</dt><dd>{accounts ? accounts.authorization.xiaohongshu.length + accounts.authorization.douyin.length : "—"}</dd></dl><button type="button" disabled={busy || !projectId} onClick={() => projectId && void act(async () => { setAccounts(await api.listZhifaAccounts(projectId)); setNotice("账号状态已刷新，未更改授权。"); })}>刷新账号状态</button></div></section></>}
    {show("schedule") && (!tauri || scheduleRevision) && <section className="settings-card zf-settings-card"><h3>发布排期调度</h3><div className="zf-card__body">
      {tauri && !settings.schedule.periods.length && <p className="zf-empty">尚未设置发布时段。</p>}
      {settings.schedule.periods.map((period, index) => <div className="zf-row" key={index}><span className="zf-row__label">时段 {index + 1}</span><div className="zf-row__control"><input type="time" aria-label={`时段${index + 1}开始`} value={period.startTime} disabled={busy} onChange={(event) => setSettings({ ...settings, schedule: { ...settings.schedule, periods: settings.schedule.periods.map((value, i) => i === index ? { ...value, startTime: event.target.value } : value) } })} /><span className="zf-row__dash">–</span><input type="time" aria-label={`时段${index + 1}结束`} value={period.endTime} disabled={busy} onChange={(event) => setSettings({ ...settings, schedule: { ...settings.schedule, periods: settings.schedule.periods.map((value, i) => i === index ? { ...value, endTime: event.target.value } : value) } })} /><WorkbenchSelect label={`扫描间隔${index + 1}`} value={String(period.intervalMinutes)} disabled={busy} options={[5, 10, 15, 20, 30, 60, 120, ...(![5, 10, 15, 20, 30, 60, 120].includes(period.intervalMinutes) ? [period.intervalMinutes] : [])].map((value) => ({ value: String(value), label: `每 ${value} 分钟` }))} onChange={(value) => setSettings({ ...settings, schedule: { ...settings.schedule, periods: settings.schedule.periods.map((value, i) => i === index ? { ...value, intervalMinutes: Number(value) } : value) } })} /><button type="button" className="zf-row__remove" aria-label={`移除时间段${index + 1}`} disabled={busy || settings.schedule.periods.length <= 1} onClick={() => setSettings({ ...settings, schedule: { ...settings.schedule, periods: settings.schedule.periods.filter((_, i) => i !== index) } })}>×</button></div></div>)}
      <div className="zf-foot"><button type="button" disabled={busy || settings.schedule.periods.length >= 10} onClick={() => setSettings({ ...settings, schedule: { ...settings.schedule, periods: [...settings.schedule.periods, { startTime: "09:00", endTime: "18:00", intervalMinutes: 30 }] } })}>添加时间段</button><button type="button" className="zf-primary" disabled={busy || (tauri && (!projectId || !scheduleRevision))} onClick={() => {
        if (tauri && scheduleRevision) void saveNativeSchedule({ type: "saveSchedulePeriods", periods: settings.schedule.periods }, scheduleRevision);
        else if (!tauri) void save("schedule", { schedule: { periods: settings.schedule.periods, isMasterPublisher: settings.schedule.isMasterPublisher } });
      }}>保存更改</button></div>
    </div></section>}
    {show("host") && <section className="settings-card zf-settings-card"><h3>发布主机</h3><div className="zf-card__body">{hostSwitch}</div></section>}
    </>}
    {show("music") && <section className="settings-card zf-settings-card"><h3>抖音默认配乐</h3><div className="zf-card__body">
      <div className="zf-row"><span className="zf-row__label">默认配乐</span><div className="zf-row__control"><span className="zf-row__value">{settings.defaultMusic?.text || "未设置"}</span><button type="button" disabled={busy || !projectId} title={!projectId ? "请先在「设置 → 常规与导航」配置数据与默认导出目录" : undefined} onClick={() => void openMusicPicker()}>选择</button><button type="button" disabled={busy || !settings.defaultMusic?.id.trim() || !settings.defaultMusic?.text.trim()} onClick={() => void save("defaultMusic", { defaultMusic: settings.defaultMusic })}>保存</button><button type="button" disabled={busy || !settings.defaultMusic} onClick={() => void save("defaultMusic", { defaultMusic: null })}>清除</button></div></div>
      {musicPicker && <WorkbenchModal label="选择默认配乐" onClose={closeMusicPicker}><div className="zf-music-modal">
        <div className="zf-row"><span className="zf-row__label">抖音账号</span><div className="zf-row__control"><WorkbenchSelect label="抖音账号" value={musicAccountId} disabled={busy} options={[{ value: "", label: "选择账号" }, ...(accounts?.accounts.filter(account => ["douyin", "抖音"].includes(account.platformName)).map(account => ({ value: account.id, label: account.platformAccountName })) ?? [])]} onChange={value => { resetMusic(); setError(""); setMusicAccountId(value); }} /></div></div>
        <div className="zf-seg" role="group" aria-label="音乐来源"><button type="button" aria-pressed={musicMode === "search"} onClick={() => { resetMusic(); setError(""); setMusicMode("search"); }}>搜索音乐</button><button type="button" aria-pressed={musicMode === "hot"} onClick={() => { resetMusic(); setError(""); setMusicMode("hot"); }}>热门榜</button></div>
        <div className="zf-music-search">{musicMode === "search" && <input aria-label="音乐关键词" placeholder="输入歌名或关键词" value={musicKeyword} disabled={busy} onChange={event => { resetMusic(); setMusicKeyword(event.target.value); }} />}<button type="button" className="zf-primary" disabled={busy || musicBusy || !musicAccountId} onClick={() => void browseMusic()}>{musicMode === "hot" ? "查看热门榜" : "搜索"}</button></div>
        {musicBusy && <p role="status">正在读取音乐…</p>}
        <div className="zf-music-list">{musicItems.map((item, index) => <div className="zf-row" key={`${item.yixiaoerId || item.id || index}`}><span className="zf-row__label">{item.yixiaoerName || item.text || "未命名音乐"}</span><div className="zf-row__control"><button type="button" disabled={busy || musicBusy} onClick={() => void chooseMusic(item)}>使用</button></div></div>)}</div>
        {!musicBusy && !musicItems.length && musicPage.current && <p className="zf-empty">{musicMode === "hot" ? "热门榜暂无可用音乐" : "没有匹配的音乐"}</p>}
        {musicNextPage && <button type="button" className="zf-more" disabled={busy || musicBusy} onClick={() => void browseMusic(musicNextPage)}>加载更多</button>}
        {error && <p className="zf-feedback zf-error" role="alert">{error}</p>}
        <div className="zf-foot"><button type="button" onClick={closeMusicPicker}>取消</button></div>
      </div></WorkbenchModal>}
    </div></section>}
    {show("agent") && <section className="settings-card zf-settings-card"><h3>Agent 技能</h3><button type="button" disabled={!onOpenSkills} onClick={onOpenSkills}>打开技能管理</button></section>}
    {show("cloud") && <CloudPublisherInstall />}
    {show("import") && <ZhifaImportPreferences projectId={projectId ?? null} />}
    {show("backup") && <><ZhifaBackupPanel projectId={projectId} onRestored={async () => { setSettings(await api.getZhifaSettings()); setAccounts(undefined); }} /><section className="settings-card zf-settings-card"><h3>项目工作草稿</h3>
      
      <button type="button" disabled={busy || !projectId} onClick={() => void exportWorkspace()}>导出草稿</button>
      <WorkbenchFileField compact ariaLabel="恢复项目工作草稿" buttonText="恢复草稿" selection="" accept=".json,application/json" disabled={busy || !projectId} onFiles={files => { const file = files[0]; if (file) void prepareRestore(file); }} />
      
    </section></>}
  </div>;
}
