import { useEffect, useRef, useState } from "react";
import type { NativeSkill, NativeSkillsResult, RegisteredSkill } from "@core/conversation-types.js";
import type { BootstrapState, WorkspaceDirectory } from "../../shared/contracts.js";
import { conversationApi } from "../../lib/conversation-api.js";
import { ConversationModule } from "./ConversationModule.js";
import { AnimationEffectsGallery } from "../AnimationEffectsGallery.js";
import { WorkbenchModal } from "../WorkbenchModal.js";
import { WorkbenchSelect } from "../WorkbenchSelect.js";
import { ModuleIcon } from "../ModuleIcon.js";
import { PluginList } from "../PluginList.js";

// 内部页面与「新建分类」用含空字符的标识；登记校验拒绝空字符，用户分类不会与之重名。
const ANIMATION = "\0animation";
const PLUGINS = "\0plugins";
const NEW_CATEGORY = "\0new";
const RESERVED_NAMES = ["动画效果", "插件"];
const DEFAULT_CATEGORIES = ["绘图技能", "视频技能", "文案技能"];
const animationPin = { name: "animation-effects" };
const errorText = (cause: unknown) => cause instanceof Error ? cause.message : String(cause);
const builtIn = (skill?: NativeSkill) => skill?.scope === "system" || Boolean(skill?.pluginId);

function AddSkillModal({ skills, registrations, categories, initialCategory, onClose, onAdded }: {
  skills: NativeSkill[]; registrations: RegisteredSkill[]; categories: string[]; initialCategory: string;
  onClose: () => void; onAdded: (category: string) => void;
}) {
  const added = new Set(registrations.filter((entry) => entry.inWorkbench).map((entry) => entry.path));
  const candidates = skills.filter((skill) => skill.name !== animationPin.name && !added.has(skill.path));
  const [path, setPath] = useState(candidates[0]?.path ?? "");
  const [category, setCategory] = useState(initialCategory);
  const [newCategory, setNewCategory] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const skill = candidates.find((entry) => entry.path === path);
  const target = category === NEW_CATEGORY ? newCategory.trim() : category;
  const missing = skill?.dependencyChecks?.filter((check) => check.status === "missing") ?? [];
  async function add() {
    if (!skill || !target || busy) return;
    if (RESERVED_NAMES.includes(target)) { setError(`「${target}」已是工作台页面名称，请换一个分类名`); return; }
    if (missing.length) { setError(`缺少使用条件：${missing.map((check) => check.reason).join("；")}`); return; }
    setBusy(true);
    setError("");
    try {
      const existing = registrations.find((entry) => entry.path === skill.path);
      await conversationApi.registerSkill({ ...(existing ?? { name: skill.name, path: skill.path, source: skill.pluginId ?? "本机技能" }), inWorkbench: true, category: target });
      onAdded(target);
    } catch (cause) { setError(errorText(cause)); setBusy(false); }
  }
  return <WorkbenchModal label="添加技能" onClose={onClose}><div className="skill-modal">
    <label className="field-label">技能<WorkbenchSelect label="选择技能" value={path} disabled={busy || !candidates.length} onChange={(value) => { setPath(value); setError(""); }} options={candidates.length ? candidates.map((entry) => ({ value: entry.path, label: entry.name })) : [{ value: "", label: "没有可加入的技能" }]} /></label>
    {skill?.description && <p className="skill-modal__text">{skill.description}</p>}
    <label className="field-label">放入分类<WorkbenchSelect label="放入分类" value={category} disabled={busy} onChange={setCategory} options={[...categories.map((entry) => ({ value: entry, label: entry })), { value: NEW_CATEGORY, label: "新建分类…" }]} /></label>
    {category === NEW_CATEGORY && <label className="field-label">分类名称<input aria-label="新分类名称" maxLength={40} value={newCategory} onChange={(event) => setNewCategory(event.target.value)} /></label>}
    {error && <p className="native-skills-panel__error" role="alert">{error}</p>}
    <div className="skill-modal__actions"><button type="button" className="ghost-button" onClick={onClose}>取消</button><button type="button" className="primary-button" disabled={busy || !skill || !target} onClick={() => void add()}>{busy ? "正在加入…" : "检查并加入"}</button></div>
  </div></WorkbenchModal>;
}

