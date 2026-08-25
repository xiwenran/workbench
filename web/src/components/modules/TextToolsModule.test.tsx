import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";

import { TextToolsModule } from "./TextToolsModule.js";
import type { BootstrapState } from "../../shared/contracts.js";

function missingBootstrap(): BootstrapState {
  return {
    settings: { projectRoot: "/projects", providers: [], imageProviders: [], extensions: [] },
    environment: {
      tools: {
        bun: { installed: false, path: "" },
        node: { installed: true, path: "/usr/bin/node" },
        chrome: { installed: false, path: "" }
      },
      providers: { readyCount: 0, totalCount: 0, items: [] },
      imageProviders: { readyCount: 0, totalCount: 0, items: [] },
      overall: { readyForOnboarding: true }
    },
    projects: [{ id: "p1", name: "项目一", path: "/projects/one", status: "missing", primaryLanguage: "zh-CN", createdAt: "", updatedAt: "", lastOpenedAt: "" }],
    groups: [],
    screenshotBase: "",
    tasks: [],
    extensions: [],
    vendoredSkills: {
      baoyuImageGen: { available: false, kind: "cli", entryPath: "", isStub: false, layout: { scripts: false, prompts: false, references: false } },
      baoyuImagine: { available: false, kind: "cli", entryPath: "", isStub: false, layout: { scripts: false, prompts: false, references: false } }
    }
  };
}

test("TextToolsModule 当前项目文件夹不存在时禁用主操作并提示切换项目", async () => {
  const { window } = parseHTML("<html><body></body></html>");
  globalThis.window = window as typeof globalThis.window;
  globalThis.document = window.document;
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  globalThis.HTMLElement = window.HTMLElement;
  globalThis.HTMLButtonElement = window.HTMLButtonElement;
  globalThis.HTMLInputElement = window.HTMLInputElement;
  globalThis.HTMLTextAreaElement = window.HTMLTextAreaElement;
  globalThis.HTMLSelectElement = window.HTMLSelectElement;
  globalThis.Event = window.Event;
  globalThis.Node = window.Node;
  globalThis.React = React;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = window.document.createElement("div");
  window.document.body.append(host);
  const root = createRoot(host);

  await act(async () => {
    root.render(
      <TextToolsModule
        bootstrap={missingBootstrap()}
        selectedProjectId="p1"
        activeKind="html"
        onShowToast={() => undefined}
        onError={(message) => assert.fail(message)}
        onBusyChange={() => undefined}
      />
    );
  });

  const button = host.querySelector(".studio-btn-primary-lg") as HTMLButtonElement;
  assert.ok(button.disabled);
  assert.match(host.textContent ?? "", /当前项目的文件夹已不存在，请到设置 → 项目管理切换或新建项目/);
  await act(async () => root.unmount());
});
