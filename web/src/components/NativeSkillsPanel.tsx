import { useEffect, useRef, useState } from "react";
import type { NativeSkillsResult, RegisteredSkill, WorkspaceDirectory } from "@core/conversation-types.js";
import type { BootstrapState } from "../shared/contracts.js";
import { conversationApi } from "../lib/conversation-api.js";
import { groupSkills } from "../lib/skill-groups.js";

const scopeLabel = { user: "用户", repo: "项目", system: "系统", admin: "管理员" };
const errorText = (cause: unknown) => cause instanceof Error ? cause.message : String(cause);

export function NativeSkillsPanel({ bootstrap, workspaceDirectories, onConfigurationChanged }: {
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
  const nativeSection = <section aria-label="原生技能清单">
      <div className="native-skills-panel__heading"><h4>当前目录的原生技能</h4><button className="ghost-button" disabled={!cwd || loading || !!toggleBusy} onClick={() => setReload((value) => value + 1)}>刷新技能</button></div>
      <label className="field-label">工作目录<select aria-label="技能工作目录" disabled={!!toggleBusy} value={cwd} onChange={(event) => { setCwd(event.target.value); setResult(null); setToggleError(""); }}>
        {!cwd && <option value="">请先添加或选择项目目录</option>}
        {directories.map((entry) => <option key={entry.cwd} value={entry.cwd} disabled={entry.unavailable}>{entry.name} · {entry.cwd}{entry.unavailable ? " · 目录不可用" : ""}</option>)}
      </select></label>
      <p className="muted">由 Codex 读取当前目录可发现的技能。版本未由原生清单提供；启用状态未知时会明确标注。</p>
      <label className="field-label">搜索技能<input type="search" aria-label="按名称或路径搜索技能" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="输入名称或路径" /></label>
      {result && <p className="muted">共 {result.skills.length} 项，显示 {filteredSkills.length} 项（按说明归组）。</p>}
      {loading && <p role="status">正在读取技能…</p>}
      {result && !result.configWritable && <p className="muted">当前连接只读；启停需要图言内置引擎。</p>}
      {toggleError && <p className="native-skills-panel__error" role="alert">技能启停失败：{toggleError}</p>}
      {readError && <p className="native-skills-panel__error" role="alert">技能读取失败：{readError}{result && "。下方为上次读取结果。"}</p>}
      {result?.errors.map((entry, index) => <p className="native-skills-panel__error" role="alert" key={`${entry.path}:${index}`}>读取失败：{entry.path} — {entry.message}</p>)}
      {result && <div className="native-skills-panel__list">{filteredSkills.map((group) => <article className="native-skills-panel__card" key={group.key}>
        <div className="native-skills-panel__heading"><strong>{group.name}</strong></div>
        {group.description && (group.description.length > 120 ? <details className="native-skills-panel__description"><summary>{group.description.slice(0, 120)}… <span>查看完整说明</span></summary><p>{group.description}</p></details> : <p>{group.description}</p>)}
        {group.note && <p className="muted">{group.note}</p>}
        {group.conflictNames.length > 0 && <p>同名来源冲突：{group.conflictNames.join("、")}。每回合请选择一个来源。</p>}
        {group.sources.map((skill, index) => <div key={`${skill.name}:${skill.path}:${index}`}>
        <div className="native-skills-panel__heading">{group.sources.length > 1 && <strong>{skill.name}</strong>}<span>{skill.enabled === true ? "已启用" : skill.enabled === false ? "已停用" : "启用状态未知"}</span><button className="ghost-button" disabled={!result.configWritable || !!toggleBusy || loading || !!readError || typeof skill.enabled !== "boolean"} aria-label={`${skill.enabled ? "停用" : "启用"}技能 ${skill.path}`} onClick={() => void toggle(skill.path, !skill.enabled)}>{toggleBusy === skill.path ? "正在更新…" : skill.enabled === false ? "启用" : "停用"}</button></div>
        <p className="native-skills-panel__path">{skill.path}</p>
        <p className="muted">来源：{skill.scope ? scopeLabel[skill.scope] : "未知"}{skill.pluginId ? ` · 插件：${skill.pluginId}` : ""}</p>
        {skill.dependencies?.tools.length ? <div><p className="muted">运行前置条件</p><ul>{skill.dependencies.tools.map((dependency, index) => <li key={index}>{dependency.type}：{dependency.value}{dependency.description ? ` · ${dependency.description}` : ""}{dependency.transport ? ` · ${dependency.transport}` : ""}{dependency.command ? ` · ${dependency.command}` : ""}{dependency.url ? ` · ${dependency.url}` : ""}<p>{skill.dependencyChecks?.[index]?.reason ?? "依赖声明，尚未核验"}</p>{skill.dependencyChecks?.[index]?.executablePath && <p className="native-skills-panel__path">{skill.dependencyChecks[index].executablePath}</p>}</li>)}</ul></div> : <p className="muted">未声明运行依赖；技能整体可用性尚未核验。</p>}
        </div>)}
      </article>)}</div>}
      {result && !loading && !readError && !result.skills.length && !result.errors.length && <p className="muted">当前目录未发现原生技能。</p>}
      {result && result.skills.length > 0 && !filteredSkills.length && <p className="muted">没有匹配的名称或路径。</p>}
    </section>;
  return <div className="native-skills-panel">
    <section aria-label="用户登记技能">
      <div className="native-skills-panel__heading"><h4>用户登记</h4><button className="ghost-button" disabled={registrationBusy} onClick={() => setRegistrationReload((value) => value + 1)}>刷新登记</button></div>
      <p className="muted">保存名称、路径、来源与可选版本信息。登记不会复制文件或访问来源；只有本次原生发现的技能才能作为调用项。</p>
      <form className="native-skills-panel__form" onSubmit={(event) => { event.preventDefault(); void register(); }}>
        <label className="field-label">名称<input aria-label="登记技能名称" value={draft.name} required onChange={(event) => setDraft((value) => ({ ...value, name: event.target.value }))} /></label>
        <label className="field-label">SKILL.md 完整本地路径<input aria-label="登记技能路径" value={draft.path} required placeholder="/项目/.agents/skills/技能名/SKILL.md" onChange={(event) => setDraft((value) => ({ ...value, path: event.target.value }))} /></label>
        <label className="field-label">来源<input aria-label="登记技能来源" value={draft.source} required onChange={(event) => setDraft((value) => ({ ...value, source: event.target.value }))} /></label>
        <label className="field-label">版本（可选）<input aria-label="登记技能版本" value={draft.version} onChange={(event) => setDraft((value) => ({ ...value, version: event.target.value }))} /></label>
        <button className="ghost-button" type="submit" disabled={registrationBusy || !draft.name.trim() || !draft.path.trim() || !draft.source.trim()}>保存登记</button>
      </form>
      {registrationError && <p className="native-skills-panel__error" role="alert">登记操作失败：{registrationError}</p>}
      {registrations === null && !registrationError && <p role="status">正在读取登记…</p>}
      {registrations?.map((entry) => <article className="native-skills-panel__card" key={entry.path}>
        <div className="native-skills-panel__heading"><strong>{entry.name}</strong><button className="ghost-button" disabled={registrationBusy} aria-label={`移出技能登记${entry.name}`} onClick={() => void remove(entry.path)}>移出登记</button></div>
        <p className="native-skills-panel__path">{entry.path}</p><p className="muted">来源：{entry.source} · 版本：{entry.version || "未登记"} · {!result || loading || readError ? "本次发现状态未确认" : result.skills.some((skill) => skill.path === entry.path) ? "本次原生已发现" : "本次原生未发现"}</p>
      </article>)}
      {registrations?.length === 0 && !registrationError && <p className="muted">尚无用户登记。</p>}
    </section>
    {nativeSection}
  </div>;
}
