import test from "node:test";
import assert from "node:assert/strict";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import { WorkbenchSelect } from "./WorkbenchSelect.js";

test("短选择弹窗直接展示选项，并在选中、空白、Esc时关闭且保持互斥与焦点", async () => {
  const { window } = parseHTML("<html><body><div id='root'></div><div id='blank'></div></body></html>");
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:" } });
  Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement, Node: window.Node, React });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  let focused: Element | null = null;
  Object.defineProperty(window.document, "activeElement", { configurable: true, get: () => focused });
  window.HTMLElement.prototype.focus = function () { focused = this; };
  window.HTMLElement.prototype.getBoundingClientRect = () => ({ x: 10, y: 10, top: 10, bottom: 40, left: 10, right: 110, width: 100, height: 30, toJSON() {} });
  Object.assign(window, { innerWidth: 1000, innerHeight: 800 });
  const { createRoot } = await import("react-dom/client");
  const host = window.document.getElementById("root")!;
  const root = createRoot(host);
  let changed = "";
  const options = [{ value: "a", label: "选项甲" }, { value: "b", label: "选项乙" }];
  try {
    await act(async () => root.render(<><WorkbenchSelect label="模式" value="a" options={options} onChange={(value) => { changed = value; }} /><WorkbenchSelect label="状态" value="a" options={options} onChange={() => {}} /></>));
    const triggers = host.querySelectorAll<HTMLButtonElement>("button");
    await act(async () => triggers[0]!.click());
    const popup = document.querySelector('[role="dialog"]')!;
    assert.equal(popup.getAttribute("aria-label"), "选择模式");
    assert.equal(popup.querySelector("header"), null);
    assert.equal(popup.querySelector('[aria-label="关闭选择"]'), null);
    assert.equal(document.activeElement?.getAttribute("aria-selected"), "true");
    await act(async () => (popup.querySelector('[data-value="b"]') as HTMLButtonElement).click());
    assert.equal(changed, "b"); assert.equal(document.querySelector('[role="dialog"]'), null); assert.equal(focused, triggers[0]);
    await act(async () => triggers[0]!.click());
    await act(async () => triggers[1]!.click());
    assert.equal(document.querySelectorAll('[role="dialog"]').length, 1);
    assert.equal(document.querySelector('[role="dialog"]')?.getAttribute("aria-label"), "选择状态");
    const esc = new window.Event("keydown", { bubbles: true }); Object.defineProperty(esc, "key", { value: "Escape" });
    await act(async () => document.querySelector('[role="dialog"]')!.dispatchEvent(esc));
    assert.equal(document.querySelector('[role="dialog"]'), null); assert.equal(focused, triggers[1]);
    await act(async () => root.render(<><WorkbenchSelect label="未选" value="" options={options} onChange={() => {}} /><WorkbenchSelect label="空列表" value="" options={[]} onChange={() => {}} /></>));
    assert.deepEqual([...host.querySelectorAll(".workbench-select__label")].map((node) => node.textContent), ["请选择", "暂无可选项"]);
    await act(async () => triggers[0]!.click());
    await act(async () => document.getElementById("blank")!.dispatchEvent(new window.Event("mousedown", { bubbles: true })));
    assert.equal(document.querySelector('[role="dialog"]'), null); assert.equal(focused, triggers[0]);
  } finally { await act(async () => root.unmount()); }
});
