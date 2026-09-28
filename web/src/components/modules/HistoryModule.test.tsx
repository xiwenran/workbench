import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { createRoot } from "react-dom/client";
import { act } from "react";
import { parseHTML } from "linkedom";

import { HistoryModule } from "./HistoryModule.js";
import { workbenchApi } from "../../lib/workbench-api.js";
import type { BootstrapState } from "../../shared/contracts.js";

function createBootstrap(): BootstrapState {
  return {
    settings: {
      projectRoot: "/tmp/projects",
      providers: [],
      imageProviders: [],
      extensions: []
    },
    environment: {
      tools: {
        bun: { installed: true, path: "/usr/bin/bun" },
        node: { installed: true, path: "/usr/bin/node" },
        chrome: { installed: true, path: "/Applications/Google Chrome.app" }
      },
      providers: { readyCount: 0, totalCount: 0, items: [] },
      imageProviders: { readyCount: 0, totalCount: 0, items: [] },
      overall: { readyForOnboarding: true }
    },
    projects: [
      {
        id: "p1",
        name: "项目一",
        path: "/tmp/projects/one",
        status: "active",
        primaryLanguage: "zh-CN",
        createdAt: "",
        updatedAt: "",
        lastOpenedAt: ""
      }
    ],
    groups: [],
    screenshotBase: "/tmp/screenshots",
    tasks: [],
    extensions: [],
    vendoredSkills: {
      baoyuImageGen: {
        available: true,
        kind: "cli",
        entryPath: "",
        isStub: false,
        layout: { scripts: true, prompts: true, references: true }
      },
      baoyuImagine: {
        available: true,
        kind: "cli",
        entryPath: "",
        isStub: false,
        layout: { scripts: true, prompts: true, references: true }
      }
    }
  };
}

function setupDom() {
  const { window } = parseHTML("<html><body></body></html>");
  globalThis.window = window as typeof globalThis.window;
  globalThis.document = window.document;
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: window.navigator
  });
  globalThis.HTMLElement = window.HTMLElement;
  globalThis.HTMLButtonElement = window.HTMLButtonElement;
  globalThis.Event = window.Event;
  globalThis.MouseEvent = window.MouseEvent;
  globalThis.Node = window.Node;
  globalThis.getComputedStyle = window.getComputedStyle
    ? window.getComputedStyle.bind(window)
    : (() => ({}) as CSSStyleDeclaration);
  globalThis.React = React;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    cb(0);
    return 0;
  }) as typeof window.requestAnimationFrame;
  window.cancelAnimationFrame = (() => undefined) as typeof window.cancelAnimationFrame;
  const host = window.document.createElement("div");
  window.document.body.append(host);
  return { window, host };
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
  });
}

test("HistoryModule 加载并展示当前项目的生成记录，按时间倒序合并成一条时间线", async () => {
  const originalList = workbenchApi.listProjectArtifacts;
  workbenchApi.listProjectArtifacts = async () => [
    {
      kind: "visual",
      id: "baoyu-xhs-images::2000",
      skillName: "baoyu-xhs-images",
      timestamp: 2000,
      imagePaths: ["/tmp/projects/one/visuals/baoyu-xhs-images-2000-1.png", "/tmp/projects/one/visuals/baoyu-xhs-images-2000-2.png"],
      promptPaths: ["/tmp/projects/one/visuals/prompt-baoyu-xhs-images-2000-1.md"],
      pptxPaths: []
    },
    {
      kind: "visual",
      id: "baoyu-cover-image::1000",
      skillName: "baoyu-cover-image",
      timestamp: 1000,
      imagePaths: ["/tmp/projects/one/visuals/baoyu-cover-image-1000-1.png"],
      promptPaths: ["/tmp/projects/one/visuals/prompt-baoyu-cover-image-1000-1.md"],
      pptxPaths: []
    }
  ];

  const { host } = setupDom();
  const root = createRoot(host);
  let continuedId = "";

  await act(async () => {
    root.render(
      <HistoryModule
        bootstrap={createBootstrap()}
        selectedProjectId="p1"
        onShowToast={() => undefined}
        onError={() => undefined}
        onContinueEditing={(item) => { continuedId = item.id; }}
      />
    );
  });
  await flush();
  await flush();

  const rows = host.querySelectorAll(".history-row");
  assert.equal(rows.length, 2);
  // 第一条是最新的（xhs，×2 张）
  assert.match(rows[0]!.textContent ?? "", /小红书卡片/);
  assert.match(rows[0]!.textContent ?? "", /×2/);
  assert.match(rows[1]!.textContent ?? "", /封面图/);
  const continueButton = Array.from(rows[0]!.querySelectorAll("button")).find((button) => button.textContent === "继续编辑");
  assert.ok(continueButton);
  await act(async () => { continueButton.dispatchEvent(new window.Event("click", { bubbles: true })); });
  assert.equal(continuedId, "baoyu-xhs-images::2000");

  await act(async () => {
    root.unmount();
  });
  workbenchApi.listProjectArtifacts = originalList;
});