export function SkillsModule({ bootstrap, workspaceDirectories, selectedProjectId, skillConfigurationRevision, onSkillConfigurationChanged }: { bootstrap: BootstrapState | null; workspaceDirectories: WorkspaceDirectory[]; selectedProjectId: string; skillConfigurationRevision: number; onSkillConfigurationChanged?: () => void; }) {
  const cwd = bootstrap?.settings.projectRoot || workspaceDirectories.find((entry) => entry.status === "available")?.cwd || "";
  const [registrations, setRegistrations] = useState<RegisteredSkill[]>([]);
  const [inventory, setInventory] = useState<NativeSkillsResult | null>(null);
  const [inventoryError, setInventoryError] = useState("");
  const [registrationError, setRegistrationError] = useState("");
  const [error, setError] = useState("");
  const [tab, setTab] = useState(ANIMATION);
  const [selectedPath, setSelectedPath] = useState("");
  const [insertTextRequest, setInsertTextRequest] = useState<{ requestId: string; text: string } | null>(null);
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState(false);
  const [localRevision, setLocalRevision] = useState(0);
  const sequence = useRef(0);
  const changed = () => { setLocalRevision((value) => value + 1); onSkillConfigurationChanged?.(); };
  useEffect(() => {
    const current = ++sequence.current;
    void Promise.allSettled([conversationApi.skillRegistrations(), cwd ? conversationApi.skills(cwd, false) : Promise.reject(new Error("尚未设置项目保存位置，请先在设置中选择"))])
      .then(([value, skills]) => {
        if (current !== sequence.current) return;
        if (value.status === "fulfilled") { setRegistrations(value.value.registrations); setRegistrationError(""); }
        else setRegistrationError(errorText(value.reason));
        if (skills.status === "fulfilled") { setInventory(skills.value); setInventoryError(""); }
        else { setInventory(null); setInventoryError(errorText(skills.reason)); }
      });
  }, [cwd, skillConfigurationRevision, localRevision]);

  const added = registrations.filter((entry) => entry.inWorkbench && entry.name !== animationPin.name);
  const categories = [...new Set([...DEFAULT_CATEGORIES, ...added.map((entry) => entry.category ?? "其他技能")])];
  const inTab = added.filter((entry) => (entry.category ?? "其他技能") === tab);
  const selected = inTab.find((entry) => entry.path === selectedPath) ?? inTab[0];
  const native = inventory?.skills.find((skill) => skill.path === selected?.path);

  async function toggle(skill: NativeSkill) {
    if (busy || !inventory?.configWritable) return;
    setBusy(true);
    setError("");
    try { setInventory(await conversationApi.setSkillEnabled({ cwd, path: skill.path, enabled: !skill.enabled })); onSkillConfigurationChanged?.(); }
    // 写入可能已生效而回读失败：丢弃旧状态并重新读取，避免按旧开关再次提交。
    catch (cause) { setError(errorText(cause)); setInventory(null); changed(); }
    finally { setBusy(false); }
  }
  async function removeFromWorkbench(entry: RegisteredSkill) {
    if (busy) return;
    setBusy(true);
    setError("");
    try { setRegistrations((await conversationApi.registerSkill({ ...entry, inWorkbench: false })).registrations); onSkillConfigurationChanged?.(); }
    catch (cause) { setError(errorText(cause)); }
    finally { setBusy(false); }
  }
  const pick = (next: string) => { setTab(next); setSelectedPath(""); setInsertTextRequest(null); };
  const detail = selected && <div className="skill-detail">
    <div className="skill-row skill-row--detail"><ModuleIcon kind="skills" /><div className="skill-row__text"><strong>{selected.name}</strong><small>{native?.name ?? selected.name}</small></div>
      {!native ? <span className="native-skills-panel__tag">{inventoryError ? "状态待确认" : inventory ? "未找到" : "读取中"}</span>
        : builtIn(native) || typeof native.enabled !== "boolean" || !inventory?.configWritable ? <span className="native-skills-panel__tag">{builtIn(native) ? "工作台内置" : native.enabled === true ? "已启用" : native.enabled === false ? "已停用" : "状态未知"}</span>
        : <label className="sc-switch"><input type="checkbox" role="switch" aria-label={`${native.enabled ? "停用" : "启用"}技能 ${selected.name}`} checked={native.enabled} disabled={busy} onChange={() => void toggle(native)} /><span className="sc-switch__track" /></label>}
    </div>
    {native?.description && <p className="skill-detail__text">{native.description}</p>}
    <button type="button" className="skill-row__link" disabled={busy} onClick={() => void removeFromWorkbench(selected)}>从扩展技能移出</button>
  </div>;

  return <div className="third-party-skills skills-page">
    <nav className="skills-page__tabs" aria-label="技能分类">
      <div className="studio-settings-tabs" role="tablist">{[ANIMATION, ...categories].map((entry) => <button key={entry} type="button" role="tab" aria-selected={tab === entry} className={tab === entry ? "is-active" : ""} onClick={() => pick(entry)}>{entry === ANIMATION ? "动画效果" : entry}</button>)}</div>
      <button type="button" className="third-party-skills__add" onClick={() => setAdding(true)}>＋ 添加技能</button>
      <button type="button" className={`skills-page__plugins${tab === PLUGINS ? " is-active" : ""}`} onClick={() => pick(PLUGINS)}>插件</button>
    </nav>
    {[error, registrationError && `已加入的技能读取失败：${registrationError}`, tab !== ANIMATION && tab !== PLUGINS && inventoryError && `本机技能清单读取失败：${inventoryError}`].filter((text): text is string => Boolean(text)).map((text) => <p key={text} className="native-skills-panel__error skills-page__error" role="alert">{text}</p>)}
    {tab === ANIMATION ? <div className="third-party-skills__body">
      <AnimationEffectsGallery onChoose={(effect) => setInsertTextRequest({ requestId: crypto.randomUUID(), text: `请使用动画效果 #${effect.id}「${effect.name["zh-Hans"]}」制作或修改画面：` })} />
      <div className="third-party-skills__conversation"><ConversationModule embedded active bootstrap={bootstrap} workspaceDirectories={workspaceDirectories} selectedProjectId={selectedProjectId} skillConfigurationRevision={skillConfigurationRevision} pinnedSkill={animationPin} insertTextRequest={insertTextRequest} composerPlaceholder="从上方预览卡挑选效果，选中的编号会带入会话。描述要制作或修改的画面…" /></div>
    </div> : tab === PLUGINS ? <div className="skills-page__single"><PluginList onChanged={changed} /></div>
    : <div className="skills-page__split">
      <div className="skills-page__list">{inTab.map((entry) => <button key={entry.path} type="button" className={`skills-page__item${entry === selected ? " is-active" : ""}`} onClick={() => setSelectedPath(entry.path)}><strong>{entry.name}</strong><small>{inventory?.skills.find((skill) => skill.path === entry.path)?.name ?? entry.name}</small></button>)}
        {!inTab.length && <p className="muted">这个分类还没有技能。</p>}</div>
      <div className="skills-page__detail">{detail}</div>
    </div>}
    {adding && <AddSkillModal skills={inventory?.skills ?? []} registrations={registrations} categories={categories} initialCategory={categories.includes(tab) ? tab : categories[0]} onClose={() => setAdding(false)} onAdded={(category) => { setAdding(false); changed(); pick(category); }} />}
  </div>;
}
