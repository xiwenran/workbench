import { useEffect, useState } from "react";
import type { RegisteredSkill } from "@core/conversation-types.js";
import type { BootstrapState, WorkspaceDirectory } from "../../shared/contracts.js";
import { conversationApi } from "../../lib/conversation-api.js";
import { ConversationModule } from "./ConversationModule.js";
import { AnimationEffectsGallery } from "../AnimationEffectsGallery.js";
import { NativeSkillsPanel } from "../NativeSkillsPanel.js";
import { WorkbenchModal } from "../WorkbenchModal.js";
import "../../animation-effects.css";

type SkillEntry = { id: string; name: string; source: string; pinnedSkill: { name: string; path?: string }; gallery: boolean };
const animationSkill: SkillEntry = { id: "animation-effects", name: "动画效果", source: "Motion Prompt · Shohei Ohtaki · MIT", pinnedSkill: { name: "animation-effects" }, gallery: true };

export function SkillsModule({ bootstrap, workspaceDirectories, selectedProjectId, skillConfigurationRevision }: { bootstrap: BootstrapState | null; workspaceDirectories: WorkspaceDirectory[]; selectedProjectId: string; skillConfigurationRevision: number; }) {
  const [registrations, setRegistrations] = useState<RegisteredSkill[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [selectedId, setSelectedId] = useState(animationSkill.id);
  const [insertTextRequest, setInsertTextRequest] = useState<{ requestId: string; text: string } | null>(null);
  const [adding, setAdding] = useState(false);
  const [localRevision, setLocalRevision] = useState(0);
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
  const selected = entries.find((entry) => entry.id === selectedId) ?? animationSkill;
  return <div className="studio-settings-shell third-party-skills">
    <nav className="studio-settings-nav third-party-skills__nav" aria-label="扩展技能">
      {entries.map((entry) => <button key={entry.id} type="button" className={`cc-tool-card studio-settings-nav__item${selected.id === entry.id ? " is-active" : ""}`} onClick={() => { setSelectedId(entry.id); setInsertTextRequest(null); }}><span className="cc-tool-card__body"><span className="cc-tool-card__name">{entry.name}</span></span></button>)}
      {loading && <p role="status">正在读取已加入的技能…</p>}
      {error && <p role="alert">技能列表读取失败：{error}</p>}
      <button type="button" className="third-party-skills__add" onClick={() => setAdding(true)}>＋ 添加技能</button>
    </nav>
    <main className="studio-settings-main"><header className="studio-settings-main__header"><h2>{selected.name}</h2></header><div className="studio-settings-main__body third-party-skills__body">
      {selected.gallery ? <AnimationEffectsGallery onChoose={(effect) => setInsertTextRequest({ requestId: crypto.randomUUID(), text: `请使用动画效果 #${effect.id}「${effect.name["zh-Hans"]}」制作或修改画面：` })} /> : <p className="third-party-skills__empty">来源：{selected.source}</p>}
      {selected.gallery && <div className="third-party-skills__conversation"><ConversationModule key={selected.id} embedded active bootstrap={bootstrap} workspaceDirectories={workspaceDirectories} selectedProjectId={selectedProjectId} skillConfigurationRevision={skillConfigurationRevision} pinnedSkill={selected.pinnedSkill} insertTextRequest={insertTextRequest} composerPlaceholder={selected.gallery ? "从上方预览卡挑选效果，选中的编号会带入会话。描述要制作或修改的画面…" : `描述要让「${selected.name}」完成的内容…`} /></div>}
    </div></main>
    {adding && <WorkbenchModal label="添加技能到工作台" onClose={() => setAdding(false)}><NativeSkillsPanel mode="workbench" bootstrap={bootstrap} workspaceDirectories={workspaceDirectories} onConfigurationChanged={() => setLocalRevision(value => value + 1)} /></WorkbenchModal>}
  </div>;
}
