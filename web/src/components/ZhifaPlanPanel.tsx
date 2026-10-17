import { useEffect, useState } from "react";
import type { LocalDraft } from "@core/zhifa-preparation.js";
import type { LocalPlan, PlanEntry, PlanPreview } from "@core/zhifa-planning.js";
import { workbenchApi } from "../lib/workbench-api.js";
import { WorkbenchSelect } from "./WorkbenchSelect.js";

export function groupPlanEntries(entries: PlanEntry[]) {
  const groups = new Map<string, PlanEntry[]>();
  for (const entry of [...entries].sort((a, b) => a.scheduledAt.localeCompare(b.scheduledAt))) {
    const key = `${entry.scheduledAt.slice(0, 10)} · ${entry.account.platform === "xiaohongshu" ? "小红书" : "抖音"} · ${entry.account.label}`;
    groups.set(key, [...groups.get(key) ?? [], entry]);
  }
  return [...groups];
}

// 由草稿弹层承载，始终只有一个 WorkbenchModal。
export function ZhifaPlanPanel({ projectId, drafts: initialDrafts, initialDraftId, onBack }: { projectId: string; drafts: LocalDraft[]; initialDraftId: string; onBack: () => void }) {
  const [drafts, setDrafts] = useState(initialDrafts);
  const [entries, setEntries] = useState<PlanEntry[]>([]);
  const [draftId, setDraftId] = useState(initialDraftId);
  const [account, setAccount] = useState("");
  const [storeGroup, setStoreGroup] = useState("");
  const [platform, setPlatform] = useState<"xiaohongshu" | "douyin">("xiaohongshu");
  const [time, setTime] = useState("");
  const [plans, setPlans] = useState<LocalPlan[]>([]);
  const [preview, setPreview] = useState<PlanPreview>();
  const [savedId, setSavedId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    setBusy(true);
    void Promise.all([workbenchApi.listLocalPlans(projectId), workbenchApi.listLocalDrafts(projectId, "")]).then(([value, savedDrafts]) => { if (active) { setPlans(value); setDrafts(savedDrafts); } }).catch((cause) => { if (active) setError(String(cause instanceof Error ? cause.message : cause)); }).finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, [projectId]);
  function change(next: PlanEntry[]) { setEntries(next); setPreview(undefined); setSavedId(""); setError(""); }
  async function act(action: () => Promise<void>) {
    setBusy(true); setError("");
    try { await action(); } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  }
  return <div className="zhifa-draft-panel zhifa-plan-panel">
    <button type="button" disabled={busy} onClick={onBack}>返回草稿</button>
    <p>本地排期预览，未核对远端已有排期。时间均为北京时间（UTC+8）。</p>
    <p>账号名称与店铺分组仅用于本地计划，不表示账号已连接。文案和图片沿用已保存草稿；校验只覆盖本计划，其他本地计划未合并检查。</p>
    <p>同一来源作品的草稿按同一主题检查；不同作品中的相似主题仍需人工核对。</p>
    {error && <p role="alert">{error}</p>}
    {plans.length > 0 && <WorkbenchSelect label="已保存计划" value={savedId} displayLabel={savedId ? "已保存的本地计划" : "重新打开计划"} disabled={busy} options={plans.map((plan) => ({ value: plan.id, label: `${plan.entries.length} 条 · ${new Date(plan.createdAt).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })}` }))} onChange={(id) => void act(async () => { const plan = await workbenchApi.readLocalPlan(projectId, id); setEntries(plan.entries); setPreview(plan); setSavedId(plan.id); })} />}
    <WorkbenchSelect label="计划草稿" value={draftId} disabled={busy} options={drafts.map((draft) => ({ value: draft.id, label: draft.title || "未填写标题" }))} onChange={setDraftId} />
    <WorkbenchSelect label="目标平台" value={platform} disabled={busy} options={[{ value: "xiaohongshu", label: "小红书" }, { value: "douyin", label: "抖音" }]} onChange={(value) => setPlatform(value as typeof platform)} />
    <label>目标账号名称<input aria-label="目标账号名称" disabled={busy} value={account} onChange={(event) => setAccount(event.target.value)} /></label>
    <label>店铺分组<input aria-label="店铺分组" disabled={busy} value={storeGroup} onChange={(event) => setStoreGroup(event.target.value)} placeholder="同一店铺填写相同名称" /></label>
    <label>北京时间<input aria-label="北京时间" type="datetime-local" step="60" disabled={busy} value={time} onChange={(event) => setTime(event.target.value)} /></label>
    <button type="button" disabled={busy || !draftId || !account.trim() || !storeGroup.trim() || !time} onClick={() => change([...entries, { draftId, account: { label: account.trim(), platform, storeGroup: storeGroup.trim() }, scheduledAt: `${time.slice(0, 16)}:00+08:00` }])}>加入计划</button>
    <label>导入计划 JSON<input aria-label="导入计划 JSON" type="file" accept=".json,application/json" disabled={busy} onChange={(event) => {
      const file = event.target.files?.[0];
      if (!file) return;
      void act(async () => {
        if (file.size > 1024 * 1024) throw new Error("计划文件须小于 1 MB");
        let input: unknown;
        try { input = JSON.parse(await file.text()); } catch { throw new Error("计划文件不是有效 JSON"); }
        const result = await workbenchApi.previewLocalPlan(projectId, input as { entries: PlanEntry[] });
        setEntries(result.entries); setPreview(result); setSavedId("");
      });
      event.target.value = "";
    }} /></label>
    <details><summary>查看计划文件格式</summary><p>entries 数组中的每条记录包含 draftId、account（label、platform、storeGroup）和带 +08:00 的 scheduledAt；草稿须属于当前项目。</p></details>
    <div aria-label="按日期和账号分组的计划">{groupPlanEntries(entries).map(([key, group]) => <section key={key}><h3>{key}</h3><ul>{group.map((entry) => <li key={entries.indexOf(entry)}>{entry.scheduledAt.slice(11, 16)} · {drafts.find((draft) => draft.id === entry.draftId)?.title || "已保存草稿"}<button type="button" disabled={busy} onClick={() => change(entries.filter((candidate) => candidate !== entry))}>移除</button></li>)}</ul></section>)}</div>
    {preview && <div role="status"><p>{preview.validation.approvals.length ? "本地校验完成，存在需审批项" : "本地校验通过"}；未提交远端。</p>{preview.validation.stats.warnings.map((warning, index) => <p key={index}>提醒：{warning}</p>)}{preview.validation.approvals.map((approval, index) => <p key={index}>需审批：{approval.message || JSON.stringify(approval)}</p>)}</div>}
    <div className="zhifa-plan-panel__actions"><button type="button" disabled={busy || !entries.length} onClick={() => void act(async () => setPreview(await workbenchApi.previewLocalPlan(projectId, { entries })))}>校验本地计划</button><button type="button" className="studio-btn-primary" disabled={busy || !entries.length || Boolean(savedId)} onClick={() => void act(async () => { const plan = await workbenchApi.saveLocalPlan(projectId, { entries }); setPlans([plan, ...plans]); setPreview(plan); setSavedId(plan.id); })}>{busy ? "正在处理…" : savedId ? "已保存本地计划" : "保存本地计划"}</button></div>
  </div>;
}
