import assert from "node:assert/strict";
import test from "node:test";
import { installTauriBridge, setActiveTauriThread } from "./tauri-bridge.js";

test("草稿与已有会话均通过原生目录选择器添加参考文件夹", async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  const calls: object[] = [];
  const selected = [{ path: "/fixture/甲" }, { path: "/fixture/乙" }];
  let picked = selected;
  const invoke = async (command: string, args: object) => {
    if (command === "workbench_pick_attachments") {
      calls.push(args);
      return picked;
    }
    assert.equal(command, "workbench_select_conversation");
  };
  Object.defineProperty(globalThis, "window", { configurable: true, value: { __TAURI_INTERNALS__: { invoke } } });
  try {
    installTauriBridge();
    const pick = window.tuyanDesktop!.selectConversationFiles!;
    setActiveTauriThread("");
    assert.deepEqual(await pick("folders"), selected.map(row => row.path));
    const thread = "4d8033a7-90c9-42fb-84ac-c5ed4c9aeecb";
    setActiveTauriThread(thread);
    assert.deepEqual(await pick("folders"), selected.map(row => row.path));
    picked = [];
    assert.deepEqual(await pick("files"), []);
    assert.deepEqual(calls, [{ kind: "folder", thread: "" }, { kind: "folder", thread }, { kind: "file", thread }]);
  } finally {
    setActiveTauriThread("");
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window");
  }
});

test("粘贴文件通过 Tauri 原生入口传原始字节，并保持新草稿与当前会话的归属", async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  const calls: [string, unknown, unknown][] = [];
  const invoke = async (command: string, args: unknown, options?: unknown) => {
    calls.push([command, args, options]);
    if (command === "workbench_import_clipboard_attachment") {
      return { path: "/fixture/image.png", name: "截图.png", type: "localImage", previewToken: "private-token" };
    }
  };
  Object.defineProperty(globalThis, "window", { configurable: true, value: { __TAURI_INTERNALS__: { invoke } } });
  try {
    installTauriBridge();
    const add = window.tuyanDesktop!.importClipboardAttachment!;
    const file = new File([new Uint8Array([1, 2, 3])], "截图.png", { type: "image/png" });
    const thread = "4d8033a7-90c9-42fb-84ac-c5ed4c9aeecb";
    for (const id of ["", thread]) {
      setActiveTauriThread(id);
      assert.deepEqual(await add(file, id), { path: "/fixture/image.png", name: "截图.png", type: "localImage" });
      const [command, bytes, options] = calls.at(-1)!;
      assert.equal(command, "workbench_import_clipboard_attachment");
      assert.deepEqual([...new Uint8Array(bytes as ArrayBuffer)], [1, 2, 3]);
      assert.deepEqual(options, { headers: { "X-Workbench-Thread": id, "X-Workbench-Attachment-Name": encodeURIComponent(file.name), "X-Workbench-Attachment-Type": file.type } });
    }
    await assert.rejects(add(file, ""), /会话已切换/);
    assert.equal(calls.filter(([command]) => command === "workbench_import_clipboard_attachment").length, 2);
  } finally {
    setActiveTauriThread("");
    await Promise.resolve();
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window");
  }
});
