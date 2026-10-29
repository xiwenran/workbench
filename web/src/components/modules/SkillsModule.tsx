import { useEffect, useState } from "react";
import type { RegisteredSkill } from "@core/conversation-types.js";
import type { BootstrapState, WorkspaceDirectory } from "../../shared/contracts.js";
import { conversationApi } from "../../lib/conversation-api.js";
import { ConversationModule } from "./ConversationModule.js";
import { AnimationEffectsGallery } from "../AnimationEffectsGallery.js";
import { NativeSkillsPanel } from "../NativeSkillsPanel.js";
import { WorkbenchModal } from "../WorkbenchModal.js";
import { ConversationNativePanel } from "../ConversationNativePanel.js";
import "../../animation-effects.css";

type SkillEntry = { id: string; name: string; source: string; pinnedSkill: { name: string; path?: string }; gallery: boolean };
const MANAGE_ID = "manage";
const animationSkill: SkillEntry = { id: "animation-effects", name: "动画效果", source: "Motion Prompt · Shohei Ohtaki · MIT", pinnedSkill: { name: "animation-effects" }, gallery: true };

export function SkillsModule({ bootstrap, workspaceDirectories, selectedProjectId, skillConfigurationRevision, onSkillConfigurationChanged }: { bootstrap: BootstrapState | null; workspaceDirectories: WorkspaceDirectory[]; selectedProjectId: string; skillConfigurationRevision: number; onSkillConfigurationChanged?: () => void; }) {
  const [registrations, setRegistrations] = useState<RegisteredSkill[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [selectedId, setSelectedId] = useState(animationSkill.id);
  const [insertTextRequest, setInsertTextRequest] = useState<{ requestId: string; text: string } | null>(null);
  const [adding, setAdding] = useState(false);
  const [localRevision, setLocalRevision] = useState(0);
  const [manageTab, setManageTab] = useState<"skills" | "plugins">("skills");
  const changed = () => { setLocalRevision(value => value + 1); onSkillConfigurationChanged?.(); };
  useEffect(() => {
    let active = true;
    setLoading(true);
    setError("");
    void conversationApi.skillRegistrations().then((value) => { if (active) setRegistrations(value.registrations); })
      .catch((cause) => { if (active) setError(cause instanceof Error ? cause.message : String(cause)); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [skillConfigurationRevision, localRevision]);
  const entries: SkillEntry[] = [animationSkill, ...registrations.filter((entry) => entry.inWorkbench && entry.name !== animationSkill.pinnedSkill.name).map((entry) => ({ id: entry.path, name: entry.name, source: entry.source, pinnedSkill: { name: entry.name, path: entry.path }, gallery: false }))];
  const managing = selectedId === MANAGE_ID;
  const selected = entries.find((entry) => entry.id === selectedId) ?? animationSkill;
  return <div className="studio-settings-shell third-party-skills">
    <nav className="studio-settings-nav third-party-skills__nav" aria-label="扩展技能">
      {entries.map((entry) => <button key={entry.id} type="button" className={`cc-tool-card studio-settings-nav__item${!managing && selected.id === entry.id ? " is-active" : ""}`} onClick={() => { setSelectedId(entry.id); setInsertTextRequest(null); }}><span className="cc-tool-card__body"><span className="cc-tool-card__name">{entry.name}</span></span></button>)}
      {loading && <p role="status">正在读取已加入的技能…</p>}
      {error && <p role="alert">技能列表读取失败：{error}</p>}
      <button type="button" className="third-party-skills__add" onClick={() => setAdding(true)}>＋ 添加技能</button>
      <button type="button" className={`cc-tool-card studio-settings-nav__item third-party-skills__manage${managing ? " is-active" : ""}`} onClick={() => { setSelectedId(MANAGE_ID); setInsertTextRequest(null); }}><span className="cc-tool-card__body"><span className="cc-tool-card__name">技能管理</span></span></button>
    </nav>
    {managing ? <main className="studio-settings-main"><header className="studio-settings-main__header"><h2>技能管理</h2></header><div className="studio-settings-main__body third-party-skills__body">
      <div className="studio-settings-tabs"><button type="button" className={manageTab === "skills" ? "is-active" : ""} onClick={() => setManageTab("skills")}>技能</button><button type="button" className={manageTab === "plugins" ? "is-active" : ""} onClick={() => setManageTab("plugins")}>插件</button></div>
      {manageTab === "skills" ? <NativeSkillsPanel bootstrap={bootstrap} workspaceDirectories={workspaceDirectories} onConfigurationChanged={changed} /> : <ConversationNativePanel threadId="" initialAction="plugins" groups={["插件"]} embedded onClose={() => {}} onThread={() => {}} onRefresh={changed} onReview={async () => {}} />}
    </div></main> : <main className="studio-settings-main"><header className="studio-settings-main__header"><h2>{selected.name}</h2></header><div className="studio-settings-main__body third-party-skills__body">
      {selected.gallery ? <AnimationEffectsGallery onChoose={(effect) => setInsertTextRequest({ requestId: crypto.randomUUID(), text: `请使用动画效果 #${effect.id}「${effect.name["zh-Hans"]}」制作或修改画面：` })} /> : <p className="third-party-skills__empty">来源：{selected.source}</p>}
      {selected.gallery && <div className="third-party-skills__conversation"><ConversationModule key={selected.id} embedded active bootstrap={bootstrap} workspaceDirectories={workspaceDirectories} selectedProjectId={selectedProjectId} skillConfigurationRevision={skillConfigurationRevision} pinnedSkill={selected.pinnedSkill} insertTextRequest={insertTextRequest} composerPlaceholder={selected.gallery ? "从上方预览卡挑选效果，选中的编号会带入会话。描述要制作或修改的画面…" : `描述要让「${selected.name}」完成的内容…`} /></div>}
    </div></main>}
    {adding && <WorkbenchModal label="添加技能到工作台" onClose={() => setAdding(false)}><NativeSkillsPanel mode="workbench" bootstrap={bootstrap} workspaceDirectories={workspaceDirectories} onConfigurationChanged={changed} /></WorkbenchModal>}
  </div>;
}
