import { useEffect, useState } from "react";
import { knowledgeApi } from "../lib/knowledge-api.js";
import { KnowledgeLibraryPanel } from "./KnowledgeLibraryPanel.js";
import { KnowledgeInitializePanel } from "./KnowledgeInitializePanel.js";
import { LarkConnectionPanel } from "./LarkConnectionPanel.js";

export function KnowledgeSettings() {
  const [source, setSource] = useState<"obsidian" | "feishu">("obsidian");
  const [rules, setRules] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    setLoaded(false); setError(""); setNotice("");
    void knowledgeApi.usageRules(source).then((value) => { if (active) { setRules(value.rules); setLoaded(true); } }).catch((cause) => { if (active) setError(String(cause)); });
    return () => { active = false; };
  }, [source]);
  return <div className="knowledge-settings">
    <div className="knowledge-settings__tabs" role="tablist" aria-label="知识库来源"><button role="tab" aria-selected={source === "obsidian"} disabled={busy} onClick={() => setSource("obsidian")}>Obsidian 知识库</button><button role="tab" aria-selected={source === "feishu"} disabled={busy} onClick={() => setSource("feishu")}>飞书知识库</button></div>
    <section><h3>规则管理</h3><p>{source === "obsidian" ? "连接并启用知识库后，已保存规则用于新建创作会话。" : "飞书规则可先保存，云端知识库流程后续接入。"}</p><label>整理与保存规则<textarea aria-label="知识库整理与保存规则" value={rules} disabled={!loaded || busy} onChange={(event) => { setRules(event.target.value); setNotice(""); }} placeholder="说明内容组织方式、文件命名与保存要求…" rows={5}/></label><button className="primary-button" disabled={!loaded || busy} onClick={() => {
      setBusy(true); setError(""); setNotice("");
      void knowledgeApi.saveUsageRules(rules, source).then((value) => { setRules(value.rules); setNotice(source === "obsidian" ? "规则已保存；知识库启用且可用时，新建会话生效。" : "飞书规则已保存，云端知识库流程尚未接入。"); }).catch((cause) => setError(String(cause))).finally(() => setBusy(false));
    }}>{busy ? "正在保存…" : "保存规则"}</button>{notice && <p role="status">{notice}</p>}{error && <p role="alert">{error}</p>}</section>
    {source === "obsidian" ? <><KnowledgeLibraryPanel /><KnowledgeInitializePanel /></> : <><LarkConnectionPanel /><section><h3>飞书知识库</h3><p>飞书账号与授权状态可在上方检查。云端知识库连接与新建尚未接入，当前不会创建或修改云端内容。</p></section></>}
  </div>;
}
