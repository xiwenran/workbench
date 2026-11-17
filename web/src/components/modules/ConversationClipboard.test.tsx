import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import { ConversationModule } from "./ConversationModule.js";
import { conversationApi } from "../../lib/conversation-api.js";
import { codexAccountApi } from "../../lib/codex-account-api.js";
import { aiProviderApi } from "../../lib/ai-provider-client.js";
import type { BootstrapState } from "../../shared/contracts.js";

test("输入区粘贴图片与文件先成为可移除草稿，发送时才交给会话", async (context) => {
  const { window } = parseHTML("<html><body><div id='root'></div></body></html>");
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:", hostname: "127.0.0.1", port: "63390" } });
  Object.defineProperty(window, "top", { configurable: true, value: window });
  window.document.oninput = null;
  Object.assign(globalThis, { React, window, document: window.document, HTMLElement: window.HTMLElement,
    HTMLTextAreaElement: window.HTMLTextAreaElement, HTMLInputElement: window.HTMLInputElement,
    Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  const image = { name: "截图.png", type: "image/png", size: 3, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer } as File;
  const documentFile = { name: "资料.pdf", type: "application/pdf", size: 5, arrayBuffer: () => assert.fail("本机文件不复制") } as unknown as File;
  const lateImage = { name: "后续.png", type: "image/png", size: 1, arrayBuffer: () => assert.fail("本机文件不复制") } as unknown as File;
  const oversized = { name: "超大.zip", type: "application/zip", size: 25 * 1024 * 1024 + 1, arrayBuffer: () => assert.fail("超限文件不读取") } as unknown as File;
  let saved = 0, sent: unknown;
  let rejectFirstSend: ((error: Error) => void) | undefined;
  let selection = Array.from({ length: 17 }, (_, index) => `/work/资料${index}.pdf`);
  let pendingPicker: Promise<string[]> | null = null;
  Object.defineProperty(window, "tuyanDesktop", { value: {
    clipboardFilePath: (file: File) => file === documentFile ? "/work/资料.pdf" : file === lateImage ? "/work/后续.png" : "",
    saveClipboardFile: async () => { saved++; return "/app/clipboard/截图.png"; },
    selectConversationFiles: async () => pendingPicker ?? selection,
  } });
  context.mock.method(codexAccountApi, "subscribe", () => () => {});
  context.mock.method(codexAccountApi, "status", async () => ({ state: "ready", engine: { available: true }, models: [], rateLimits: [] }) as any);
  context.mock.method(aiProviderApi, "status", async () => ({ defaultProvider: "openai", providers: [] }) as any);
  context.mock.method(aiProviderApi, "subscribe", () => () => {});
  context.mock.method(conversationApi, "preferences", async () => ({ pinnedThreads: [], collapsedCwds: [] }));
  context.mock.method(conversationApi, "skills", async (cwd) => ({ cwd, skills: [], errors: [] }));
  context.mock.method(conversationApi, "list", async () => ({ threads: [], nextCursor: null }));
  context.mock.method(conversationApi, "clientState", async () => ({}));
  context.mock.method(conversationApi, "saveClientState", async () => ({}));
  context.mock.method(conversationApi, "events", () => () => {});
  context.mock.method(conversationApi, "start", async () => ({ thread: { id: "pasted-thread", cwd: "/work" } }));
  context.mock.method(conversationApi, "send", async (_id, input) => {
    sent = input;
    if (!rejectFirstSend) return new Promise((_resolve, reject) => { rejectFirstSend = reject; });
    return { turnId: "pasted-turn" };
  });
  const { createRoot } = await import("react-dom/client"), host = window.document.getElementById("root")!, root = createRoot(host);
  try {
    await act(async () => root.render(<ConversationModule bootstrap={{ settings: { projectRoot: "/work" }, projects: [] } as BootstrapState} selectedProjectId="" />));
    const textarea = host.querySelector("textarea")!;
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="文件和图片"]')!.click());
    assert.match(host.textContent!, /最多可附加 16 个文件/);
    assert.equal(host.querySelector(".conversation__skill-chips"), null);
    const textPaste = new window.Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(textPaste, "clipboardData", { value: { files: [], items: [] } });
    await act(async () => textarea.dispatchEvent(textPaste));
    assert.equal(textPaste.defaultPrevented, false, "纯文本仍由输入框正常粘贴");
    const partial = new window.Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(partial, "clipboardData", { value: { files: [image, oversized], items: [] } });
    await act(async () => textarea.dispatchEvent(partial));
    assert.match(host.textContent!, /已附加 1 个文件，其余文件未附加/);
    assert.match(host.querySelector(".conversation__skill-chips")!.textContent!, /截图.png/);
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="预览附件截图.png"]')!.click());
    assert.match(document.querySelector('[aria-label="图片预览"] img')!.getAttribute("src")!, /system\/image\?path=/);
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="关闭弹窗"]')!.click());
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="移除附件截图.png"]')!.click());
    const paste = new window.Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(paste, "clipboardData", { value: { files: [image, documentFile], items: [] } });
    await act(async () => textarea.dispatchEvent(paste));
    assert.equal(paste.defaultPrevented, true);
    assert.equal(saved, 2);
    assert.match(host.querySelector(".conversation__skill-chips")!.textContent!, /截图.png.*资料.pdf/);
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="移除附件资料.pdf"]')!.click());
    assert.doesNotMatch(host.querySelector(".conversation__skill-chips")!.textContent!, /资料.pdf/);
    assert.equal(sent, undefined, "粘贴本身不得调用模型");
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="发送"]')!.click());
    assert.deepEqual((sent as { attachments: unknown }).attachments, [{ path: "/app/clipboard/截图.png", name: "截图.png", type: "localImage" }]);
    assert.equal(host.querySelector('[aria-label="移除附件截图.png"]'), null);
    assert.ok(host.querySelector('[aria-label="预览图片 截图.png"]'), "发送中在消息里显示附件");
    assert.equal(host.querySelector(".conversation__process-title")?.textContent, "发送中");
    assert.ok(rejectFirstSend);
    await act(async () => rejectFirstSend!(new Error("发送失败")));
    assert.ok(host.querySelector('[aria-label="移除附件截图.png"]'), "未建立回合时恢复附件");
    assert.equal(host.querySelector('[aria-label="预览图片 截图.png"]'), null);
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="发送"]')!.click());
    assert.ok(host.querySelector('[aria-label="预览图片 截图.png"]'), "原生消息事件到达前保留预览");
    assert.equal(host.querySelector('[aria-label="移除附件截图.png"]'), null);
    selection = Array.from({ length: 15 }, (_, index) => `/work/补充${index}.pdf`);
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="文件和图片"]')!.click());
    assert.equal(host.querySelectorAll('[aria-label^="移除附件"]').length, 15);
    let finishPicker!: (files: string[]) => void;
    pendingPicker = new Promise((resolve) => { finishPicker = resolve; });
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="文件和图片"]')!.click());
    const latePaste = new window.Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(latePaste, "clipboardData", { value: { files: [lateImage], items: [] } });
    await act(async () => textarea.dispatchEvent(latePaste));
    assert.equal(host.querySelectorAll('[aria-label^="移除附件"]').length, 16);
    await act(async () => finishPicker(["/work/迟到.pdf"]));
    assert.match(host.textContent!, /最多可附加 16 个文件/);
    assert.equal(host.querySelectorAll('[aria-label^="移除附件"]').length, 16);
    assert.doesNotMatch(host.querySelector(".conversation__skill-chips")!.textContent!, /迟到.pdf/);
  } finally { await act(async () => root.unmount()); }
});
