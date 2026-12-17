import { useEffect, useId, useRef, useState } from "react";
import type { NativeSkill, NativeSkillsResult } from "@core/conversation-types.js";
import type { BootstrapState, WorkspaceDirectory } from "../../shared/contracts.js";
import { conversationApi } from "../../lib/conversation-api.js";
import { SKILL_CATEGORIES, skillCategory } from "../../lib/skill-categories.js";
import { ConversationModule } from "./ConversationModule.js";
import { ModuleAiDrawer, ModuleAiDrawerTrigger } from "../ModuleAiDrawer.js";
import { AnimationEffectsGallery } from "../AnimationEffectsGallery.js";
import { ModuleIcon } from "../ModuleIcon.js";
import { PluginList } from "../PluginList.js";
import { ConfirmDialog } from "../ConfirmDialog.js";

const ANIMATION = "动画效果";
const PLUGINS = "插件";
const animationPin = { name: "animation-effects" };
const errorText = (cause: unknown) => cause instanceof Error ? cause.message : String(cause);
const builtIn = (skill: NativeSkill) => skill.scope === "system" || Boolean(skill.pluginId);

export function SkillsModule({ bootstrap, workspaceDirectories, selectedProjectId, skillConfigurationRevision, onSkillConfigurationChanged }: { bootstrap: BootstrapState | null; workspaceDirectories: WorkspaceDirectory[]; selectedProjectId: string; skillConfigurationRevision: number; onSkillConfigurationChanged?: () => void; }) {
  const cwd = bootstrap?.settings.projectRoot || workspaceDirectories.find((entry) => entry.status === "available")?.cwd || "";
  const [inventory, setInventory] = useState<NativeSkillsResult | null>(null);
  const [inventoryError, setInventoryError] = useState("");
  const [error, setError] = useState("");
  const [tab, setTab] = useState<string>(ANIMATION);
  const [aiOpen, setAiOpen] = useState(false);
  const drawerId = useId();
  const [selectedPath, setSelectedPath] = useState("");
  const [insertTextRequest, setInsertTextRequest] = useState<{ requestId: string; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const [pendingDelete, setPendingDelete] = useState<NativeSkill | null>(null);
  const sequence = useRef(0);
  useEffect(() => {
    const current = ++sequence.current;
    if (!cwd) { setInventory(null); setInventoryError("尚未设置项目保存位置，请先在设置中选择"); return; }
    void conversationApi.skills(cwd, reload > 0)
      .then((value) => { if (current === sequence.current) { setInventory(value); setInventoryError(""); } })
      .catch((cause) => { if (current === sequence.current) { setInventory(null); setInventoryError(errorText(cause)); } });
  }, [cwd, skillConfigurationRevision, reload]);

  const skills = (inventory?.skills ?? []).filter((skill) => skill.name !== animationPin.name);
  const inTab = skills.filter((skill) => skillCategory(skill) === tab);
  const selected = inTab.find((skill) => skill.path === selectedPath) ?? inTab[0];

  async function toggle(skill: NativeSkill) {
    if (busy || !inventory?.configWritable) return;
    setBusy(true);
    setError("");
    try { setInventory(await conversationApi.setSkillEnabled({ cwd, path: skill.path, enabled: !skill.enabled })); onSkillConfigurationChanged?.(); }
    // 写入可能已生效而回读失败：丢弃旧状态并重新读取，避免按旧开关再次提交。
    catch (cause) { setError(`技能启停失败：${errorText(cause)}`); setInventory(null); setReload((value) => value + 1); onSkillConfigurationChanged?.(); }
    finally { setBusy(false); }
  }
  async function remove(skill: NativeSkill) {
    setPendingDelete(null);
    if (busy) return;
    setBusy(true);
    setError("");
    try { setInventory(await conversationApi.trashSkill({ cwd, path: skill.path })); setSelectedPath(""); onSkillConfigurationChanged?.(); }
    catch (cause) { setError(`删除技能失败：${errorText(cause)}`); setReload((value) => value + 1); }
    finally { setBusy(false); }
  }
  const pick = (next: string) => { setTab(next); setSelectedPath(""); setInsertTextRequest(null); };
  const state = (skill: NativeSkill) => builtIn(skill) ? "工作台内置" : skill.enabled === true ? "已启用" : skill.enabled === false ? "已停用" : "状态未知";
  const detail = selected && <div className="skill-detail">
    <div className="skill-row skill-row--detail"><ModuleIcon kind="skills" /><div className="skill-row__text"><strong>{selected.name}</strong><small>{state(selected)}</small></div>
      {builtIn(selected) || typeof selected.enabled !== "boolean" || !inventory?.configWritable ? null
        : <label className="sc-switch"><input type="checkbox" role="switch" aria-label={`${selected.enabled ? "停用" : "启用"}技能 ${selected.name}`} checked={selected.enabled} disabled={busy} onChange={() => void toggle(selected)} /><span className="sc-switch__track" /></label>}
    </div>
    {selected.description && <p className="skill-detail__text">{selected.description}</p>}
    {selected.scope === "user" && !selected.pluginId && <div className="skill-detail__actions"><button type="button" className="ghost-button skill-detail__delete" disabled={busy} onClick={() => setPendingDelete(selected)}>删除技能</button></div>}
  </div>;

  return <div className="third-party-skills skills-page">
    <nav className="skills-page__tabs" aria-label="技能分类">
      <div className="studio-settings-tabs" role="tablist">{[ANIMATION, ...SKILL_CATEGORIES].map((entry) => <button key={entry} type="button" role="tab" aria-selected={tab === entry} className={tab === entry ? "is-active" : ""} onClick={() => pick(entry)}>{entry}</button>)}</div>
      <div className="skills-page__actions">
        <button type="button" className={`skills-page__plugins${tab === PLUGINS ? " is-active" : ""}`} onClick={() => pick(PLUGINS)}>插件</button>
        {tab === ANIMATION && <ModuleAiDrawerTrigger open={aiOpen} controls={drawerId} onToggle={() => setAiOpen((value) => !value)} />}
      </div>
    </nav>
    {[error, tab !== ANIMATION && tab !== PLUGINS && inventoryError && `技能读取失败：${inventoryError}`].filter((text): text is string => Boolean(text)).map((text) => <p key={text} className="native-skills-panel__error skills-page__error" role="alert">{text}</p>)}
    {tab === ANIMATION ? <ModuleAiDrawer
      id={drawerId}
      open={aiOpen}
      onOpenChange={setAiOpen}
      active={tab === ANIMATION}
      title="动画效果 · AI 助手"
      storageKey="workbench:skills-animation:ai-drawer-width"
      assistant={<div className="third-party-skills__conversation"><ConversationModule embedded active={tab === ANIMATION && aiOpen} bootstrap={bootstrap} workspaceDirectories={workspaceDirectories} selectedProjectId={selectedProjectId} skillConfigurationRevision={skillConfigurationRevision} pinnedSkill={animationPin} insertTextRequest={insertTextRequest} composerPlaceholder="从左侧预览卡挑选效果，选中的编号会带入会话。描述要制作或修改的画面…" /></div>}
    >
      <div className="third-party-skills__body">
        <AnimationEffectsGallery onChoose={(effect) => { setAiOpen(true); setInsertTextRequest({ requestId: crypto.randomUUID(), text: `请使用动画效果 #${effect.id}「${effect.name["zh-Hans"]}」制作或修改画面：` }); }} />
      </div>
    </ModuleAiDrawer> : tab === PLUGINS ? <div className="skills-page__single"><PluginList onChanged={onSkillConfigurationChanged} /></div>
    : <div className="skills-page__split">
      <div className="skills-page__list">{inTab.map((skill) => <button key={skill.path} type="button" className={`skills-page__item${skill === selected ? " is-active" : ""}`} onClick={() => setSelectedPath(skill.path)}><strong>{skill.name}</strong><small>{state(skill)}</small></button>)}
        {inventory && !inTab.length && <p className="muted">这个分类暂时没有技能。</p>}
        {!inventory && !inventoryError && <p role="status">正在读取技能…</p>}</div>
      <div className="skills-page__detail">{detail}</div>
    </div>}
    {pendingDelete && <ConfirmDialog open title={`删除「${pendingDelete.name}」`} variant="danger" confirmLabel="删除"
      message="技能会移到废纸篓，可从废纸篓恢复。共用这个技能目录的工具也将无法使用它。如果它是链接，只移走链接，原文件保留。"
      onCancel={() => setPendingDelete(null)} onConfirm={() => void remove(pendingDelete)} />}
  </div>;
}
