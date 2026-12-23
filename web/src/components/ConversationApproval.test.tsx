import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import { ConversationApproval } from "./ConversationApproval.js";

test("permission approval waits for a click and keeps the requested scope", async () => {
  const { window } = parseHTML("<html><body></body></html>");
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:" } });
  window.document.oninput = null;
  globalThis.window = window as typeof globalThis.window;
  globalThis.document = window.document;
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  globalThis.HTMLElement = window.HTMLElement;
  globalThis.Event = window.Event;
  (globalThis as typeof globalThis & { React: typeof React }).React = React;
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const host = window.document.createElement("div");
  window.document.body.append(host);
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(host);
  const submitted: unknown[] = [];
  const permissions = { network: { enabled: true } };
  try {
    await act(async () => root.render(<ConversationApproval approval={{ requestId: "r1", connectionNonce: "nonce-a", method: "item/permissions/requestApproval", params: { cwd: "/work", permissions } }} onRespond={async (value) => { submitted.push(value); }} />));
    assert.equal(submitted.length, 0);
    assert.match(host.textContent ?? "", /network/);
    await act(async () => (Array.from(host.querySelectorAll("button")).find((button) => button.textContent === "批准本次请求范围") as HTMLButtonElement).click());
    assert.deepEqual(submitted, [{ permissions, scope: "turn" }]);
  } finally { await act(async () => root.unmount()); }
});

test("unsupported MCP form offers cancellation without accepting it", async () => {
  const { window } = parseHTML("<html><body></body></html>");
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:" } });
  window.document.oninput = null;
  globalThis.window = window as typeof globalThis.window;
  globalThis.document = window.document;
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  globalThis.HTMLElement = window.HTMLElement;
  globalThis.Event = window.Event;
  (globalThis as typeof globalThis & { React: typeof React }).React = React;
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const host = window.document.createElement("div");
  window.document.body.append(host);
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(host);
  const submitted: unknown[] = [];
  try {
    await act(async () => root.render(<ConversationApproval approval={{ requestId: "r2", connectionNonce: "nonce-a", method: "mcpServer/elicitation/request", params: { mode: "openai/form", message: "填写资料", requestedSchema: {} } }} onRespond={async (value) => { submitted.push(value); }} />));
    assert.match(host.textContent ?? "", /暂不支持在工作台填写/);
    assert.equal(host.querySelectorAll("button").length, 1);
    await act(async () => (host.querySelector("button") as HTMLButtonElement).click());
    assert.deepEqual(submitted, [{ action: "cancel" }]);
  } finally { await act(async () => root.unmount()); }
});
