import assert from "node:assert/strict";
import test from "node:test";
import React, { act, useRef, useState } from "react";
import { parseHTML } from "linkedom";
import { WorkbenchContextMenu } from "./WorkbenchContextMenu.js";

test("临时菜单选择后、空白和Esc关闭；禁用项不执行，键盘可移动且边缘定位在窗口内", async () => {
  const keys = ["window", "document", "navigator", "HTMLElement", "Event", "Node", "React", "IS_REACT_ACT_ENVIRONMENT"];
  const saved = Object.fromEntries(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const { window } = parseHTML("<html><body></body></html>");
  Object.defineProperty(window, "location", { value: new URL("http://127.0.0.1:48231/") });
  Object.defineProperty(window, "innerWidth", { value: 400, configurable: true }); Object.defineProperty(window, "innerHeight", { value: 300, configurable: true });
  window.HTMLElement.prototype.getBoundingClientRect = () => ({ left: 0, top: 0, right: 210, bottom: 130, width: 210, height: 130, x: 0, y: 0, toJSON() {} });
  window.HTMLElement.prototype.focus = function () { Object.defineProperty(window.document, "activeElement", { value: this, configurable: true }); };
  const globals = { window, document: window.document, navigator: window.navigator, HTMLElement: window.HTMLElement, Event: window.Event, Node: window.Node, React, IS_REACT_ACT_ENVIRONMENT: true };
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  const selected: string[] = [];
  function Harness() {
    const [open, setOpen] = useState(false);
    const trigger = useRef<HTMLButtonElement>(null);
    return <><button id="trigger" ref={trigger} onClick={() => setOpen(value => !value)}>更多</button>{open && <WorkbenchContextMenu trigger={trigger.current} anchor={{ x: 390, y: 290 }} onClose={() => setOpen(false)} onSelect={id => selected.push(id)} actions={[
      { id: "rename", label: "重命名" }, { id: "pin", label: "置顶", disabled: true }, { id: "archive", label: "归档", separatorBefore: true }
    ]} />}</>;
  }
  const host = window.document.createElement("div"); window.document.body.append(host);
  const { createRoot } = await import("react-dom/client"); const root = createRoot(host);
  const open = async () => act(async () => (host.querySelector("button") as HTMLButtonElement).click());
  try {
    await act(async () => root.render(<Harness />)); await open();
    let menu = window.document.querySelector('[role="menu"]') as HTMLDivElement;
    assert.equal(menu.style.left, "182px"); assert.equal(menu.style.top, "162px");
    const disabled = menu.querySelector('button:disabled') as HTMLButtonElement;
    await act(async () => disabled.click()); assert.deepEqual(selected, []);
    const next = new window.Event("keydown", { bubbles: true }); Object.defineProperty(next, "key", { value: "ArrowDown" });
    await act(async () => menu.dispatchEvent(next)); assert.equal(window.document.activeElement?.textContent, "归档");
    const key = new window.Event("keydown", { bubbles: true }); Object.defineProperty(key, "key", { value: "Escape" });
    await act(async () => menu.dispatchEvent(key)); assert.equal(window.document.querySelector('[role="menu"]'), null);
    await open(); menu = window.document.querySelector('[role="menu"]') as HTMLDivElement;
    await act(async () => (menu.querySelector('button') as HTMLButtonElement).click()); assert.deepEqual(selected, ["rename"]); assert.equal(window.document.querySelector('[role="menu"]'), null);
    await open(); await act(async () => window.document.body.dispatchEvent(new window.Event("pointerdown", { bubbles: true })));
    assert.equal(window.document.querySelector('[role="menu"]'), null);
    await open();
    await act(async () => (host.querySelector("button") as HTMLButtonElement).dispatchEvent(new window.Event("pointerdown", { bubbles: true })));
    await open(); assert.equal(window.document.querySelector('[role="menu"]'), null, "再次点击触发按钮应关闭，不被外侧点击重新打开");
  } finally {
    await act(async () => root.unmount());
    for (const [key, descriptor] of Object.entries(saved)) if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key);
  }
});
