import test from "node:test";
import assert from "node:assert/strict";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { ZhifaDraftPanel } from "./ZhifaDraftPanel.js";
import { workbenchApi } from "../lib/workbench-api.js";
import { projectContentApi } from "../lib/project-content-api.js";
import type { LocalDraft } from "@core/zhifa-preparation.js";

test("本地草稿弹窗预览、调序、保存和关闭重开", async () => {
  const { window } = parseHTML("<html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement, HTMLButtonElement: window.HTMLButtonElement, Node: window.Node, React, IS_REACT_ACT_ENVIRONMENT: true });
  window.HTMLElement.prototype.getBoundingClientRect = () => ({ left: 20, top: 20, bottom: 40, right: 200, height: 20, width: 180, x: 20, y: 20, toJSON: () => ({}) });
  Object.defineProperty(window, "innerWidth", { value: 1280 });
  Object.defineProperty(window, "innerHeight", { value: 900 });
  const original = { preview: workbenchApi.previewLocalDraft, list: workbenchApi.listLocalDrafts, save: workbenchApi.saveLocalDraft, read: workbenchApi.readLocalDraft, contents: projectContentApi.list };
  const images = [0, 1].map((imageIndex) => ({ artifactId: "a1", imageIndex, path: "/tmp/page" + imageIndex + ".png", name: "page" + imageIndex + ".png" }));
  let stored: LocalDraft | undefined;
  workbenchApi.previewLocalDraft = async () => ({ images, title: "", body: "", coverIndex: 0 });
  workbenchApi.listLocalDrafts = async () => stored ? [stored] : [];
  workbenchApi.saveLocalDraft = async (_id, input) => {
    stored = { schemaVersion: 1, id: "draft1", projectId: "p1", artifactId: input.artifactId, createdAt: new Date().toISOString(), title: input.title ?? "", body: input.body ?? "", images: input.imageIndexes!.map((index) => images[index]!), coverIndex: input.coverIndex ?? 0 };
    return stored;
  };
  workbenchApi.readLocalDraft = async () => stored!;
  projectContentApi.list = async () => [];
  const host = document.getElementById("root")!;
  const root = createRoot(host);
  function button(text: string) { const found = [...document.querySelectorAll("button")].find((entry) => entry.textContent === text); assert.ok(found, text); return found as HTMLButtonElement; }
  try {
    await act(async () => root.render(<ZhifaDraftPanel projectId="p1" artifactId="a1" onClose={() => root.render(null)} />));
    assert.equal(document.querySelectorAll(".zhifa-draft-panel__images img").length, 2);
    assert.equal((document.querySelector('[aria-label="草稿标题"]') as HTMLInputElement).value, "");
    await act(async () => button("后移").click());
    await act(async () => button("保存本地草稿").click());
    assert.equal(stored?.images[0]?.imageIndex, 1);
    assert.equal(stored?.coverIndex, 1);
    assert.ok(button("已保存本地草稿").disabled);
    await act(async () => (document.querySelector('[aria-label="关闭弹窗"]') as HTMLButtonElement).click());
    assert.equal(document.querySelector('[role="dialog"]'), null);
    await act(async () => root.render(<ZhifaDraftPanel projectId="p1" artifactId="a1" onClose={() => root.render(null)} />));
    await act(async () => (document.querySelector('[aria-label="已保存草稿"]') as HTMLButtonElement).click());
    const option = document.querySelector('[role="option"]') as HTMLButtonElement;
    assert.ok(option);
    await act(async () => option.click());
    assert.equal(document.querySelectorAll('[role="dialog"]').length, 1);
    assert.match(document.querySelector(".zhifa-draft-panel__images")!.textContent!, /图片 2 · 封面/);
  } finally {
    await act(async () => root.unmount());
    workbenchApi.previewLocalDraft = original.preview; workbenchApi.listLocalDrafts = original.list; workbenchApi.saveLocalDraft = original.save; workbenchApi.readLocalDraft = original.read; projectContentApi.list = original.contents;
  }
});
