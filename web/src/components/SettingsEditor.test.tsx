import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import { EMPTY_SETTINGS } from "../lib/presets.js";
import { SettingsEditor } from "./SettingsEditor.js";

test("设置页「工作台」卡片不再重复展示静态版本行，由更新卡片统一展示版本", async context => {
  const { window } = parseHTML('<html><body><div id="root"></div></body></html>');
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:" } });
  Object.assign(globalThis, {
    React,
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement,
    Event: window.Event,
    Node: window.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  context.mock.method(globalThis, "fetch", async () => ({
    ok: false,
    status: 404,
    json: async () => null,
  }) as Response);

  const host = document.getElementById("root")!;
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(host);
  try {
    await act(async () => root.render(
      <SettingsEditor
        bootstrap={null}
        settingsDraft={EMPTY_SETTINGS}
        onSettingsChange={() => {}}
        onPickProjectDirectory={async () => {}}
      />,
    ));
    const versionNodes = host.querySelectorAll(".sc-version");
    assert.equal(versionNodes.length, 1);
    const rowLabels = [...host.querySelectorAll(".sc-row__label")].map(node => node.textContent?.trim());
    assert.equal(rowLabels.includes("版本"), false);
  } finally {
    await act(async () => root.unmount());
  }
});
