import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import { WorkbenchSelect } from "./WorkbenchSelect.js";

async function render(element: React.ReactNode) {
  const { window } = parseHTML("<html><body></body></html>");
  Object.defineProperty(window, "innerWidth", { value: 400, configurable: true });
  Object.defineProperty(window, "innerHeight", { value: 300, configurable: true });
  Object.defineProperty(window, "location", { value: new URL("http://127.0.0.1:5275/"), configurable: true });
  window.HTMLElement.prototype.getBoundingClientRect = () => ({ left: 300, top: 250, right: 380, bottom: 280, width: 80, height: 30, x: 300, y: 250, toJSON() {} });
  window.HTMLElement.prototype.focus = function () { Object.defineProperty(window.document, "activeElement", { value: this, configurable: true }); };
  const globals = { window, document: window.document, navigator: window.navigator, HTMLElement: window.HTMLElement, Event: window.Event, Node: window.Node, React, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = Object.fromEntries(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  const host = document.createElement("div"); document.body.append(host);
  const { createRoot } = await import("react-dom/client"); const root = createRoot(host);
  await act(async () => root.render(element));
  return {
    window, host,
    click: async (label: string) => act(async () => { const button = [...document.querySelectorAll("button")].find(node => node.textContent === label); assert.ok(button, label); button.click(); }),
    close: async () => { await act(async () => root.unmount()); for (const [key, descriptor] of Object.entries(previous)) if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); }
  };
}

test("短选项靠近触发器上方，小窗口不越界，选择、Esc、空白与resize关闭并返回焦点", async () => {
  const selected: string[] = [];
  const view = await render(<WorkbenchSelect label="模式" value="default" options={[{ value: "default", label: "默认" }, { value: "plan", label: "计划" }]} onChange={value => selected.push(value)} />);
  const trigger = view.host.querySelector("button")!;
  const open = async () => { trigger.focus(); await act(async () => trigger.click()); };
  try {
    await open(); let dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    assert.equal(dialog.style.bottom, "58px"); assert.equal(dialog.style.top, "auto"); assert.equal(dialog.style.left, "48px");
    await view.click("计划"); assert.deepEqual(selected, ["plan"]); assert.equal(document.querySelector('[role="dialog"]'), null); assert.equal(document.activeElement, trigger);
    await open(); dialog = document.querySelector('[role="dialog"]')!;
    const escape = new view.window.Event("keydown", { bubbles: true }); Object.defineProperty(escape, "key", { value: "Escape" });
    await act(async () => dialog.dispatchEvent(escape)); assert.equal(document.querySelector('[role="dialog"]'), null); assert.equal(document.activeElement, trigger);
    await open(); await act(async () => document.querySelector(".workbench-choice-backdrop")!.dispatchEvent(new view.window.Event("mousedown", { bubbles: true }))); assert.equal(document.querySelector('[role="dialog"]'), null);
    await open(); await act(async () => view.window.dispatchEvent(new view.window.Event("resize"))); assert.equal(document.querySelector('[role="dialog"]'), null);
  } finally { await view.close(); }
});
