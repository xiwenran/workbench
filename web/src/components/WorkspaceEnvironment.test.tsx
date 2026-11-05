import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import { ConversationInspector, InspectorTabs } from "./ConversationInspector.js";
import { WorkspaceEnvironment } from "./WorkspaceEnvironment.js";
import type { EnvironmentSnapshot } from "../lib/workspace-environment-api.js";

const snapshot: EnvironmentSnapshot = {
  cwd: "/work/xhsbj", git: true, changedFiles: 2, insertions: 4, deletions: 1,
  files: [{ path: "keep.txt", status: "M" }], branch: "main", detached: false, upstream: "main",
  ahead: 1, behind: 0, branches: ["main"], primaryWorktree: "/work/xhsbj",
  worktrees: [
    { path: "/work/xhsbj", branch: "main", detached: false, current: true },
    { path: "/work/fix-auth", branch: "fix-auth", detached: false, current: false }
  ]
};

async function mount(node: React.ReactNode) {
  const { window } = parseHTML("<html><body></body></html>");
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:" } });
  window.document.oninput = null;
  Object.assign(globalThis, { window, document: window.document, React, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, HTMLSelectElement: window.HTMLSelectElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  const host = window.document.createElement("div");
  window.document.body.append(host);
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(host);
  await act(async () => root.render(node));
  return { host, root, window };
}

test("环境信息展示变更、提交范围和工作树", async () => {
  const commits: string[] = [];
  const removed: Array<[string, boolean]> = [];
  const ui = await mount(<WorkspaceEnvironment snapshot={snapshot} loading={false} error="" notice="" busy="" records={3} sessionBusy={false} sources={["image.png"]} onClose={() => {}} onRefresh={() => {}} onOpen={() => {}} onCommit={(message) => commits.push(message)} onPush={() => {}} onSwitch={() => {}} onCreateWorktree={() => {}} onUseWorktree={() => {}} onRemoveWorktree={async (path, force) => { removed.push([path, force]); if (!force) throw new Error("该工作树包含未提交变更。强制移除会使这些变更丢失。"); }} onAddFiles={() => {}} />);
  try {
    assert.match(ui.host.textContent!, /2 \+4 -1/);
    assert.match(ui.host.textContent!, /3 条/);
    assert.match(ui.host.textContent!, /提交会纳入这个仓库里全部未提交的改动/);
    const commitButton = () => [...ui.host.querySelectorAll("button")].find((button) => button.textContent === "提交全部") as HTMLButtonElement;
    assert.equal(commitButton().disabled, true);
    const input = ui.host.querySelector('[aria-label="提交说明"]') as HTMLInputElement;
    input.type = "text";
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "记录环境"); input.dispatchEvent(new window.Event("input", { bubbles: true })); });
    assert.equal(commitButton().disabled, false);
    await act(async () => commitButton().click());
    assert.deepEqual(commits, ["记录环境"]);
    const remove = [...ui.host.querySelectorAll("button")].find((button) => button.textContent === "删除" && !(button as HTMLButtonElement).disabled) as HTMLButtonElement;
    await act(async () => remove.click());
    assert.deepEqual(removed, [["/work/fix-auth", false]]);
    assert.match(ui.host.textContent!, /确认删除/);
  } finally { await act(async () => ui.root.unmount()); }
});

test("检查器在文件、任务、预览和用量之间切换", async () => {
  const tabs: string[] = [];
  const ui = await mount(<><InspectorTabs tab="preview" onTab={(tab) => tabs.push(tab)} /><ConversationInspector tab="usage" onTab={() => {}} onClose={() => {}} files={[]} onOpenFile={() => {}} task={null} usage={{ last: { totalTokens: 12 }, total: { totalTokens: 40 } }} busy={false} /></>);
  try {
    assert.deepEqual([...ui.host.querySelectorAll('[role="tab"]')].map((node) => node.textContent), ["文件", "任务", "预览", "用量", "文件", "任务", "预览", "用量"]);
    await act(async () => (ui.host.querySelector('[role="tab"]') as HTMLButtonElement).click());
    assert.deepEqual(tabs, ["files"]);
    assert.match(ui.host.textContent!, /最近一轮 12 token/);
    assert.match(ui.host.textContent!, /本会话累计 40 token/);
  } finally { await act(async () => ui.root.unmount()); }
});
