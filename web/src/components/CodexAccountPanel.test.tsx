import test from "node:test";
import assert from "node:assert/strict";
import React, { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import type { CodexAccountStatus } from "@core/codex-account-types.js";
import { CodexAccountPanel } from "./CodexAccountPanel.js";
import { codexAccountApi } from "../lib/codex-account-api.js";
import { workbenchApi } from "../lib/workbench-api.js";

function status(state: CodexAccountStatus["state"]): CodexAccountStatus {
  return { state, engine: { managed: true, available: true, source: "bundled", runtimeVersion: "test-engine", platform: null, arch: null },
    account: null, requiresOpenaiAuth: true, models: [], preference: null, rateLimits: [], imageGeneration: "unverified" };
}

test("已登录提示选择模型，出图默认使用 GPT 内置服务，多桶保留名称与ID", () => {
  globalThis.React = React;
  const ready = status("ready");
  ready.rateLimits = [{ limitId: "codex", limitName: "Codex", primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: null }, secondary: null },
    { limitId: "work", limitName: "Work", primary: { usedPercent: null, windowDurationMins: null, resetsAt: null }, secondary: null }];
  const html = renderToStaticMarkup(<CodexAccountPanel status={ready} disconnected={false} refresh={async () => {}} />);
  assert.match(html, /没有有效模型选择/);
  assert.match(html, /5 小时额度 · 剩余 80%/); assert.match(html, /Work/); assert.match(html, /暂不可用/);
  assert.doesNotMatch(html, /状态待确认|最近一次图片生成未成功/);
  ready.imageGeneration = "failed";
  assert.match(renderToStaticMarkup(<CodexAccountPanel status={ready} disconnected={false} refresh={async () => {}} />), /查看原因并重试/);
  assert.doesNotMatch(html, /使用本机/);
});

test("每周额度显示本地时区重置时间，空额度保留不可用状态", () => {
  globalThis.React = React;
  const ready = status("ready");
  const resetsAt = 1800000000;
  ready.rateLimits = [{ limitId: "codex", limitName: "Codex", primary: { usedPercent: 25, windowDurationMins: 10080, resetsAt }, secondary: null }];
  const html = renderToStaticMarkup(<CodexAccountPanel status={ready} disconnected={false} refresh={async () => {}} />);
  assert.match(html, /每周额度 · 剩余 75%/);
  assert.ok(html.includes(`${new Date(resetsAt * 1000).toLocaleString("zh-CN")} 重置`));
  assert.doesNotMatch(html, /10080 分钟/);
  ready.rateLimits = [];
  assert.match(renderToStaticMarkup(<CodexAccountPanel status={ready} disconnected={false} refresh={async () => {}} />), /当前额度暂不可用/);
});

test("登录连击只发一次，授权地址立即交原生桥；等待时取消且释放pending", async () => {
  const { window } = parseHTML("<html><body><div id='root'></div></body></html>");
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:" } });
  Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement, Node: window.Node, React });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const host = window.document.getElementById("root")!;
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(host);
  const originalLogin = codexAccountApi.login, originalCancel = codexAccountApi.cancel, originalOpen = workbenchApi.openExternal;
  let calls = 0, cancelled = 0, opened = "", stored = false;
  Object.defineProperty(window, "localStorage", { configurable: true, value: { setItem() { stored = true; } } });
  let resolveLogin!: (value: { loginId: string; authUrl: string }) => void;
  codexAccountApi.login = () => { calls++; return new Promise((resolve) => { resolveLogin = resolve; }); };
  workbenchApi.openExternal = async (url) => { opened = url; };
  codexAccountApi.cancel = async (id) => { assert.equal(id, "fake-login"); cancelled++; };
  let current = status("signed-out");
  const render = () => root.render(<CodexAccountPanel status={current} disconnected={false} refresh={async () => { current = status("logging-in"); render(); }} />);
  try {
    await act(async () => { render(); });
    const button = Array.from(host.querySelectorAll("button")).find((item) => item.textContent === "登录 ChatGPT")!;
    await act(async () => { button.click(); button.click(); });
    assert.equal(calls, 1); assert.equal(button.hasAttribute("disabled"), true);
    await act(async () => { resolveLogin({ loginId: "fake-login", authUrl: "https://example.invalid/fake-auth" }); });
    assert.equal(opened, "https://example.invalid/fake-auth"); assert.equal(stored, false);
    assert.doesNotMatch(host.innerHTML, /fake-auth/);
    const cancel = Array.from(host.querySelectorAll("button")).find((item) => item.textContent === "取消登录")!;
    await act(async () => { cancel.click(); cancel.click(); });
    assert.equal(cancelled, 1);
  } finally {
    await act(async () => { root.unmount(); });
    codexAccountApi.login = originalLogin; codexAccountApi.cancel = originalCancel; workbenchApi.openExternal = originalOpen;
  }
});

