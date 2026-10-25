import test from "node:test";
import assert from "node:assert/strict";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { ProjectSelector } from "./ProjectSelector.js";
import { workbenchApi } from "../lib/workbench-api.js";
import type { BootstrapState } from "../shared/contracts.js";

test("设置项目行打开预览，本人确认后才请求创建，关闭重开读回回执", async () => {
  const { window } = parseHTML("<html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement, Node: window.Node, React, IS_REACT_ACT_ENVIRONMENT: true });
  const old = { preview: workbenchApi.previewProjectInitialization, confirm: workbenchApi.confirmProjectInitialization, receipt: workbenchApi.getProjectInitializationReceipt };
  let confirms = 0, reads = 0;
  const preview = { id: "preview", projectId: "one", projectName: "测试项目", registered: true as const, files: [{ name: "CLAUDE.md" as const, action: "create" as const, content: "规范预览" }, { name: "AGENTS.md" as const, action: "preserve" as const, content: "已有规范保留" }] };
  const receipt = { id: "receipt", projectId: "one", status: "completed" as const, created: [{ name: "CLAUDE.md" as const, sha256: "hash" }], preserved: ["AGENTS.md" as const], createdAt: "now", verified: true };
  workbenchApi.previewProjectInitialization = async id => { assert.equal(id, "one"); return preview; };
  workbenchApi.confirmProjectInitialization = async (id, token) => { assert.equal(id, "one"); assert.equal(token, "preview"); confirms++; return receipt; };
  workbenchApi.getProjectInitializationReceipt = async () => { reads++; return confirms ? receipt : null; };
  const host = window.document.getElementById("root")!;
  const root = createRoot(host);
  const click = async (label: string) => {
    const button = Array.from(host.querySelectorAll("button")).find(b => b.textContent === label);
    assert.ok(button, `缺少按钮 ${label}`);
    await act(async () => { button.dispatchEvent(new window.Event("click", { bubbles: true })); });
  };
  try {
    await act(async () => root.render(<ProjectSelector variant="flat" bootstrap={{ projects: [{ id: "one", name: "测试项目", path: "/project", status: "active" }] } as BootstrapState} selectedProjectId="one" newProjectName="" onSelectProject={() => {}} onNewProjectNameChange={() => {}} onCreateProject={() => {}} />));
    await click("初始化项目规范");
    assert.ok(host.textContent?.includes("规范预览"));
    assert.ok(host.textContent?.includes("已有文件，保留并待审阅"));
    assert.equal(confirms, 0);
    await click("确认创建列出的规范");
    assert.equal(confirms, 1);
    assert.ok(host.textContent?.includes("该次新建：CLAUDE.md；保留原件：AGENTS.md"));
    await click("关闭");
    await click("初始化项目规范");
    assert.equal(reads, 3);
    assert.ok(host.textContent?.includes("上次操作已结束"));
  } finally {
    await act(async () => root.unmount());
    workbenchApi.previewProjectInitialization = old.preview;
    workbenchApi.confirmProjectInitialization = old.confirm;
    workbenchApi.getProjectInitializationReceipt = old.receipt;
  }
});
