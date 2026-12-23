import test from "node:test";
import assert from "node:assert/strict";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { ZhifaBackupPanel } from "./ZhifaBackupPanel.js";
import { workbenchApi } from "../lib/workbench-api.js";

test("Rust 桌面版提供项目排期备份导出及导入选择", async () => {
  const { window } = parseHTML("<html><body><div id='root'></div></body></html>");
  Object.assign(window, { __TAURI_INTERNALS__: { invoke: async () => { throw new Error("未使用原生命令"); } } });
  Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement, Node: window.Node, React, IS_REACT_ACT_ENVIRONMENT: true });
  const root = createRoot(document.getElementById("root")!);
  try {
    await act(async () => root.render(<>
      <ZhifaBackupPanel slot="export" projectId="p" onRestored={async () => {}} />
      <ZhifaBackupPanel slot="import" projectId="p" onRestored={async () => {}} />
    </>));
    assert.equal([...document.querySelectorAll("button")].some(button => button.textContent === "导出" && !button.disabled), true);
    assert.ok(document.querySelector('input[type="file"]'));
  } finally {
    await act(async () => root.unmount());
    delete window.__TAURI_INTERNALS__;
  }
});

test("迁移入口先预览、明确关闭其他实例后恢复，成功才刷新", async () => {
  const { window } = parseHTML("<html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement, Node: window.Node, React, IS_REACT_ACT_ENVIRONMENT: true });
  const original = { preview: workbenchApi.previewZhifaBackup, restore: workbenchApi.restoreZhifaBackup };
  let restores = 0, refreshed = 0, events = 0;
  workbenchApi.previewZhifaBackup = async (projectId, backup) => { assert.equal(projectId, "p"); assert.deepEqual(backup, { fixture: true }); return { previewId: "fixture-preview", expiresAt: Date.now() + 300000, files: 3, media: 1, facts: 2, warnings: ["恢复后重新授权"] }; };
  workbenchApi.restoreZhifaBackup = async (projectId, previewId) => { assert.equal(projectId, "p"); assert.equal(previewId, "fixture-preview"); restores++; return { restored: true, recoveryPath: "fixture-recovery", requiresAuthorization: true }; };
  window.addEventListener("tuyan:zhifa-workspace-restored", () => { events++; });
  const root = createRoot(document.getElementById("root")!);
  try {
    await act(async () => root.render(<ZhifaBackupPanel projectId="p" onRestored={async () => { refreshed++; }} />));
    const input = document.querySelector('[aria-label="导入发布排期备份"]')!;
    Object.defineProperty(input, "files", { configurable: true, value: [{ size: 20, text: async () => '{"fixture":true}' }] });
    await act(async () => input.dispatchEvent(new window.Event("change", { bubbles: true })));
    const button = [...document.querySelectorAll("button")].find(element => element.textContent === "确认恢复发布管理迁移备份") as HTMLButtonElement;
    assert.ok(button); assert.equal(restores, 0); assert.equal(button.disabled, true);
    const checkbox = document.querySelector('input[type="checkbox"]') as HTMLInputElement;
    checkbox.checked = true;
    await act(async () => { const key = Object.keys(checkbox).find(key => key.startsWith("__reactProps"))!; (checkbox as unknown as Record<string, { onChange(event: unknown): void }>)[key].onChange({ target: { checked: true } }); });
    assert.equal(button.disabled, false);
    await act(async () => button.click());
    assert.equal(restores, 1); assert.equal(refreshed, 1); assert.equal(events, 1);
    assert.match(document.body.textContent || "", /fixture-recovery/);
  } finally { await act(async () => root.unmount()); workbenchApi.previewZhifaBackup = original.preview; workbenchApi.restoreZhifaBackup = original.restore; }
});

test("会话与数据·导入备份分块：发布排期迁移备份同样先预览、明确关闭其他实例后恢复，成功才刷新", async () => {
  const { window } = parseHTML("<html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement, Node: window.Node, React, IS_REACT_ACT_ENVIRONMENT: true });
  const original = { preview: workbenchApi.previewZhifaBackup, restore: workbenchApi.restoreZhifaBackup };
  let restores = 0, refreshed = 0, events = 0;
  workbenchApi.previewZhifaBackup = async (projectId, backup) => { assert.equal(projectId, "p"); assert.deepEqual(backup, { fixture: true }); return { previewId: "fixture-preview", expiresAt: Date.now() + 300000, files: 3, media: 1, facts: 2, warnings: ["恢复后重新授权"] }; };
  workbenchApi.restoreZhifaBackup = async (projectId, previewId) => { assert.equal(projectId, "p"); assert.equal(previewId, "fixture-preview"); restores++; return { restored: true, recoveryPath: "fixture-recovery", requiresAuthorization: true }; };
  window.addEventListener("tuyan:zhifa-workspace-restored", () => { events++; });
  const root = createRoot(document.getElementById("root")!);
  try {
    await act(async () => root.render(<ZhifaBackupPanel slot="import" projectId="p" onRestored={async () => { refreshed++; }} />));
    const input = document.querySelector('[aria-label="导入发布排期备份"]')!;
    Object.defineProperty(input, "files", { configurable: true, value: [{ size: 20, text: async () => '{"fixture":true}' }] });
    await act(async () => input.dispatchEvent(new window.Event("change", { bubbles: true })));
    const button = [...document.querySelectorAll("button")].find(element => element.textContent === "确认恢复发布管理迁移备份") as HTMLButtonElement;
    assert.ok(button); assert.equal(restores, 0); assert.equal(button.disabled, true);
    const checkbox = document.querySelector('input[type="checkbox"]') as HTMLInputElement;
    checkbox.checked = true;
    await act(async () => { const key = Object.keys(checkbox).find(key => key.startsWith("__reactProps"))!; (checkbox as unknown as Record<string, { onChange(event: unknown): void }>)[key].onChange({ target: { checked: true } }); });
    assert.equal(button.disabled, false);
    await act(async () => button.click());
    assert.equal(restores, 1); assert.equal(refreshed, 1); assert.equal(events, 1);
    assert.match(document.body.textContent || "", /fixture-recovery/);
  } finally { await act(async () => root.unmount()); workbenchApi.previewZhifaBackup = original.preview; workbenchApi.restoreZhifaBackup = original.restore; }
});
