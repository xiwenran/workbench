import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import { larkApi, type LarkStatus, type LarkTargets } from "../lib/lark-api.js";
import { LarkConnectionPanel, safeLarkUrl } from "./LarkConnectionPanel.js";

test("飞书链接只接受指定域名内容地址", () => {
  const syntheticUserUrl = new URL("https://sample.feishu.cn/docx/sample");
  syntheticUserUrl.username = "fixture-user";
  for (const url of ["https://sample.feishu.cn/docx/sample", "https://sample.larksuite.com/drive/folder/sample", "https://feishu.cn/wiki/sample"]) assert.ok(safeLarkUrl(url));
  for (const url of ["javascript:alert(1)", "http://sample.feishu.cn/docx/sample", "https://feishu.cn.evil.test/docx/sample", syntheticUserUrl.toString(), "https://sample.feishu.cn:444/docx/sample", "https://sample.feishu.cn/auth", "https://sample.feishu.cn/folder/sample"]) assert.equal(safeLarkUrl(url), undefined);
});

test("四种登录状态与版本分开，常用入口显式保存，错误不变成假成功", async () => {
  const original = { ...larkApi };
  const calls: string[] = [];
  const saved: unknown[] = [];
  let fail = false;
  let saveFail = false;
  let status: LarkStatus = { toolAvailable: false, version: null, userAuthState: "unknown", scopes: [], error: "未找到连接工具" };
  let data: LarkTargets = { targets: [] };
  larkApi.status = async () => { calls.push("status"); if (fail) throw new Error("本地图言连接已失效，请重新打开图言后重试。"); return status; };
  larkApi.targets = async () => { calls.push("targets"); return data; };
  larkApi.saveTarget = async (target) => { if (saveFail) throw new Error("常用入口无法保存"); saved.push(target); data = { targets: [{ ...target, id: "entry-1", kind: "docx", updatedAt: "2026-10-05" }] }; return data; };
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
  async function input(label: string, value: string) {
    const node = host.querySelector(`[aria-label="${label}"]`) as HTMLInputElement;
    if (!node.type) node.type = "text";
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(node, value); node.dispatchEvent(new window.Event("input", { bubbles: true })); });
  }
  try {
    await act(async () => root.render(React.createElement(LarkConnectionPanel)));
    assert.deepEqual(calls, ["status", "targets"]); assert.equal(saved.length, 0);
    assert.match(host.textContent!, /未连接/); assert.match(host.textContent!, /尚未保存常用入口/);
    assert.equal(host.querySelector("details")!.hasAttribute("open"), false);
    assert.equal([...host.querySelectorAll("button")].some((entry) => /登录|授权|上传/.test(entry.textContent!)), false);
    for (const [userAuthState, text] of [["needsAuthorization", /需重新授权/], ["needsRefresh", /登录需刷新/], ["unknown", /登录状态尚未确认/], ["ready", /本机登录可用，具体文档访问与操作尚未验证/]] as const) {
      status = { toolAvailable: true, version: "1.0", userAuthState, scopes: ["docx:document:readonly"] };
      await act(async () => button("刷新本地状态").click());
      assert.match(host.textContent!, text); assert.match(host.textContent!, /版本 1.0/);
    }
    await input("入口名称", "示例入口"); await input("飞书内容链接", "javascript:alert(1)");
    assert.equal(button("保存常用入口").disabled, true);
    await input("飞书内容链接", "https://sample.feishu.cn/docx/sample");
    assert.equal(saved.length, 0); assert.equal(button("保存常用入口").disabled, false);
    await act(async () => host.querySelector("form")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })));
    assert.deepEqual(saved, [{ name: "示例入口", url: "https://sample.feishu.cn/docx/sample" }]);
    assert.match(host.textContent!, /已保存常用入口，仅记录本地名称和链接/);
    assert.equal(host.querySelector("a")!.getAttribute("rel"), "noopener noreferrer");
    await input("入口名称", "保存失败入口"); await input("飞书内容链接", "https://sample.feishu.cn/wiki/sample");
    saveFail = true;
    await act(async () => host.querySelector("form")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })));
    assert.match(host.querySelector('[role="alert"]')!.textContent!, /常用入口无法保存/);
    assert.doesNotMatch(host.textContent!, /已保存常用入口，仅记录/); assert.equal(saved.length, 1);
    data = { targets: [{ id: "bad", name: "<script>示例</script>", url: "javascript:alert(1)", kind: "docs", updatedAt: "2026-10-05" }] };
    await act(async () => button("刷新本地状态").click());
    assert.equal(host.querySelector("script"), null); assert.equal(host.querySelector("a"), null);
    fail = true; await act(async () => button("刷新本地状态").click());
    assert.match(host.querySelector('[role="alert"]')!.textContent!, /本地图言连接已失效/);
    assert.match(host.textContent!, /连接状态未读取/); assert.doesNotMatch(host.textContent!, /本机登录可用/);
    assert.ok(calls.every((entry) => entry === "status" || entry === "targets"));
  } finally { await act(async () => root.unmount()); Object.assign(larkApi, original); }
});
