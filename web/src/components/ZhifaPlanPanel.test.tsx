import test from "node:test";
import assert from "node:assert/strict";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { ZhifaPlanPanel, groupPlanEntries } from "./ZhifaPlanPanel.js";
import { WorkbenchModal } from "./WorkbenchModal.js";
import { workbenchApi } from "../lib/workbench-api.js";
import type { LocalPlan, PlanEntry, PlanPreview } from "@core/zhifa-planning.js";
import type { LocalDraft } from "@core/zhifa-preparation.js";

test("计划按北京时间日期/平台/账号分组，不随本机时区漂移", () => {
  const entry = (label: string, scheduledAt: string): PlanEntry => ({ draftId: "d1", account: { label, platform: "xiaohongshu", storeGroup: "店铺" }, scheduledAt });
  const groups = groupPlanEntries([entry("乙", "2026-11-02T00:01:00+08:00"), entry("甲", "2026-11-01T23:59:00+08:00"), entry("甲", "2026-11-01T10:00:00+08:00")]);
  assert.deepEqual(groups.map(([key]) => key), ["2026-11-01 · 小红书 · 甲", "2026-11-02 · 小红书 · 乙"]);
  assert.equal(groups[0]![1][0]!.scheduledAt.slice(11, 16), "10:00");
});

test("计划导入报错、分组预览、审批提醒、保存和重开，保持单弹层", async () => {
  const { window } = parseHTML("<html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement, HTMLButtonElement: window.HTMLButtonElement, Node: window.Node, React, IS_REACT_ACT_ENVIRONMENT: true });
  window.HTMLElement.prototype.getBoundingClientRect = () => ({ left: 20, top: 20, bottom: 40, right: 200, height: 20, width: 180, x: 20, y: 20, toJSON: () => ({}) });
  Object.defineProperty(window, "innerWidth", { value: 1280 }); Object.defineProperty(window, "innerHeight", { value: 900 });
  const originals = { list: workbenchApi.listLocalPlans, drafts: workbenchApi.listLocalDrafts, preview: workbenchApi.previewLocalPlan, save: workbenchApi.saveLocalPlan, read: workbenchApi.readLocalPlan };
  const draft = { id: "d1", title: "已有标题" } as LocalDraft;
  const entries: PlanEntry[] = [{ draftId: "d1", account: { label: "本地目标", platform: "xiaohongshu", storeGroup: "本地店铺" }, scheduledAt: "2026-11-01T10:00:00+08:00" }];
  const preview: PlanPreview = { entries, sourceDrafts: ["d1"], validation: { ok: true, approvals: [{ message: "同店铺同主题需审批" }], stats: { warnings: ["主题数量提醒"] } } };
  let stored: LocalPlan | undefined;
  workbenchApi.listLocalPlans = async () => stored ? [stored] : [];
  workbenchApi.listLocalDrafts = async () => [draft];
  workbenchApi.previewLocalPlan = async (_id, input) => { assert.deepEqual(input.entries, entries); return preview; };
  workbenchApi.saveLocalPlan = async (_id, input) => { assert.deepEqual(input.entries, entries); stored = { ...preview, schemaVersion: 1, id: "plan1", projectId: "p1", status: "local", createdAt: "2026-10-17T00:00:00Z" }; return stored; };
  workbenchApi.readLocalPlan = async () => stored!;
  const root = createRoot(document.getElementById("root")!);
  const render = () => root.render(<WorkbenchModal label="本地排期计划" onClose={() => root.render(null)}><ZhifaPlanPanel projectId="p1" drafts={[draft]} initialDraftId="d1" onBack={() => {}} /></WorkbenchModal>);
  function button(text: string) { const found = [...document.querySelectorAll("button")].find((entry) => entry.textContent === text); assert.ok(found, text); return found as HTMLButtonElement; }
  async function importText(value: string) {
    const input = document.querySelector('[aria-label="导入计划 JSON"]') as HTMLInputElement;
    Object.defineProperty(input, "files", { configurable: true, value: [{ size: value.length, text: async () => value }] });
    await act(async () => input.dispatchEvent(new window.Event("change", { bubbles: true })));
  }
  try {
    await act(async () => render());
    assert.match(document.body.textContent!, /未核对远端已有排期/);
    assert.equal(document.querySelectorAll('[role="dialog"]').length, 1);
    await importText("not-json");
    assert.match(document.querySelector('[role="alert"]')?.textContent ?? "", /不是有效 JSON/);
    await importText(JSON.stringify({ entries }));
    assert.equal(document.querySelector('[role="alert"]'), null);
    assert.match(document.querySelector('[aria-label="按日期和账号分组的计划"]')!.textContent!, /2026-11-01 · 小红书 · 本地目标/);
    assert.match(document.body.textContent!, /需审批：同店铺同主题需审批/);
    assert.match(document.body.textContent!, /提醒：主题数量提醒/);
    await act(async () => button("保存本地计划").click());
    assert.equal(stored?.status, "local"); assert.ok(button("已保存本地计划").disabled);
    await act(async () => root.render(null)); await act(async () => render());
    await act(async () => (document.querySelector('[aria-label="已保存计划"]') as HTMLButtonElement).click());
    await act(async () => (document.querySelector('[role="option"]') as HTMLButtonElement).click());
    assert.equal(document.querySelectorAll('[role="dialog"]').length, 1);
    assert.ok(button("已保存本地计划").disabled);
  } finally {
    await act(async () => root.unmount());
    workbenchApi.listLocalPlans = originals.list; workbenchApi.listLocalDrafts = originals.drafts; workbenchApi.previewLocalPlan = originals.preview; workbenchApi.saveLocalPlan = originals.save; workbenchApi.readLocalPlan = originals.read;
  }
});