test('存储失败可重试恢复，DeepSeek 错误状态可点击重试验证',async context=>{
 const {aiProviderApi}=await import('../lib/ai-provider-client.js');
 const {window}=parseHTML("<html><body><div id='root'></div></body></html>");
 Object.assign(globalThis,{window,document:window.document,HTMLElement:window.HTMLElement,Node:window.Node,React});
 Object.defineProperty(globalThis,'navigator',{configurable:true,value:window.navigator});
 (globalThis as any).IS_REACT_ACT_ENVIRONMENT=true;
 let denied=true,reads=0,keyTests=0;
 const snapshot=()=>({defaultProvider:'openai' as const,providers:[
  {id:'deepseek' as const,label:'DeepSeek' as const,state:denied?'error' as const:'unconfigured' as const,configured:!denied,models:[],preference:null,quota:{state:'unsupported' as const},capabilities:{imageGeneration:false,realtime:false,webSearch:false},...(denied?{errorCode:'STORAGE_ACCESS_DENIED' as const,error:'系统未允许访问钥匙串'}:{})},
 ]});
 context.mock.method(aiProviderApi,'status',async()=>{reads++;return snapshot();});
 context.mock.method(aiProviderApi,'test',async()=>{keyTests++;denied=false;return snapshot();});
 context.mock.method(aiProviderApi,'subscribe',()=>()=>{});
 const {createRoot}=await import('react-dom/client');const host=window.document.getElementById('root')!,root=createRoot(host);
 const button=(text:string)=>Array.from(host.querySelectorAll('button')).find(b=>b.textContent===text)!;
 try{
  await act(async()=>root.render(<CodexAccountPanel status={status('signed-out')} disconnected={false} refresh={async()=>{}}/>));
  await act(async()=>button('DeepSeek').click());
  assert.ok(button('重试验证连接'));assert.equal(button('重试验证连接').disabled,false);assert.equal(keyTests,0);
  await act(async()=>button('重试验证连接').click());assert.equal(keyTests,1);
  assert.doesNotMatch(host.textContent!,/系统未允许访问钥匙串|重试验证连接/);
  assert.ok(reads>=1);
 }finally{await act(async()=>root.unmount());}
});

test("桌面端默认值卡片渲染可切换的审批方式下拉框，不再显示跟随 Echo", async () => {
  const { window } = parseHTML("<html><body><div id='root'></div></body></html>");
  const storage = new Map<string, string>();
  Object.defineProperty(window, "localStorage", {
    configurable: true,
    value: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => { storage.set(k, v); },
    },
  });
  Object.defineProperty(window, "__TAURI_INTERNALS__", { configurable: true, value: { invoke: async () => null } });
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 800 });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: 600 });
  Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement, Node: window.Node, Event: window.Event, React });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  window.HTMLElement.prototype.getBoundingClientRect = () => ({ left: 100, top: 100, right: 240, bottom: 132, width: 140, height: 32, x: 100, y: 100, toJSON() {} });
  const { createRoot } = await import("react-dom/client");
  const host = window.document.getElementById("root")!;
  const root = createRoot(host);
  try {
    await act(async () => root.render(<CodexAccountPanel status={status("ready")} disconnected={false} refresh={async () => {}} />));
    assert.doesNotMatch(host.textContent ?? "", /跟随 Echo/);
    const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="默认审批方式"]');
    assert.ok(trigger, "应渲染默认审批方式下拉触发器");
    assert.match(trigger.textContent ?? "", /帮我批准/);
    await act(async () => trigger.click());
    const customOption = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'))
      .find((btn) => (btn.textContent ?? "").includes("自定义（config.toml）"));
    assert.ok(customOption, "应包含自定义（config.toml）选项");
    await act(async () => customOption.click());
    assert.equal(storage.get("tuyan.ui.defaultApproval"), "custom");
  } finally {
    await act(async () => root.unmount());
    Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
  }
});
