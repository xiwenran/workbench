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
