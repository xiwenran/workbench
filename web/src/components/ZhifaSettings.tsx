import { useEffect, useRef, useState } from "react";
import type { IntegrationSecretName, ZhifaSettings as Settings, ZhifaSettingsPatch } from "@core/integration-settings-types.js";
import { getWorkbenchApi } from "../lib/workbench-api.js";
import { WorkbenchSelect } from "./WorkbenchSelect.js";
import { WorkbenchModal } from "./WorkbenchModal.js";
import { CloudPublisherInstall } from "./CloudPublisherInstall.js";
import { ZhifaBackupPanel } from "./ZhifaBackupPanel.js";
import { ZhifaImportPreferences } from './zhifa/ZhifaImportPreferences.js';
import type { ZhifaAccounts, ZhifaMusicItem, ZhifaWorkspaceState } from "@core/zhifa-integration-types.js";

export function ZhifaSettings({ projectId, onOpenSkills }: { projectId?: string | null; onOpenSkills?: () => void } = {}) {
  const api = getWorkbenchApi();
  const [settings, setSettings] = useState<Settings>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [secrets, setSecrets] = useState<Partial<Record<IntegrationSecretName, string>>>({});
  const [rememberSecrets, setRememberSecrets] = useState<Partial<Record<IntegrationSecretName, boolean>>>({});
  const [pane, setPane] = useState("feishu");
  const [accounts, setAccounts] = useState<ZhifaAccounts>();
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
    let active = true;
    void api.getZhifaSettings().then((value) => { if (active) setSettings(value); }).catch((cause) => { if (active) setError(cause instanceof Error ? cause.message : String(cause)); });
    return () => { active = false; };
  }, [api]);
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
      setNotice("已保存工作台中的知发设置。连接状态以检查结果为准。");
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
    await musicAction(async (signal, current) => { const result = await api.validateZhifaMusic(projectId, musicAccountId, { id, text }, signal); if (!current()) return; if (!result.valid) throw new Error(result.reason || "此音乐当前不可用。"); setSettings(previous => previous ? { ...previous, defaultMusic: result.music ?? { id, text } } : previous); setMusicPicker(false); setNotice("音乐检查通过，点击保存默认配乐后生效。"); });
  }
  async function exportWorkspace() {
    if (!projectId) return;
    await act(async () => {
      const snapshot = await api.getZhifaWorkspaceState(projectId);
      if (!snapshot.state) { setNotice("当前项目还没有可备份的知发工作草稿。"); return; }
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
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("请选择工作台知发工作草稿备份。");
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
  if (!settings) return <div className="zhifa-settings">{error ? <p role="alert">{error}</p> : <p>正在读取知发设置…</p>}</div>;
  const updateFeishu = (patch: Partial<Settings["feishu"]>) => setSettings({ ...settings, feishu: { ...settings.feishu, ...patch } });
  const secretField = (label: string, name: IntegrationSecretName, configured: boolean) => <div className="zf-secret-row" key={name}>
    <label className="zf-field"><span className="zf-field__head">{label}<em className={`zf-state${configured ? " is-on" : ""}`}>{configured ? "已保存" : "未保存"}</em></span><input type="password" autoComplete="new-password" aria-label={label} disabled={busy || !settings.capabilities.secretStorage} value={secrets[name] ?? ""} placeholder={configured ? "已保存，填写新值可替换" : settings.capabilities.secretStorage ? "尚未保存" : "此环境未启用本机密钥存储"} onChange={(event) => setSecrets({ ...secrets, [name]: event.target.value })} /></label>
    <label className="credential-remember"><input type="checkbox" checked={rememberSecrets[name] ?? true} disabled={busy} onChange={event => setRememberSecrets(current => ({ ...current, [name]: event.target.checked }))} /><span>在这台电脑记住</span></label>
    <div className="zf-actions"><button type="button" disabled={busy || !settings.capabilities.secretStorage || !secrets[name]?.trim()} onClick={() => void saveSecret(name)}>保存{label}</button><button type="button" disabled={busy || !settings.capabilities.secretStorage || !configured} onClick={() => void saveSecret(name, true)}>清除</button></div>
  </div>;
  const sections = [{ key: "feishu", label: "飞书接入" }, { key: "accounts", label: "账号授权" }, { key: "schedule", label: "定时任务" }, { key: "import", label: "导入排期" }, { key: "music", label: "默认音乐" }, { key: "ai-writing", label: "AI 写作" }, { key: "agent", label: "Agent 技能" }, { key: "cloud", label: "云端助手" }, { key: "backup", label: "数据与备份" }];
  return <div className="zhifa-settings">
    {restorePreview && <WorkbenchModal label="恢复项目工作草稿" onClose={() => setRestorePreview(undefined)}>
      <p>恢复会替换当前项目的账号池、时间窗、本地稿与安排。请核对变化后确认。</p>
      <dl className="zf-meta"><dt>账号池</dt><dd>{restorePreview.before?.accounts.length ?? 0} → {restorePreview.state.accounts.length}</dd><dt>时间窗</dt><dd>{restorePreview.before?.windows.length ?? 0} → {restorePreview.state.windows.length}</dd><dt>本地稿</dt><dd>{Object.keys(restorePreview.before?.noteDrafts ?? {}).length} → {Object.keys(restorePreview.state.noteDrafts).length}</dd><dt>安排</dt><dd>{Object.keys(restorePreview.before?.assignments ?? {}).length} → {Object.keys(restorePreview.state.assignments).length}</dd></dl>
      <details><summary>查看备份内容</summary><pre>{JSON.stringify(restorePreview.state, null, 2)}</pre></details>
      <p className="zf-intro">不恢复素材文件、密钥、授权或已发布账本，不启动调度。</p>
      <div className="zf-actions"><button type="button" disabled={busy} onClick={() => setRestorePreview(undefined)}>取消</button><button type="button" disabled={busy} onClick={() => void confirmRestore()}>确认恢复工作草稿</button></div>
    </WorkbenchModal>}

    <p className="zf-intro">设置独立保存在工作台中。连接检查使用已保存配置，不导入或发布内容。密钥勾选「在这台电脑记住」后由系统加密保存，首次使用可能需要系统授权；取消勾选则仅本次运行可用。</p>
    <nav className="zf-settings-tabs" aria-label="知发设置分类">{sections.map((section) => <button type="button" key={section.key} aria-pressed={pane === section.key} className={pane === section.key ? "active" : ""} onClick={() => setPane(section.key)}>{section.label}</button>)}</nav>
    {error && <p className="zf-feedback zf-error" role="alert">{error}</p>}{notice && <p className="zf-feedback" role="status">{notice}</p>}
    {pane === "feishu" && <section className="settings-card zf-settings-card"><h3>飞书接入配置</h3><p className="zf-intro">保存连接信息；当前不会读取或修改飞书表格。</p><div className="zf-config-grid">
      <label className="zf-field">App ID<input value={settings.feishu.appId} disabled={busy} onChange={(event) => updateFeishu({ appId: event.target.value })} /></label>
      <label className="zf-field">Table ID（单表／回退用）<input value={settings.feishu.tableId} disabled={busy} onChange={(event) => updateFeishu({ tableId: event.target.value })} /></label>
      <label className="zf-field zf-full">飞书文档／知识库链接（可选）<input value={settings.feishu.wikiUrl} disabled={busy} onChange={(event) => updateFeishu({ wikiUrl: event.target.value })} /></label>
    </div>{secretField("App Secret", "feishuAppSecret", settings.feishu.appSecretConfigured)}{secretField("App Token（单表／回退用）", "feishuAppToken", settings.feishu.appTokenConfigured)}
      <h4>双表分流（可选）</h4>{(["xiaohongshu", "douyin"] as const).map((platform) => <div className="zf-table-config" key={platform}><h4>{platform === "xiaohongshu" ? "小红书表格" : "抖音表格"}</h4><label className="zf-field">{platform === "xiaohongshu" ? "小红书" : "抖音"} Table ID<input disabled={busy} value={settings.feishu.tables[platform].tableId} onChange={(event) => updateFeishu({ tables: { ...settings.feishu.tables, [platform]: { ...settings.feishu.tables[platform], tableId: event.target.value } } })} /></label>{secretField(`${platform === "xiaohongshu" ? "小红书" : "抖音"} App Token`, platform === "xiaohongshu" ? "xiaohongshuAppToken" : "douyinAppToken", settings.feishu.tables[platform].appTokenConfigured)}</div>)}
      <p className="zf-intro">分流表的 App Token 与 Table ID 应成对填写。密钥单独保存，不随普通设置提交。</p><button type="button" className="zf-primary" disabled={busy} onClick={() => void save("feishu", { feishu: { appId: settings.feishu.appId, tableId: settings.feishu.tableId, wikiUrl: settings.feishu.wikiUrl, tables: { xiaohongshu: { tableId: settings.feishu.tables.xiaohongshu.tableId }, douyin: { tableId: settings.feishu.tables.douyin.tableId } } } })}>保存飞书配置</button>
      <button type="button" disabled={busy || !projectId} onClick={() => void checkConnection("feishu")}>检查飞书连接</button>{!projectId && <p className="zf-intro">先在工作台选择项目，再检查连接。</p>}
    </section>}
    {pane === "accounts" && <><section className="settings-card zf-settings-card"><h3>蚁小二连接</h3>
      <label className="zf-field">Team ID<input disabled={busy} value={settings.yixiaoer.teamId} onChange={event => setSettings({ ...settings, yixiaoer: { ...settings.yixiaoer, teamId: event.target.value } })} /></label>
      <label className="zf-field">Client ID（可选）<input disabled={busy} value={settings.yixiaoer.clientId} placeholder="留空使用云端" onChange={event => setSettings({ ...settings, yixiaoer: { ...settings.yixiaoer, clientId: event.target.value } })} /></label>
      {secretField("蚁小二 API Key", "yixiaoerApiKey", settings.yixiaoer.apiKeyConfigured)}
      <button type="button" className="zf-primary" disabled={busy} onClick={() => void save("yixiaoer", { yixiaoer: { teamId: settings.yixiaoer.teamId, clientId: settings.yixiaoer.clientId } })}>保存蚁小二连接</button>
      <button type="button" disabled={busy || !projectId} onClick={() => void checkConnection("yixiaoer")}>检查蚁小二连接</button>
    </section><section className="settings-card zf-settings-card"><h3>账号连接状态</h3><p>账号授权状态以检查结果为准。</p><dl className="zf-meta"><dt>账号总数</dt><dd>{accounts?.accounts.length ?? "—"}</dd><dt>知发账号范围</dt><dd>{accounts ? accounts.authorization.xiaohongshu.length + accounts.authorization.douyin.length : "—"}</dd></dl><button type="button" disabled={busy || !projectId} onClick={() => projectId && void act(async () => { setAccounts(await api.listZhifaAccounts(projectId)); setNotice("账号状态已刷新，未更改授权。"); })}>刷新账号状态</button><p className="zf-intro">沿用知发账号配置，无需在工作台重复勾选授权。</p></section></>}
    {pane === "schedule" && <><section className="settings-card zf-settings-card"><h3>定时检查设置</h3><p className="zf-intro">时间段用于发布主机的检查窗口。保存偏好不会启动定时任务。</p>{settings.schedule.periods.map((period, index) => <div className="zf-period-row" key={index}><span>{index + 1}</span><label className="zf-field">开始<input type="time" value={period.startTime} disabled={busy} onChange={(event) => setSettings({ ...settings, schedule: { ...settings.schedule, periods: settings.schedule.periods.map((value, i) => i === index ? { ...value, startTime: event.target.value } : value) } })} /></label><label className="zf-field">结束<input type="time" value={period.endTime} disabled={busy} onChange={(event) => setSettings({ ...settings, schedule: { ...settings.schedule, periods: settings.schedule.periods.map((value, i) => i === index ? { ...value, endTime: event.target.value } : value) } })} /></label><WorkbenchSelect label={`扫描间隔${index + 1}`} value={String(period.intervalMinutes)} disabled={busy} options={[5, 10, 15, 20, 30, 60, 120, ...(![5, 10, 15, 20, 30, 60, 120].includes(period.intervalMinutes) ? [period.intervalMinutes] : [])].map((value) => ({ value: String(value), label: `${value} 分钟` }))} onChange={(value) => setSettings({ ...settings, schedule: { ...settings.schedule, periods: settings.schedule.periods.map((period, i) => i === index ? { ...period, intervalMinutes: Number(value) } : period) } })} /><button type="button" aria-label={`移除时间段${index + 1}`} disabled={busy || settings.schedule.periods.length <= 1} onClick={() => setSettings({ ...settings, schedule: { ...settings.schedule, periods: settings.schedule.periods.filter((_, i) => i !== index) } })}>×</button></div>)}<div className="zf-actions"><button type="button" disabled={busy || settings.schedule.periods.length >= 10} onClick={() => setSettings({ ...settings, schedule: { ...settings.schedule, periods: [...settings.schedule.periods, { startTime: "09:00", endTime: "18:00", intervalMinutes: 30 }] } })}>＋ 添加时间段</button><button type="button" className="zf-primary" disabled={busy} onClick={() => void save("schedule", { schedule: { periods: settings.schedule.periods, isMasterPublisher: settings.schedule.isMasterPublisher } })}>保存定时设置</button></div></section><section className="settings-card zf-settings-card"><h3>发布主机</h3><label className="zf-check"><input type="checkbox" checked={settings.schedule.isMasterPublisher} disabled={busy} onChange={event => void save("schedule", { schedule: { periods: settings.schedule.periods, isMasterPublisher: event.target.checked } })} />此设备作为发布主机</label><p className="zf-intro">切换后立即保存。关闭会停止本机新任务，当前任务收尾后再交给云端；开启后仍需明确启动定时任务。</p></section></>}
    {pane === "music" && <section className="settings-card zf-settings-card"><h3>抖音默认配乐</h3><p className="zf-intro">从音乐库选择并检查音乐，或填写已有音乐标识。</p><label className="zf-field">音乐 ID<input disabled={busy} value={settings.defaultMusic?.id ?? ""} onChange={(event) => setSettings({ ...settings, defaultMusic: { id: event.target.value, text: settings.defaultMusic?.text ?? "" } })} /></label><label className="zf-field">音乐名称<input disabled={busy} value={settings.defaultMusic?.text ?? ""} onChange={(event) => setSettings({ ...settings, defaultMusic: { id: settings.defaultMusic?.id ?? "", text: event.target.value } })} /></label><div className="zf-actions"><button type="button" disabled={busy || !projectId} onClick={() => void openMusicPicker()}>选择背景音乐</button><button type="button" disabled={busy || !projectId} onClick={() => void openMusicPicker("hot")}>热门榜</button><button type="button" className="zf-primary" disabled={busy || !settings.defaultMusic?.id.trim() || !settings.defaultMusic?.text.trim()} onClick={() => void save("defaultMusic", { defaultMusic: settings.defaultMusic })}>保存默认配乐</button><button type="button" disabled={busy || !settings.defaultMusic} onClick={() => void save("defaultMusic", { defaultMusic: null })}>清除设置</button></div><p className="zf-intro">保存音乐信息不代表音乐已验证可用。</p>{musicPicker && <section className="zf-music-picker" aria-label="音乐选择"><h4>选择背景音乐</h4>
      <p className="zf-intro">选择已连接的抖音账号，再搜索或浏览音乐。此操作不会发布内容。</p>
      <WorkbenchSelect label="抖音账号" value={musicAccountId} disabled={busy} options={[{ value: "", label: "选择账号" }, ...(accounts?.accounts.filter(account => ["douyin", "抖音"].includes(account.platformName)).map(account => ({ value: account.id, label: account.platformAccountName })) ?? [])]} onChange={value => { resetMusic(); setError(""); setMusicAccountId(value); }} />
      <div className="zf-actions"><button type="button" aria-pressed={musicMode === "search"} onClick={() => { resetMusic(); setError(""); setMusicMode("search"); }}>搜索音乐</button><button type="button" aria-pressed={musicMode === "hot"} onClick={() => { resetMusic(); setError(""); setMusicMode("hot"); }}>热门榜</button></div>
      {musicMode === "search" && <label className="zf-field">音乐关键词<input value={musicKeyword} disabled={busy} onChange={event => { resetMusic(); setMusicKeyword(event.target.value); }} /></label>}
      <button type="button" disabled={busy || musicBusy || !musicAccountId} onClick={() => void browseMusic()}>{musicMode === "hot" ? "查看热门榜" : "搜索与浏览"}</button>
      {musicBusy && <p role="status">正在读取音乐…</p>}
      {musicItems.map((item, index) => <div className="zf-actions" key={`${item.yixiaoerId || item.id || index}`}><span>{item.yixiaoerName || item.text || "未命名音乐"}</span><button type="button" disabled={busy || musicBusy} onClick={() => void chooseMusic(item)}>使用这首</button></div>)}
      {!musicBusy && !musicItems.length && <p className="zf-intro">{musicPage.current ? musicMode === "hot" ? "当前热门榜暂无可用音乐。" : "暂无匹配的音乐。" : musicMode === "hot" ? "选择账号后查看其可用热门榜。" : "搜索后显示可用音乐。"}</p>}
      {musicNextPage && <button type="button" disabled={busy || musicBusy} onClick={() => void browseMusic(musicNextPage)}>加载更多</button>}
      <button type="button" onClick={closeMusicPicker}>收起音乐选择</button>
      {error && <p role="alert">{error}</p>}
    </section>}</section>}
    {pane === "ai-writing" && <section className="settings-card zf-settings-card"><h3>AI 写作</h3><p className="zf-intro">生成文案时使用此配置，写作结果经确认后再导入。</p><label className="zf-check"><input type="checkbox" disabled={busy} checked={settings.aiWriting.enabled} onChange={(event) => setSettings({ ...settings, aiWriting: { ...settings.aiWriting, enabled: event.target.checked } })} />启用 AI 写作</label><label className="zf-field">AI 服务商<WorkbenchSelect label="AI 服务商" value={settings.aiWriting.provider} disabled={busy} options={[{ value: "openai", label: "OpenAI 兼容" }, { value: "anthropic", label: "Anthropic Claude 官方" }, { value: "gemini", label: "Google Gemini 官方" }]} onChange={(value) => setSettings({ ...settings, aiWriting: { ...settings.aiWriting, provider: value as Settings["aiWriting"]["provider"] } })} /></label>{settings.aiWriting.provider === "openai" && <label className="zf-field">API Base URL<input disabled={busy} value={settings.aiWriting.apiBaseUrl} placeholder="https://api.openai.com/v1" onChange={(event) => setSettings({ ...settings, aiWriting: { ...settings.aiWriting, apiBaseUrl: event.target.value } })} /></label>}{secretField("AI API Key", "aiWritingApiKey", settings.aiWriting.apiKeyConfigured)}<label className="zf-field">模型名称<input disabled={busy} value={settings.aiWriting.model} placeholder={settings.aiWriting.provider === "openai" ? "gpt-4o-mini" : settings.aiWriting.provider === "anthropic" ? "claude-3-5-haiku-20241022" : "gemini-2.0-flash"} onChange={(event) => setSettings({ ...settings, aiWriting: { ...settings.aiWriting, model: event.target.value } })} /></label><div className="zf-actions"><button type="button" className="zf-primary" disabled={busy} onClick={() => void save("aiWriting", { aiWriting: { enabled: settings.aiWriting.enabled, provider: settings.aiWriting.provider, apiBaseUrl: settings.aiWriting.apiBaseUrl, model: settings.aiWriting.model } })}>保存写作配置</button><button type="button" disabled={busy || !projectId || !settings.aiWriting.apiKeyConfigured} onClick={() => projectId && void act(async () => { await api.testZhifaWriting(projectId); setNotice("测试写作已完成一次生成，未导入或发布内容。"); })}>测试写作</button><p className="zf-intro">测试写作会请求一次测试生成，可能计入所选服务用量，仅在点击后执行。</p></div></section>}
    {pane === "agent" && <section className="settings-card zf-settings-card"><h3>Agent 技能</h3><p>在工作台中查看与管理技能。</p><button type="button" disabled={!onOpenSkills} onClick={onOpenSkills}>打开技能管理</button></section>}
    {pane === "cloud" && <CloudPublisherInstall />}
    {pane === "import" && <ZhifaImportPreferences projectId={projectId ?? null} />}
    {pane === "backup" && <><ZhifaBackupPanel projectId={projectId} onRestored={async () => { setSettings(await api.getZhifaSettings()); setAccounts(undefined); }} /><section className="settings-card zf-settings-card"><h3>项目工作草稿备份与恢复</h3>
      <p className="zf-intro">备份只含当前项目的账号池、时间窗、本地稿与安排，不含图片或视频文件、密钥、授权与已发布账本。完整项目请另外复制可见项目目录。</p>
      <button type="button" disabled={busy || !projectId} onClick={() => void exportWorkspace()}>导出项目工作草稿</button>
      <label className="zf-field">恢复项目工作草稿<input type="file" aria-label="恢复项目工作草稿" accept=".json,application/json" disabled={busy || !projectId} onChange={event => { const file = event.target.files?.[0]; event.target.value = ""; if (file) void prepareRestore(file); }} /></label>
      <p className="zf-intro">仅支持当前项目的工作台工作草稿备份，选择后先核对变化，再明确确认恢复。草稿版本发生变化时不会自动覆盖或重试。</p>
    </section></>}
  </div>;
}
