import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";

import { PublishToolsModule } from "./PublishToolsModule.js";
import { workbenchApi } from "../../lib/workbench-api.js";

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
