import { useState } from "react";
import type { BootstrapState, WorkspaceDirectory } from "../../shared/contracts.js";
import { NativeSkillsPanel } from "../NativeSkillsPanel.js";
import { ConversationNativePanel } from "../ConversationNativePanel.js";
export function SkillsModule({ bootstrap, workspaceDirectories, onChanged }: { bootstrap: BootstrapState | null; workspaceDirectories: WorkspaceDirectory[]; onChanged: () => void }) {
  const [tab, setTab] = useState<"skills" | "plugins">("skills");
  return <div className="studio-settings-shell"><nav className="studio-settings-nav" aria-label="技能管理"><button className={`studio-settings-nav__item${tab === "skills" ? " is-active" : ""}`} onClick={() => setTab("skills")}>技能</button><button className={`studio-settings-nav__item${tab === "plugins" ? " is-active" : ""}`} onClick={() => setTab("plugins")}>插件</button></nav><main className="studio-settings-main"><header className="studio-settings-main__header"><h2>{tab === "skills" ? "技能" : "插件"}</h2></header><div className="studio-settings-main__body">{tab === "skills" ? <NativeSkillsPanel bootstrap={bootstrap} workspaceDirectories={workspaceDirectories} onConfigurationChanged={onChanged} /> : <ConversationNativePanel threadId="" initialAction="plugins" groups={["插件"]} embedded onClose={() => {}} onThread={() => {}} onRefresh={onChanged} onReview={async () => {}} />}</div></main></div>;
}
