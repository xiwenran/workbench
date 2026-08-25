import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";

import { PublishToolsModule } from "./PublishToolsModule.js";
import { workbenchApi } from "../../lib/workbench-api.js";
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

function setupDom() {
  const { window } = parseHTML("<html><body></body></html>");
  globalThis.window = window as typeof globalThis.window;
  globalThis.document = window.document;
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: window.navigator
  });
  globalThis.HTMLElement = window.HTMLElement;
  globalThis.HTMLSelectElement = window.HTMLSelectElement;
  globalThis.HTMLTextAreaElement = window.HTMLTextAreaElement;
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

test("PublishToolsModule 选择当前项目文字产物后仅填入正文", async () => {
  const originalList = workbenchApi.listProjectTextToolArtifacts;
  const originalRead = workbenchApi.readProjectTextToolArtifact;
  const artifactPath = "/tmp/projects/one/text-tools/format/article.md";
  workbenchApi.listProjectTextToolArtifacts = async () => [
    {
      kind: "text-tool",
      id: "text-tool::format::article.md",
      toolDir: "format",
      fileName: "article.md",
      path: artifactPath,
      isImage: false,
      timestamp: 1
    }
  ];
  workbenchApi.readProjectTextToolArtifact = async (projectId, filePath) => {
    assert.equal(filePath, artifactPath);
    assert.equal(projectId, "p1");
    return "这是一段待发布正文";
  };

  const { window, host } = setupDom();
  const root = createRoot(host);
  await act(async () => {
    root.render(
      <PublishToolsModule
        bootstrap={null}
        activeKind="xiaohongshu"
        selectedProjectId="p1"
        onShowToast={() => undefined}
        onError={(message) => assert.fail(message)}
      />
    );
  });
  await flush();
  await flush();

  const select = host.querySelector("select") as HTMLSelectElement;
  assert.ok(select);
  assert.equal(select.options.length, 2);
  Object.defineProperty(select, "value", { configurable: true, value: artifactPath });
  await act(async () => {
    select.dispatchEvent(new window.Event("change", { bubbles: true }));
  });
  await flush();

  const title = host.querySelector('input[type="text"]') as HTMLInputElement;
  const body = host.querySelector("textarea") as HTMLTextAreaElement;
  assert.equal(title.value, "");
  assert.equal(body.value, "这是一段待发布正文");

  await act(async () => root.unmount());
  workbenchApi.listProjectTextToolArtifacts = originalList;
  workbenchApi.readProjectTextToolArtifact = originalRead;
});

test("PublishToolsModule 当前项目文件夹不存在时禁用打开平台编辑器并提示切换项目", async () => {
  const { host } = setupDom();
  const root = createRoot(host);
  await act(async () => {
    root.render(
      <PublishToolsModule
        bootstrap={missingBootstrap()}
        activeKind="xiaohongshu"
        selectedProjectId="p1"
        onShowToast={() => undefined}
        onError={(message) => assert.fail(message)}
      />
    );
  });

  const button = host.querySelector(".studio-btn-primary-lg") as HTMLButtonElement;
  assert.ok(button.disabled);
  assert.match(host.textContent ?? "", /当前项目的文件夹已不存在，请到设置 → 项目管理切换或新建项目/);
  await act(async () => root.unmount());
});
