import { useEffect, useRef, useState } from "react";
import type { NativeSkillsResult, RegisteredSkill, WorkspaceDirectory } from "@core/conversation-types.js";
import type { BootstrapState } from "../shared/contracts.js";
import { conversationApi } from "../lib/conversation-api.js";
import { groupSkills } from "../lib/skill-groups.js";
import { WorkbenchSelect } from "./WorkbenchSelect.js";

const scopeLabel = { user: "我的技能", repo: "项目技能", system: "工作台内置", admin: "管理员" };
const sourceText = (source: string) => source.includes("工作台") ? "工作台内置" : source;
const errorText = (cause: unknown) => cause instanceof Error ? cause.message : String(cause);

export function NativeSkillsPanel({ bootstrap, workspaceDirectories, onConfigurationChanged, mode = "settings" }: {
  mode?: "settings" | "workbench";
  bootstrap: BootstrapState | null;
  workspaceDirectories: WorkspaceDirectory[];
  onConfigurationChanged?: () => void;
}) {
  const directories = [...new Map([
    ...(bootstrap?.settings.projectRoot ? [{ cwd: bootstrap.settings.projectRoot, name: "项目保存位置", unavailable: false }] : []),
    ...workspaceDirectories.map((entry) => ({ cwd: entry.cwd, name: entry.name, unavailable: entry.status !== "available" })),
    ...(bootstrap?.projects ?? []).map((entry) => ({ cwd: entry.path, name: entry.name, unavailable: entry.status === "missing" }))
  ].map((entry) => [entry.cwd, entry])).values()];
  const [cwd, setCwd] = useState(() => directories.find((entry) => !entry.unavailable)?.cwd ?? "");
  const [result, setResult] = useState<NativeSkillsResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [readError, setReadError] = useState("");
  const [reload, setReload] = useState(0);
  const [search, setSearch] = useState("");
  const [toggleBusy, setToggleBusy] = useState("");
  const toggleLock = useRef(false);
  const [toggleError, setToggleError] = useState("");
  const readSequence = useRef(0);
  const [registrations, setRegistrations] = useState<RegisteredSkill[] | null>(null);
  const [registrationError, setRegistrationError] = useState("");
  const [registrationBusy, setRegistrationBusy] = useState(false);
  const registrationSequence = useRef(0);
  const [registrationReload, setRegistrationReload] = useState(0);
  const [draft, setDraft] = useState({ name: "", path: "", source: "", version: "" });

  useEffect(() => {
    if (!cwd) return;
    const sequence = ++readSequence.current;
    setLoading(true);
    setReadError("");
    void conversationApi.skills(cwd, reload > 0).then((value) => {
      if (sequence === readSequence.current) setResult(value);
    }).catch((cause: unknown) => {
      if (sequence === readSequence.current) setReadError(errorText(cause));
    }).finally(() => { if (sequence === readSequence.current) setLoading(false); });
    return () => { ++readSequence.current; };
  }, [cwd, reload]);

  useEffect(() => {
    const sequence = ++registrationSequence.current;
    setRegistrationError("");
    void conversationApi.skillRegistrations().then((value) => {
      if (sequence === registrationSequence.current) setRegistrations(value.registrations);
    }).catch((cause: unknown) => { if (sequence === registrationSequence.current) setRegistrationError(errorText(cause)); });
    return () => { ++registrationSequence.current; };
  }, [registrationReload]);

  async function register() {
    if (registrationBusy) return;
    if (!draft.name.trim() || !draft.path.trim() || !draft.source.trim()) return;
    ++registrationSequence.current;
    setRegistrationBusy(true);
    setRegistrationError("");
    try {
      const value = await conversationApi.registerSkill({ name: draft.name.trim(), path: draft.path.trim(), source: draft.source.trim(), ...(draft.version.trim() ? { version: draft.version.trim() } : {}) });
      setRegistrations(value.registrations);
      setDraft({ name: "", path: "", source: "", version: "" });
    } catch (cause) { setRegistrationError(errorText(cause)); }
    finally { setRegistrationBusy(false); }
  }

  async function remove(path: string) {
    if (registrationBusy) return;
    ++registrationSequence.current;
    setRegistrationBusy(true);
    setRegistrationError("");
    try { setRegistrations((await conversationApi.removeSkillRegistration(path)).registrations); }
    catch (cause) { setRegistrationError(errorText(cause)); }
    finally { setRegistrationBusy(false); }
  }

  async function setWorkbenchVisible(entry: RegisteredSkill, inWorkbench: boolean) {
    if (registrationBusy) return;
    ++registrationSequence.current;
    setRegistrationBusy(true);
    setRegistrationError("");
    try {
      setRegistrations((await conversationApi.registerSkill({ ...entry, inWorkbench })).registrations);
      onConfigurationChanged?.();
    } catch (cause) { setRegistrationError(errorText(cause)); }
    finally { setRegistrationBusy(false); }
  }

  const query = search.trim().toLocaleLowerCase();
  async function toggle(path: string, enabled: boolean) {
    if (toggleLock.current || loading || readError || !result?.configWritable) return;
    toggleLock.current = true;
    setToggleBusy(path);
    setToggleError("");
    try { setResult(await conversationApi.setSkillEnabled({ cwd, path, enabled })); }
    catch (cause) { setToggleError(errorText(cause)); setReload((value) => value + 1); }
    finally { toggleLock.current = false; setToggleBusy(""); onConfigurationChanged?.(); }
  }
  const filteredSkills = groupSkills(result?.skills ?? [], query);
  const registrationFor = (skillPath: string) => registrations?.find((entry) => entry.path === skillPath);
  const nativeSection = <section className="settings-service-card" aria-label="当前项目技能">
      <div className="native-skills-panel__heading"><h4>当前项目技能</h4><button className="ghost-button" disabled={!cwd || loading || !!toggleBusy} onClick={() => setReload((value) => value + 1)}>刷新技能</button></div>
      <label className="field-label">项目<WorkbenchSelect label="技能工作目录" disabled={!!toggleBusy} value={cwd} onChange={(value) => { setCwd(value); setResult(null); setToggleError(""); }} options={[...(!cwd ? [{ value: "", label: "请先添加或选择项目" }] : []), ...directories.map(entry => ({ value: entry.cwd, label: `${entry.name}${entry.unavailable ? " · 目录不可用" : ""}`, disabled: entry.unavailable }))]} /></label>
      
      <label className="field-label">搜索技能<input type="search" aria-label="按名称或路径搜索技能" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="输入名称或路径" /></label>
      {result && <p className="muted">共 {result.skills.length} 个技能，显示 {filteredSkills.length} 组。</p>}
      {loading && <p role="status">正在读取技能…</p>}
      {toggleError && <p className="native-skills-panel__error" role="alert">技能启停失败：{toggleError}</p>}
      {readError && <p className="native-skills-panel__error" role="alert">技能读取失败：{readError}{result && "。下方为上次读取结果。"}</p>}
      {result?.errors.map((entry, index) => <p className="native-skills-panel__error" role="alert" key={`${entry.path}:${index}`}>读取失败：{entry.path} — {entry.message}</p>)}
      {mode !== "workbench" && result?.ownershipAudit && <details aria-label="技能端归属核对"><summary>技能端归属核对 · {result.ownershipAudit.state === "checked" ? "已读取声明" : "需要检查来源"}</summary>
        <p>{result.ownershipAudit.reason}</p><p className="muted">来源文件：{result.ownershipAudit.sourceFile}</p>
        {result.ownershipAudit.sha256 && <p className="native-skills-panel__path">SHA-256：{result.ownershipAudit.sha256} · 读取身份：{result.ownershipAudit.fileIdentity}</p>}
        
        {result.ownershipAudit.candidates.filter(entry => entry.state !== "supported").map(entry => <article key={entry.name}><strong>{entry.name}</strong><p>{entry.reason}</p><p>声明支持：{entry.declaredEnds?.join("、") || (entry.declaredEnds ? "未挂载任何端" : "未登记")}</p>
          {entry.sources.map(source => <p key={source.path} className="native-skills-panel__path">{source.path} · {source.enabled === true ? "已启用" : source.enabled === false ? "已停用" : "启用状态未知"}</p>)}
          {entry.sources.length === 1 && <button className="ghost-button" disabled={loading || !!readError || !!toggleBusy || registrationBusy} onClick={() => setDraft({ name: entry.name, path: entry.sources[0].path, source: "当前项目技能清单", version: "" })}>填写登记候选</button>}
          {!entry.sources.length && <p className="muted">请在下方用户登记中填写已核对的实际技能路径。</p>}
        </article>)}
      </details>}
      {result && <div className="native-skills-panel__list">{filteredSkills.map((group) => <article className="native-skills-panel__card" key={group.key}>
        <div className="native-skills-panel__heading"><strong>{group.name}</strong></div>
        {group.description && (group.description.length > 120 ? <details className="native-skills-panel__description"><summary>{group.description.slice(0, 120)}… <span>查看完整说明</span></summary><p>{group.description}</p></details> : <p>{group.description}</p>)}
        {group.note && <p className="muted">{group.note}</p>}
        {group.conflictNames.length > 0 && <p>同名来源冲突：{group.conflictNames.join("、")}。每回合请选择一个来源。</p>}
        {group.sources.map((skill, index) => <div key={`${skill.name}:${skill.path}:${index}`}>
        <div className="native-skills-panel__heading">{group.sources.length > 1 && <strong>{skill.name}</strong>}{mode === "workbench" ? (skill.name !== "animation-effects" && <button className="ghost-button" disabled={registrationBusy || registrations === null || skill.enabled === false || loading || !!readError || !!toggleBusy} onClick={() => void setWorkbenchVisible(registrationFor(skill.path) ?? { name: skill.name, path: skill.path, source: skill.pluginId ?? skill.path }, !registrationFor(skill.path)?.inWorkbench)}>{registrationFor(skill.path)?.inWorkbench ? "从工作台移出" : "加入工作台"}</button>) : skill.scope === "system" || skill.pluginId ? null : !result.configWritable || typeof skill.enabled !== "boolean" ? <span className="native-skills-panel__tag">{skill.enabled === true ? "已启用" : skill.enabled === false ? "已停用" : "状态未知"}</span> : <>{toggleBusy === skill.path && <span className="muted">正在更新…</span>}<label className="sc-switch" title={toggleBusy === skill.path ? "正在更新…" : undefined}><input type="checkbox" role="switch" aria-label={`${skill.enabled ? "停用" : "启用"}技能 ${skill.path}`} checked={skill.enabled === true} disabled={!!toggleBusy || loading || !!readError} onChange={() => void toggle(skill.path, !skill.enabled)} /><span className="sc-switch__track" /></label></>}</div>
        <p className="native-skills-panel__tags"><span className="native-skills-panel__tag">{skill.scope === "system" || skill.pluginId ? "工作台内置" : skill.scope ? scopeLabel[skill.scope] : "来源未知"}</span></p>
        {mode !== "workbench" && <details><summary>来源与使用条件</summary><p className="native-skills-panel__path">{skill.path}</p>
        {result.ownershipAudit?.candidates.filter(entry => entry.name === skill.name).map(entry => <div key={entry.name}><p>端归属声明：{entry.declaredEnds?.join("、") || (entry.declaredEnds ? "未挂载任何端" : "未登记")}</p><p>{entry.reason}</p></div>)}
        {skill.pluginId && <p>所属插件：{skill.pluginId}</p>}
        {skill.dependencies?.tools.length ? <ul>{skill.dependencies.tools.map((dependency, index) => <li key={index}>{dependency.description || dependency.value}<p>{skill.dependencyChecks?.[index]?.reason ?? "使用条件尚未确认"}</p></li>)}</ul> : <p className="muted">没有额外使用条件记录，实际可用性以任务结果为准。</p>}</details>}
        </div>)}
      </article>)}</div>}
      {result && !loading && !readError && !result.skills.length && !result.errors.length && <p className="muted">当前项目未发现技能。</p>}
      {result && result.skills.length > 0 && !filteredSkills.length && <p className="muted">没有匹配的名称或路径。</p>}
    </section>;
  return <div className="native-skills-panel">
    {nativeSection}
    <section className="settings-service-card" aria-label="用户登记技能">
      <div className="native-skills-panel__heading"><h4>用户登记</h4><button className="ghost-button" disabled={registrationBusy} onClick={() => setRegistrationReload((value) => value + 1)}>刷新登记</button></div>
      
      <form className="native-skills-panel__form" onSubmit={(event) => { event.preventDefault(); void register(); }}>
        <label className="field-label">名称<input aria-label="登记技能名称" value={draft.name} required onChange={(event) => setDraft((value) => ({ ...value, name: event.target.value }))} /></label>
        <label className="field-label">技能路径<input aria-label="登记技能路径" value={draft.path} required placeholder="/项目/.agents/skills/技能名/SKILL.md" onChange={(event) => setDraft((value) => ({ ...value, path: event.target.value }))} /></label>
        <label className="field-label">来源<input aria-label="登记技能来源" value={draft.source} required onChange={(event) => setDraft((value) => ({ ...value, source: event.target.value }))} /></label>
        <label className="field-label">版本（可选）<input aria-label="登记技能版本" value={draft.version} onChange={(event) => setDraft((value) => ({ ...value, version: event.target.value }))} /></label>
        <button className="ghost-button" type="submit" disabled={registrationBusy || !draft.name.trim() || !draft.path.trim() || !draft.source.trim()}>保存登记</button>
      </form>
      {registrationError && <p className="native-skills-panel__error" role="alert">登记操作失败：{registrationError}</p>}
      {registrations === null && !registrationError && <p role="status">正在读取登记…</p>}
      {registrations?.map((entry) => <article className="native-skills-panel__card" key={entry.path}>
        <div className="native-skills-panel__heading"><strong>{entry.name}</strong><span>{mode === "workbench" && <button className="ghost-button" disabled={registrationBusy} onClick={() => void setWorkbenchVisible(entry, !entry.inWorkbench)}>{entry.inWorkbench ? "从工作台移出" : "加入工作台"}</button>}<button className="ghost-button" disabled={registrationBusy} aria-label={`移出技能登记${entry.name}`} onClick={() => void remove(entry.path)}>移出登记</button></span></div>
        <p className="muted">{!result || loading || readError ? "项目可用状态待确认" : result.skills.some((skill) => skill.path === entry.path) ? "当前项目已找到" : "当前项目未找到"}</p><details><summary>登记信息</summary><p className="native-skills-panel__path">{entry.path}</p><p className="muted">来源：{sourceText(entry.source)} · 版本：{entry.version || "未登记"}</p></details>
      </article>)}
      {registrations?.length === 0 && !registrationError && <p className="muted">尚无用户登记。</p>}
    </section>
  </div>;
}
