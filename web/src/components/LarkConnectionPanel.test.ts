import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import { larkApi, type LarkStatus, type LarkTargets } from "../lib/lark-api.js";
import { LarkConnectionPanel } from "./LarkConnectionPanel.js";

test("四种认证状态与权限保留，连接页不依赖目标登记，读取错误不变成假成功", async () => {
  const original = { ...larkApi };
  const calls: string[] = [];
  let fail = false;
  let status: LarkStatus = { toolAvailable: false, version: null, userAuthState: "unknown", scopes: [], error: "未找到连接工具" };
  const data: LarkTargets = { targets: [{ id: "existing", name: "既有目标", url: "https://sample.feishu.cn/docx/sample", kind: "docx", updatedAt: "2026-10-05" }] };
  const before = JSON.stringify(data);
  larkApi.status = async () => { calls.push("status"); if (fail) throw new Error("本地图言连接已失效，请重新打开图言后重试。"); return status; };
  larkApi.targets = async () => { calls.push("targets"); throw new Error("目标列表不可读，不应阻断认证状态"); };
  larkApi.saveTarget = async () => { calls.push("saveTarget"); return data; };
  const { window } = parseHTML("<html><body></body></html>");
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:" } });
  window.document.oninput = null;
  globalThis.window = window as typeof globalThis.window; globalThis.document = window.document;
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  globalThis.HTMLElement = window.HTMLElement; globalThis.HTMLInputElement = window.HTMLInputElement;
  globalThis.Event = window.Event; globalThis.Node = window.Node; globalThis.React = React;
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, value: true });
  const host = window.document.createElement("div"); window.document.body.append(host);
  const { createRoot } = await import("react-dom/client"); const root = createRoot(host);
  const button = (text: string) => [...host.querySelectorAll("button")].find((entry) => entry.textContent === text)!;
  try {
    await act(async () => root.render(React.createElement(LarkConnectionPanel)));
    assert.deepEqual(calls, ["status"]);
    assert.match(host.textContent!, /未连接/);
    assert.equal(host.querySelector("form"), null);
    assert.equal(host.querySelector('[aria-label="飞书常用入口"]'), null);
    assert.doesNotMatch(host.textContent!, /保存常用入口|先登记/);
    assert.equal(host.querySelector("details")!.hasAttribute("open"), false);
    assert.equal(host.querySelectorAll("details")[0].querySelector("summary")!.textContent, "重新授权步骤");
    assert.equal(host.querySelectorAll("details")[1].querySelector("summary")!.textContent, "权限详情（0 项）");
    assert.equal(host.querySelectorAll("details")[1].hasAttribute("open"), false);
    assert.match(host.querySelectorAll("details")[1].textContent!, /暂无记录/);
    assert.equal([...host.querySelectorAll("button")].some((entry) => /登录|授权|上传/.test(entry.textContent!)), false);
    for (const [userAuthState, text] of [["needsAuthorization", /需重新授权/], ["needsRefresh", /登录需刷新/], ["unknown", /登录状态尚未确认/], ["ready", /本机登录可用，具体文档访问与操作尚未验证/]] as const) {
      status = { toolAvailable: true, version: "1.0", userAuthState, scopes: ["docx:document:readonly"] };
      await act(async () => button("刷新本地状态").click());
      assert.match(host.textContent!, text); assert.match(host.textContent!, /版本 1.0/);
      assert.match(host.textContent!, /本机已记录的权限：docx:document:readonly/);
      assert.match(host.querySelector("details")!.textContent!, /lark-cli auth login/);
      assert.equal(host.querySelectorAll("details")[1].querySelector("summary")!.textContent, "权限详情（1 项）");
      assert.equal(host.querySelectorAll("details")[1].hasAttribute("open"), false);
    }
    fail = true; await act(async () => button("刷新本地状态").click());
    assert.match(host.querySelector('[role="alert"]')!.textContent!, /本地图言连接已失效/);
    assert.match(host.textContent!, /连接状态未读取/); assert.doesNotMatch(host.textContent!, /本机登录可用/);
    assert.ok(calls.every((entry) => entry === "status"));
    assert.equal(JSON.stringify(data), before);
  } finally { await act(async () => root.unmount()); Object.assign(larkApi, original); }
});
