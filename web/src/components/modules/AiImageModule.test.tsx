import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { act } from "react";
import { parseHTML } from "linkedom";

import { AiImageModule } from "./AiImageModule.js";
import { workbenchApi } from "../../lib/workbench-api.js";
import type { BootstrapState } from "../../shared/contracts.js";

function createBootstrap(): BootstrapState {
  return {
    settings: {
      projectRoot: "/projects",
      providers: [],
      imageProviders: [{ id: "codex", kind: "codex-cli", label: "Codex 本机订阅" }],
      extensions: []
    },
    environment: {
      tools: { bun: { installed: false }, node: { installed: true }, chrome: { installed: true } },
      providers: { readyCount: 0, totalCount: 0, items: [] },
      imageProviders: { readyCount: 1, totalCount: 1, items: [] },
      overall: { readyForOnboarding: true }
    },
    projects: [{
      id: "p1", name: "项目一", path: "/projects/one", status: "active", primaryLanguage: "zh-CN",
      createdAt: "", updatedAt: "", lastOpenedAt: ""
    }],
    groups: [], screenshotBase: "", tasks: [], extensions: [],
    vendoredSkills: {
      baoyuImageGen: { available: false, kind: "cli", entryPath: "", isStub: false, layout: { scripts: false, prompts: false, references: false } },
      baoyuImagine: { available: false, kind: "cli", entryPath: "", isStub: false, layout: { scripts: false, prompts: false, references: false } }
    }
  };
}

function setupDom() {
  const { window } = parseHTML("<html><body></body></html>");
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:" } });
  window.document.oninput = null;
  globalThis.window = window as typeof globalThis.window;
  globalThis.document = window.document;
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  globalThis.HTMLElement = window.HTMLElement;
  globalThis.HTMLButtonElement = window.HTMLButtonElement;
  globalThis.HTMLTextAreaElement = window.HTMLTextAreaElement;
  globalThis.HTMLSelectElement = window.HTMLSelectElement;
  globalThis.Event = window.Event;
  globalThis.Node = window.Node;
  globalThis.React = React;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  window.requestAnimationFrame = ((callback: FrameRequestCallback) => { callback(0); return 0; }) as typeof window.requestAnimationFrame;
  const host = window.document.createElement("div");
  window.document.body.append(host);
  return { window, host };
}

test("AiImageModule 只在请求成功后展示生成结果", async () => {
  const originalGenerateAiImages = workbenchApi.generateAiImages;
  let resolveRequest: ((value: { imagePaths: string[]; promptPaths: string[]; providerId: string }) => void) | undefined;
  workbenchApi.generateAiImages = () => new Promise((resolve) => { resolveRequest = resolve; });
  const { window, host } = setupDom();
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(host);
  await act(async () => {
    root.render(
      <AiImageModule
        bootstrap={createBootstrap()}
        selectedProjectId="p1"
        onShowToast={() => undefined}
        onError={() => undefined}
        onBusyChange={() => undefined}
      />
    );
  });

  const textarea = host.querySelector("textarea") as HTMLTextAreaElement;
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  setter?.call(textarea, "一张测试图片");
  await act(async () => {
    textarea.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  const generateButton = host.querySelector(".studio-btn-primary-lg") as HTMLButtonElement;
  assert.equal(generateButton.disabled, false);

  await act(async () => {
    generateButton.dispatchEvent(new window.Event("click", { bubbles: true }));
  });
  assert.match(host.textContent ?? "", /生成中/);
  assert.equal(host.querySelector("img"), null);

  await act(async () => {
    resolveRequest?.({ imagePaths: ["/projects/one/visuals/ai-image-1-1.png"], promptPaths: [], providerId: "codex" });
  });
  assert.match(host.querySelector("img")?.getAttribute("src") ?? "", /ai-image-1-1\.png/);

  await act(async () => {
    root.render(
      <AiImageModule
        bootstrap={createBootstrap()}
        selectedProjectId="p2"
        onShowToast={() => undefined}
        onError={() => undefined}
        onBusyChange={() => undefined}
      />
    );
  });
  assert.equal(host.querySelector("img"), null);

  await act(async () => { root.unmount(); });
  workbenchApi.generateAiImages = originalGenerateAiImages;
});
