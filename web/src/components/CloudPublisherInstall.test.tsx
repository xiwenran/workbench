import test from "node:test";
import assert from "node:assert/strict";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { CloudPublisherInstall } from "./CloudPublisherInstall.js";
import { getCloudPublisherInstallation } from "@core/cloud-publisher-install.js";

const candidate = "https://github.com/xiwenran/zhifa-downloads/releases/download/linux-agent-preview-20261019";

async function fixture(downloadBaseUrl: string | null, writeText?: (value: string) => Promise<void>) {
  const { window } = parseHTML("<html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement, Node: window.Node, React, IS_REACT_ACT_ENVIRONMENT: true });
  const previous = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { clipboard: writeText ? { writeText } : undefined } });
  const root = createRoot(document.getElementById("root")!);
  await act(async () => root.render(<div className="zhifa-settings"><CloudPublisherInstall downloadBaseUrl={downloadBaseUrl} /></div>));
  const copy = () => [...document.querySelectorAll("button")].find(node => node.textContent === "复制安装指令") as HTMLButtonElement;
  return { copy, close: async () => { await act(async () => root.unmount()); if (previous) Object.defineProperty(globalThis, "navigator", previous); else Reflect.deleteProperty(globalThis, "navigator"); } };
}

test("下载入口未开放时明确显示状态并禁用复制", async () => {
  let calls = 0;
  const f = await fixture(null, async () => { calls++; });
  try {
    assert.equal(f.copy().disabled, true);
    assert.match(document.body.textContent!, /下载入口尚未开放/);
    assert.ok(document.querySelector('[aria-label="云端助手安装说明"]'));
    assert.equal(calls, 0);
  } finally { await f.close(); }
});

test("可用发行配置复制完整固定说明，复制本身不启用发布", async () => {
  let copied = "";
  // 仅为剪贴板测试提供候选发行地址，不执行网络或安装。
  const f = await fixture(candidate, async value => { copied = value; });
  try {
    assert.equal(f.copy().disabled, false);
    await act(async () => f.copy().click());
    assert.equal(copied, getCloudPublisherInstallation(candidate).instructions);
    assert.match(copied, /等待我确认后再启用发布/);
    assert.match(document.body.textContent!, /安装指令已复制/);
    assert.doesNotMatch(document.body.textContent!, /发布已启动/);
  } finally { await f.close(); }
});

test("剪贴板被拒和不可用均报告失败，保留可手动复制的预览", async () => {
  for (const writer of [async () => { throw new Error("clipboard permission denied"); }, undefined]) {
    const f = await fixture(candidate, writer);
    try {
      await act(async () => f.copy().click());
      assert.match(document.querySelector('[role="alert"]')?.textContent ?? "", /复制未完成/);
      assert.doesNotMatch(document.body.textContent!, /安装指令已复制/);
      assert.ok(document.querySelector('[aria-label="云端助手安装说明"]'));
    } finally { await f.close(); }
  }
});

test("桌面复制只调用零参数专用通道，来源拒绝时不绕回网页剪贴板", async () => {
  for (const reject of [false, true]) {
    let nativeCalls = 0, browserCalls = 0;
    const f = await fixture(candidate, async () => { browserCalls++; });
    Object.defineProperty(window, "top", { configurable: true, value: window });
    Object.defineProperty(window, "location", { configurable: true, value: new URL("http://127.0.0.1:12345") });
    Object.defineProperty(window, "tuyanDesktop", { configurable: true, value: {
      copyCloudPublisherInstallInstructions: async (...args: unknown[]) => {
        assert.equal(args.length, 0); nativeCalls++;
        if (reject) throw new Error("来源错误");
      },
    } });
    try {
      await act(async () => f.copy().click());
      assert.equal(nativeCalls, 1); assert.equal(browserCalls, 0);
      if (reject) {
        assert.match(document.querySelector('[role="alert"]')?.textContent ?? "", /来源错误/);
        assert.doesNotMatch(document.body.textContent!, /安装指令已复制/);
      } else assert.match(document.body.textContent!, /安装指令已复制/);
    } finally { await f.close(); }
  }
});