test("HistoryModule 删除一条记录：先弹确认，确认后调用 trashProjectArtifact 并从列表移除", async () => {
  const originalList = workbenchApi.listProjectArtifacts;
  const originalTrash = workbenchApi.trashProjectArtifact;
  workbenchApi.listProjectArtifacts = async () => [
    {
      kind: "visual",
      id: "baoyu-cover-image::1000",
      skillName: "baoyu-cover-image",
      timestamp: 1000,
      imagePaths: ["/tmp/projects/one/visuals/baoyu-cover-image-1000-1.png"],
      promptPaths: ["/tmp/projects/one/visuals/prompt-baoyu-cover-image-1000-1.md"],
      pptxPaths: ["/tmp/projects/one/visuals/baoyu-cover-image-1000-1.pptx"],
      editPath: "/tmp/projects/one/visuals/edit-baoyu-cover-image-1000.json"
    }
  ];
  const trashCalls: { projectId: string; paths: string[] }[] = [];
  workbenchApi.trashProjectArtifact = async (input) => {
    trashCalls.push(input);
    return { trashed: input.paths, failed: [] };
  };

  const { host } = setupDom();
  const root = createRoot(host);

  await act(async () => {
    root.render(
      <HistoryModule
        bootstrap={createBootstrap()}
        selectedProjectId="p1"
        onShowToast={() => undefined}
        onError={() => undefined}
      />
    );
  });
  await flush();
  await flush();

  assert.equal(host.querySelectorAll(".history-row").length, 1);

  const deleteBtn = host.querySelector(".history-row__delete") as HTMLButtonElement;
  assert.ok(deleteBtn);
  await act(async () => {
    deleteBtn.dispatchEvent(new window.Event("click", { bubbles: true }));
  });
  await flush();

  const confirmBtn = window.document.querySelector(".studio-btn-danger-lg") as HTMLButtonElement;
  assert.ok(confirmBtn);
  await act(async () => {
    confirmBtn.dispatchEvent(new window.Event("click", { bubbles: true }));
  });
  await flush();
  await flush();

  assert.equal(trashCalls.length, 1);
  assert.equal(trashCalls[0]?.projectId, "p1");
  assert.deepEqual(trashCalls[0]?.paths, [
    "/tmp/projects/one/visuals/baoyu-cover-image-1000-1.png",
    "/tmp/projects/one/visuals/prompt-baoyu-cover-image-1000-1.md",
    "/tmp/projects/one/visuals/baoyu-cover-image-1000-1.pptx",
    "/tmp/projects/one/visuals/edit-baoyu-cover-image-1000.json"
  ]);
  assert.equal(host.querySelectorAll(".history-row").length, 0);

  await act(async () => {
    root.unmount();
  });
  workbenchApi.listProjectArtifacts = originalList;
  workbenchApi.trashProjectArtifact = originalTrash;
});

test("HistoryModule 将只有 PPTX 的视觉记录显示为已完成", async () => {
  const originalList = workbenchApi.listProjectArtifacts;
  workbenchApi.listProjectArtifacts = async () => [{
    kind: "visual",
    id: "baoyu-slide-deck::2000",
    skillName: "baoyu-slide-deck",
    timestamp: 2000,
    imagePaths: [],
    promptPaths: [],
    pptxPaths: ["/tmp/projects/one/visuals/baoyu-slide-deck-2000-1.pptx"]
  }];
  const { host } = setupDom();
  const root = createRoot(host);
  await act(async () => {
    root.render(<HistoryModule bootstrap={createBootstrap()} selectedProjectId="p1" onShowToast={() => undefined} onError={() => undefined} />);
  });
  await flush();
  await flush();

  assert.match(host.textContent ?? "", /PPT 幻灯片/);
  assert.match(host.textContent ?? "", /已完成/);
  assert.doesNotMatch(host.textContent ?? "", /未生成完成/);

  await act(async () => { root.unmount(); });
  workbenchApi.listProjectArtifacts = originalList;
});
