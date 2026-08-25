import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { act } from "react";
import { parseHTML } from "linkedom";

import { ImportModule } from "./ImportModule.js";
import { workbenchApi } from "../../lib/workbench-api.js";
import type { BootstrapState } from "../../shared/contracts.js";

function createBootstrap(status: "active" | "missing" = "active"): BootstrapState {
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
    projects: [{
      id: "p1",
      name: "项目一",
      path: "/projects/one",
      status,
      primaryLanguage: "zh-CN",
      createdAt: "",
      updatedAt: "",
      lastOpenedAt: ""
    }],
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

function setupDom() {
  const { window } = parseHTML("<html><body></body></html>");
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:" } });
  window.document.oninput = null;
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
  return { window, host };
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolve_, reject_) => {
    resolve = resolve_;
    reject = reject_;
  });
  return { promise, resolve, reject };
}

async function renderImport(options: { bootstrap?: BootstrapState; onShowToast?: (msg: string) => void; onError?: (msg: string) => void } = {}) {
  const { window, host } = setupDom();
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(host);
  const toasts: string[] = [];
  const errors: string[] = [];
  await act(async () => {
    root.render(
      <ImportModule
        bootstrap={options.bootstrap ?? createBootstrap()}
        selectedProjectId="p1"
        onShowToast={options.onShowToast ?? ((msg) => toasts.push(msg))}
        onError={options.onError ?? ((msg) => errors.push(msg))}
        onBusyChange={() => undefined}
        onImported={() => undefined}
      />
    );
  });
  return { window, host, root, toasts, errors };
}

async function enterText(window: Window, host: HTMLElement, value: string) {
  const textarea = host.querySelector("textarea") as HTMLTextAreaElement;
  assert.ok(textarea);
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  assert.ok(setter);
  await act(async () => {
    setter.call(textarea, value);
    textarea.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
}

test("ImportModule 仅在 ingestSource 真正成功后显示结果并提示后续操作", async () => {
  const originalIngest = workbenchApi.ingestSource;
  const pending = deferred<{ sourcePath: string; normalizedPath: string; sourceMarkdown: string }>();
  workbenchApi.ingestSource = async (input) => {
    assert.deepEqual(input, { projectId: "p1", type: "text", content: "# 标题\n正文" });
    return pending.promise;
  };

  const view = await renderImport();
  await enterText(view.window, view.host, "# 标题\n正文");
  const button = view.host.querySelector(".studio-btn-primary-lg") as HTMLButtonElement;
  await act(async () => {
    button.dispatchEvent(new view.window.Event("click", { bubbles: true }));
  });
  assert.deepEqual(view.toasts, []);
  assert.doesNotMatch(view.host.textContent ?? "", /存入文件：/);

  pending.resolve({
    sourcePath: "/projects/one/content/source.md",
    normalizedPath: "/projects/one/content/normalized.md",
    sourceMarkdown: "# 标题\n正文"
  });
  await flush();
  await flush();

  assert.deepEqual(view.toasts, ["已存入当前项目，可以去内容做图了"]);
  assert.match(view.host.textContent ?? "", /标题：标题/);
  assert.match(view.host.textContent ?? "", /存入文件：\/projects\/one\/content\/normalized\.md/);

  await act(async () => view.root.unmount());
  workbenchApi.ingestSource = originalIngest;
});

test("ImportModule 将真实导入错误交给页面错误状态，不显示成功", async () => {
  const originalIngest = workbenchApi.ingestSource;
  workbenchApi.ingestSource = async () => {
    throw new Error("来源无法读取");
  };

  const view = await renderImport();
  await enterText(view.window, view.host, "待导入内容");
  const button = view.host.querySelector(".studio-btn-primary-lg") as HTMLButtonElement;
  await act(async () => {
    button.dispatchEvent(new view.window.Event("click", { bubbles: true }));
  });
  await flush();

  assert.deepEqual(view.errors, ["来源无法读取"]);
  assert.deepEqual(view.toasts, []);
  assert.doesNotMatch(view.host.textContent ?? "", /存入文件：/);

  await act(async () => view.root.unmount());
  workbenchApi.ingestSource = originalIngest;
});

test("ImportModule 对文件夹已不存在的当前项目禁用导入并提示切换项目", async () => {
  const view = await renderImport({ bootstrap: createBootstrap("missing") });
  const button = view.host.querySelector(".studio-btn-primary-lg") as HTMLButtonElement;
  assert.ok(button.disabled);
  assert.match(view.host.textContent ?? "", /当前项目的文件夹已不存在，请到设置 → 项目管理切换或新建项目/);
  await act(async () => view.root.unmount());
});
