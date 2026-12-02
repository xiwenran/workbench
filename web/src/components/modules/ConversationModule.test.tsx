import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import React, { act } from "react";
import { parseHTML as parseDocument } from "linkedom";
function parseHTML(source:string){const result=parseDocument(source);result.window.requestAnimationFrame=(callback:FrameRequestCallback)=>setTimeout(()=>callback(Date.now()),16) as unknown as number;result.window.cancelAnimationFrame=(id:number)=>clearTimeout(id);return result;}
import { editComposerDraft, composerSource, artifactPaths, conversationError, toolResult, threadTitle } from "./ConversationModule.js";
import { ConversationModule } from "./ConversationModule.js";
import { conversationApi } from "../../lib/conversation-api.js";
import { projectContentApi } from "../../lib/project-content-api.js";
import type { BootstrapState } from "../../shared/contracts.js";
import type { KnowledgePreparationHandoff } from "../../lib/conversation-api.js";
import { knowledgeApi } from "../../lib/knowledge-api.js";
import { codexAccountApi } from "../../lib/codex-account-api.js";
import type { KnowledgeSaveHandoff } from "../KnowledgeSavePanel.js";
import { ConversationDataSettings } from "../ConversationDataSettings.js";

test("结果列表切换本地图片时读取所点文件并清除旧预览", async context => {
  const thread = { id: "preview-thread", cwd: "/work", name: "预览样本" };
  context.mock.method(conversationApi, "preferences", async () => ({ pinnedThreads: [], collapsedCwds: [] }));
  context.mock.method(conversationApi, "skills", async (cwd: string) => ({ cwd, skills: [], errors: [] }));
  context.mock.method(conversationApi, "clientState", async () => ({}));
  context.mock.method(conversationApi, "list", async () => ({ threads: [thread], nextCursor: null }));
  context.mock.method(conversationApi, "events", () => () => {});
  context.mock.method(conversationApi, "readPage", async () => ({ thread,
    turns: [{ id: "turn", status: "completed", items: [{ id: "result", type: "commandExecution", paths: ["/work/第一.png", "/work/第二.jpg"] }] }],
    nextCursor: null, eventCursor: 0, eventEpoch: "test", historyMode: "native" }));
  const requests: string[] = [];
  let finish!: (response: Response) => void;
  const waiting = new Promise<Response>(resolve => { finish = resolve; });
  context.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname !== "/api/conversations/preview-thread/file-preview") return Response.json({ error: "当前用例只模拟文件预览" }, { status: 404 });
    requests.push(url.searchParams.get("path")!);
    return requests.length === 1 ? new Response("image", { headers: { "Content-Type": "image/png" } }) : waiting;
  });
  const { window } = parseHTML("<html><body></body></html>");
  window.document.oninput = null;
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:" } });
  Object.defineProperty(window, "localStorage", { configurable: true, value: { getItem: () => null, setItem: () => {} } });
  Object.assign(globalThis, { React, window, document: window.document, HTMLElement: window.HTMLElement,
    HTMLTextAreaElement: window.HTMLTextAreaElement, HTMLInputElement: window.HTMLInputElement,
    Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  const host = document.createElement("div"); document.body.append(host);
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(host);
  const button = (name: string) => [...host.querySelectorAll<HTMLButtonElement>(".conversation__preview button")].find(node => node.textContent === name)!;
  try {
    await act(async () => root.render(<ConversationModule bootstrap={{ settings: { projectRoot: "/work" }, projects: [] } as unknown as BootstrapState} selectedProjectId="" />));
    await act(async () => host.querySelector<HTMLButtonElement>('button[title="预览样本"]')!.click());
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="打开检查器"]')!.click());
    await act(async () => button("第一.png").click());
    assert.ok(host.querySelector('.conversation__preview img[alt="第一.png"]'));
    await act(async () => button("第二.jpg").click());
    assert.equal(host.querySelector('.conversation__preview img[alt="第一.png"]'), null);
    assert.match(host.querySelector(".conversation__preview")?.textContent ?? "", /正在读取文件/);
    await act(async () => finish(new Response("image", { headers: { "Content-Type": "image/jpeg" } })));
    assert.ok(host.querySelector('.conversation__preview img[alt="第二.jpg"]'));
    assert.deepEqual(requests, ["/work/第一.png", "/work/第二.jpg"]);
  } finally {
    finish(Response.json({}));
    await act(async () => root.unmount());
  }
});

test("会话结果预览渲染 Markdown，并展示文件夹中的真实项目", async context => {
  const thread = { id: "preview-thread", cwd: "/work", name: "文件与目录预览" };
  const notes = "/work/核对说明.md";
  const folder = "/work/复习课件";
  const requests: string[] = [];
  context.mock.method(conversationApi, "preferences", async () => ({ pinnedThreads: [], collapsedCwds: [] }));
  context.mock.method(conversationApi, "skills", async (cwd: string) => ({ cwd, skills: [], errors: [] }));
  context.mock.method(conversationApi, "clientState", async () => ({}));
  context.mock.method(conversationApi, "list", async () => ({ threads: [thread], nextCursor: null }));
  context.mock.method(conversationApi, "events", () => () => {});
  context.mock.method(conversationApi, "readPage", async () => ({ thread,
    turns: [{ id: "turn", status: "completed", items: [{ id: "result", type: "commandExecution", paths: [notes, folder] }] }],
    nextCursor: null, eventCursor: 0, eventEpoch: "test", historyMode: "native" }));
  context.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname !== "/api/conversations/preview-thread/file-preview") return Response.json({}, { status: 404 });
    const path = url.searchParams.get("path")!;
    requests.push(path);
    if (path === folder) return Response.json({ path, entries: [
      { name: "子目录", kind: "directory" },
      { name: "索引.md", kind: "file" },
      { name: "样例.pptx", kind: "file" }
    ], entryTotal: 3, images: [], total: 0 });
    if (path === notes) return Response.json({ path, content: "# 核对说明\n\n| 类别 | 结果 |\n| --- | --- |\n| 课件 | **已核对** |\n\n<img src=\"https://fixture.example/image.png\">", truncated: false });
    if (path === `${folder}/索引.md`) return Response.json({ path, content: "# 子目录索引" });
    return Response.json({}, { status: 404 });
  });
  const { window } = parseHTML("<html><body></body></html>");
  window.document.oninput = null;
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:" } });
  Object.defineProperty(window, "localStorage", { configurable: true, value: { getItem: () => null, setItem: () => {} } });
  Object.assign(globalThis, { React, window, document: window.document, HTMLElement: window.HTMLElement,
    HTMLTextAreaElement: window.HTMLTextAreaElement, HTMLInputElement: window.HTMLInputElement,
    Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  const host = document.createElement("div"); document.body.append(host);
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(host);
  const button = (name: string) => [...host.querySelectorAll<HTMLButtonElement>(".conversation__preview button")].find(node => node.textContent === name)!;
  try {
    await act(async () => root.render(<ConversationModule bootstrap={{ settings: { projectRoot: "/work" }, projects: [] } as unknown as BootstrapState} selectedProjectId="" />));
    await act(async () => host.querySelector<HTMLButtonElement>('button[title="文件与目录预览"]')!.click());
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="打开检查器"]')!.click());
    await act(async () => button("核对说明.md").click());
    assert.equal(host.querySelector(".conversation__preview h1")?.textContent, "核对说明");
    assert.equal(host.querySelector(".conversation__preview table strong")?.textContent, "已核对");
    assert.equal(host.querySelector(".conversation__preview img"), null);
    await act(async () => button("复习课件").click());
    const directory = host.querySelector('[aria-label="文件夹预览"]');
    assert.match(directory?.textContent ?? "", /文件夹 · 3 项.*子目录.*索引.md.*样例.pptx/);
    assert.equal(button("样例.pptx"), undefined, "二进制文件只展示名称");
    await act(async () => button("索引.md").click());
    assert.equal(host.querySelector(".conversation__preview h1")?.textContent, "子目录索引");
    assert.deepEqual(requests, [notes, folder, `${folder}/索引.md`]);
  } finally {
    await act(async () => root.unmount());
  }
});

test("历史向上滚动续读，保留阅读位置并拒绝重复请求", async context => {
  const thread = { id: "history", cwd: "/work", name: "长会话样本" };
  const calls: string[] = [];
  let finishPage!: () => void;
  const pageReady = new Promise<void>(resolve => { finishPage = resolve; });
  context.mock.method(conversationApi, "preferences", async () => ({ pinnedThreads: [], collapsedCwds: [] }));
  context.mock.method(conversationApi, "skills", async (cwd: string) => ({ cwd, skills: [], errors: [] }));
  context.mock.method(conversationApi, "clientState", async () => ({}));
  context.mock.method(conversationApi, "list", async () => ({ threads: [thread], nextCursor: null }));
  context.mock.method(conversationApi, "events", () => () => {});
  context.mock.method(conversationApi, "readPage", async (_id, options) => {
    if (options?.cursor) {
      calls.push(options.cursor);
      await pageReady;
    }
    const id = options?.cursor ? "older" : "recent";
    return { thread, turns: [{ id, status: "completed", items: [{ id: `reply-${id}`, type: "agentMessage", text: id }] }],
      nextCursor: options?.cursor ? null : "before-20", eventCursor: 0, eventEpoch: "test", historyMode: "native" };
  });
  const { window } = parseHTML("<html><body></body></html>");
  window.document.oninput = null;
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:" } });
  Object.defineProperty(window, "localStorage", { configurable: true, value: { getItem: () => null, setItem: () => {} } });
  Object.assign(globalThis, { React, window, document: window.document, HTMLElement: window.HTMLElement,
    HTMLTextAreaElement: window.HTMLTextAreaElement, HTMLInputElement: window.HTMLInputElement,
    Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  const host = document.createElement("div");
  document.body.append(host);
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<ConversationModule bootstrap={{ settings: { projectRoot: "/work" }, projects: [] } as unknown as BootstrapState} selectedProjectId="" />));
    await act(async () => host.querySelector<HTMLButtonElement>('button[title="长会话样本"]')!.click());
    const viewport = host.querySelector<HTMLDivElement>(".conversation__messages")!;
    const recent = host.querySelector<HTMLElement>('[data-turn-id="recent"]')!;
    Object.defineProperties(viewport, {
      scrollHeight: { value: 500 }, clientHeight: { value: 200 },
      getBoundingClientRect: { value: () => ({ top: 0 }) },
    });
    Object.defineProperty(recent, "getBoundingClientRect", { value: () => {
      const top = [...viewport.querySelectorAll("[data-turn-id]")].indexOf(recent) * 80 - viewport.scrollTop;
      return { top, bottom: top + 80 };
    } });
    const scroll = (top: number) => {
      viewport.scrollTop = top;
      viewport.dispatchEvent(new window.Event("scroll"));
    };
    await act(async () => scroll(200));
    assert.deepEqual(calls, []);
    await act(async () => { scroll(30); scroll(15); });
    assert.deepEqual(calls, ["before-20"]);
    await act(async () => finishPage());
    assert.deepEqual([...viewport.querySelectorAll<HTMLElement>("[data-turn-id]")].map(node => node.dataset.turnId), ["older", "recent"]);
    assert.equal(viewport.scrollTop, 95);
  } finally {
    finishPage();
    await act(async () => root.unmount());
  }
});

test("独立执行会话使用专用输入，父回合结束不自动停止关联任务", async context => {
  const original = { ...conversationApi };
  const warnings: string[] = [];
  context.mock.method(console, "error", (...args: unknown[]) => { warnings.push(args.map(String).join(" ")); });
  const contract = { name: "协作任务", goal: "处理同范围文件", references: ["/work/a.md"], writableFiles: ["/work/b.md"], completionCriteria: ["核对结果"], resultLocations: ["/work/b.md"] };
  const task = { kind: "independent" as const, taskId: "independent-task", revision: 1, controllerThreadId: "controller", executorThreadId: "executor", cwd: "/work", contract, contractHash: "hash", previewId: "preview", generation: 1, currentTurnId: "execute-turn", executionState: "running" as const, reviewState: "unreviewed" as const, evidenceRefs: [], createdAt: "now", updatedAt: "now" };
  const events = new Map<string, Parameters<typeof conversationApi.events>[1]>(); let stopped = 0, ordinarySends = 0;
  conversationApi.preferences = async () => ({ pinnedThreads: [], collapsedCwds: [] }); conversationApi.savePreferences = async value => value;
  conversationApi.skills = async cwd => ({ cwd, skills: [], errors: [] }); conversationApi.clientState = async () => ({}); conversationApi.saveClientState = async () => ({});
  conversationApi.list = async () => ({ threads: [{ id: "controller", name: "主会话", cwd: "/work" }, { id: "executor", name: "执行会话", cwd: "/work" }], nextCursor: null });
  conversationApi.readPage = async id => ({ thread: { id, cwd: "/work", name: id === "controller" ? "主会话" : "执行会话" }, link: { threadId: id, cwd: "/work", createdAt: "now", ...(id === "executor" ? { collaboration: { kind: "independent", taskId: task.taskId, role: "executor" } as const } : {}) }, turns: [], nextCursor: null, eventCursor: 0, eventEpoch: "test", historyMode: "native" });
  conversationApi.readCollaboration = async () => ({ tasks: [task], messages: [], questions: [] });
  conversationApi.stopCollaboration = async () => { stopped++; return task; };
  conversationApi.send = async () => { ordinarySends++; throw new Error("独立任务不能走普通发送"); };
  conversationApi.events = (id, callback) => { events.set(id, callback); return () => {}; };
  const { window } = parseHTML("<html><body></body></html>"); window.document.oninput = null;
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:" } });
  const storage = new Map<string, string>(); Object.defineProperty(window, "localStorage", { configurable: true, value: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) } });
  Object.assign(globalThis, { React, window, document: window.document, HTMLElement: window.HTMLElement, HTMLTextAreaElement: window.HTMLTextAreaElement, HTMLInputElement: window.HTMLInputElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true }); Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  const host = document.createElement("div"); document.body.append(host); const { createRoot } = await import("react-dom/client"); const root = createRoot(host);
  const button = (text: string) => [...host.querySelectorAll<HTMLButtonElement>("button")].find(node => node.textContent === text);
  try {
    await act(async () => root.render(<ConversationModule bootstrap={{ settings: { projectRoot: "/work" }, projects: [] } as unknown as BootstrapState} selectedProjectId="" />));
    await act(async () => button("主会话")!.click()); assert.ok(button("打开执行会话")); assert.ok(host.querySelector('[aria-label="打开协作任务：协作任务"]'));
    assert.equal(host.querySelectorAll('.conversation__nav-thread-main[title="主会话"]').length, 1);
    assert.equal(host.querySelectorAll('.conversation__nav-thread-main[title="执行会话"]').length, 0);
    assert.equal(host.querySelectorAll('[aria-label="打开协作任务：协作任务"]').length, 1);
    await act(async () => events.get("controller")?.({ method: "turn/completed", params: { threadId: "controller", turn: { id: "parent-turn", status: "completed" } } })); assert.equal(stopped, 0);
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="打开协作任务：协作任务"]')!.click());
    assert.equal(host.querySelector(".conversation__composer"), null); assert.ok(button("打开主会话")); assert.ok(button("发送补充"));
    assert.equal(button("新建独立协作任务"), undefined); assert.equal(ordinarySends, 0);
    await act(async () => button("停止任务")!.click()); assert.equal(stopped, 1);
    assert.equal(warnings.filter(value => value.includes("same key")).length, 0, "关联侧栏与时间线使用独立身份且没有重复关系");
  } finally { await act(async () => root.unmount()); Object.assign(conversationApi, original); }
});

test("接续主控只提交文字并锁定既定权限，退休主控隐藏输入", async context => {
  const original = { ...conversationApi }; const sent: unknown[] = []; let state: "active" | "retired" = "active";
  conversationApi.preferences = async () => ({ pinnedThreads: [], collapsedCwds: [] }); conversationApi.savePreferences = async value => value;
  conversationApi.skills = async cwd => ({ cwd, skills: [], errors: [] }); conversationApi.clientState = async () => ({ "next-controller": { draft: "", controls: { provider: "openai", model: "gpt-6.1-sol", effort: "medium", permissions: ":danger-full-access" } } }); conversationApi.saveClientState = async () => ({});
  conversationApi.list = async () => ({ threads: [{ id: "next-controller", name: "接续主控", cwd: "/work" }], nextCursor: null });
  conversationApi.readPage = async id => ({ thread: { id, cwd: "/work", name: "接续主控" }, link: { threadId: id, cwd: "/work", createdAt: "now", controllerContinuation: { previewId: "handoff", state, writable: false } }, turns: [], nextCursor: null, eventCursor: 0, eventEpoch: "test", historyMode: "native" });
  conversationApi.readCollaboration = async () => ({ tasks: [], messages: [], questions: [] }); conversationApi.listCollaborationOutcomes = async () => [];
  conversationApi.events = () => () => {}; conversationApi.send = async (_id, input) => { sent.push(input); return { turnId: "next-turn" }; };
  const { window } = parseHTML("<html><body></body></html>"); window.document.oninput = null;
  Object.defineProperty(window,"location",{configurable:true,value:{protocol:"http:"}});
  Object.assign(globalThis,{React,window,document:window.document,HTMLElement:window.HTMLElement,HTMLTextAreaElement:window.HTMLTextAreaElement,HTMLInputElement:window.HTMLInputElement,Event:window.Event,Node:window.Node,IS_REACT_ACT_ENVIRONMENT:true});Object.defineProperty(globalThis,"navigator",{configurable:true,value:window.navigator});
  const host=document.createElement("div");document.body.append(host);const {createRoot}=await import("react-dom/client");const root=createRoot(host);
  try {
    await act(async()=>root.render(<ConversationModule bootstrap={{settings:{projectRoot:"/work"},projects:[]} as unknown as BootstrapState} selectedProjectId=""/>));
    await act(async()=>[...host.querySelectorAll<HTMLButtonElement>("button")].find(node=>node.textContent==="接续主控")!.click());
    const input=host.querySelector<HTMLTextAreaElement>(".conversation__composer textarea")!;assert.ok(input);
    await act(async()=>{Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype,"value")!.set!.call(input,"继续核对当前任务");input.dispatchEvent(new window.Event("input",{bubbles:true}));});
    await act(async()=>host.querySelector<HTMLButtonElement>(".conversation__send")!.click());
    assert.deepEqual(sent,[{text:"继续核对当前任务",composerSource:{text:"继续核对当前任务",userRanges:[{start:0,end:"继续核对当前任务".length}]}}]);
    state="retired";await act(async()=>root.render(<ConversationModule key="retired" bootstrap={{settings:{projectRoot:"/work"},projects:[]} as unknown as BootstrapState} selectedProjectId=""/>));
    await act(async()=>[...host.querySelectorAll<HTMLButtonElement>("button")].find(node=>node.textContent==="接续主控")!.click());
    assert.equal(host.querySelector(".conversation__composer"),null);
  } finally {await act(async()=>root.unmount());Object.assign(conversationApi,original);}
});

beforeEach(context => { context.mock.method(codexAccountApi, "subscribe", () => () => {}); });

test("新聊天目录选择保留未发送内容，取消和登记失败不改目标，已有会话草稿隔离", async () => {
  const original = { ...conversationApi }, subscribe = codexAccountApi.subscribe;
  conversationApi.preferences = async () => ({ pinnedThreads: [], collapsedCwds: [] });
  conversationApi.savePreferences = async value => value;
  conversationApi.skills = async cwd => ({ cwd, skills: [], errors: [] });
  conversationApi.list = async () => ({ threads: [{ id: "existing", cwd: "/one", name: "已有草稿" }], nextCursor: null });
  conversationApi.clientState = async () => ({ "new:/one": { draft: "新聊天草稿", controls: { effort: "high" }, attachments: [{ type: "mention", path: "/one/a.txt", name: "a.txt" }] }, existing: { draft: "旧会话草稿", attachments: [{ type: "mention", path: "/one/b.txt", name: "b.txt" }] } });
  conversationApi.saveClientState = async () => ({});
  conversationApi.readPage = async id => ({ thread: { id, cwd: "/one" }, turns: [], nextCursor: null, eventCursor: 0, eventEpoch: "test", historyMode: "native" });
  let receive: Parameters<typeof conversationApi.events>[1] | undefined;
  conversationApi.events = (_id, callback) => { receive = callback; return () => {}; };
  codexAccountApi.subscribe = () => () => {};
  let starts = 0; conversationApi.start = async () => { starts++; throw new Error("本例不发送"); };
  const { window } = parseHTML("<html><body></body></html>"); window.document.oninput = null;
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:" } });
  const storage = new Map([["tuyan.conversation.panelWidth", "620"]]);
  Object.defineProperty(window, "localStorage", { configurable: true, value: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) } });
  Object.assign(globalThis, { React, window, document: window.document, HTMLElement: window.HTMLElement, HTMLTextAreaElement: window.HTMLTextAreaElement, HTMLInputElement: window.HTMLInputElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  const host = document.createElement("div"); document.body.append(host);
  const { createRoot } = await import("react-dom/client"); const root = createRoot(host);
  let selection: string | null = null; let fail = false;
  const render = async () => act(async () => root.render(<ConversationModule bootstrap={{ settings: { projectRoot: "/one" }, projects: [] } as unknown as BootstrapState} selectedProjectId="" onAddWorkspaceDirectory={async () => { if (fail) throw new Error("登记失败"); return selection; }} />));
  const click = async (selector: string) => act(async () => { const button = host.querySelector(selector) as HTMLButtonElement; assert.ok(button, selector); button.click(); });
  const pick = async () => { await click(".conversation__cwd-trigger"); const button = [...host.querySelectorAll<HTMLButtonElement>(".conversation__cwd-menu > button")].find(node => node.textContent === "选择新文件夹…"); assert.ok(button); await act(async () => button.click()); };
  try {
    await render(); assert.equal((host.querySelector("textarea") as HTMLTextAreaElement).value, "新聊天草稿");
    const main = host.querySelector(".conversation__main") as HTMLElement;
    let measuredWidth = 1400;
    main.getBoundingClientRect = () => ({ width: measuredWidth } as DOMRect);
    await act(async () => window.dispatchEvent(new window.Event("resize")));
    assert.equal(main.style.getPropertyValue("--conversation-panel-width"), "620px", "恢复本机上次宽度");
    assert.match(main.className, /conversation__main--split/);
    measuredWidth = 900; await act(async () => window.dispatchEvent(new window.Event("resize")));
    assert.equal(main.style.getPropertyValue("--conversation-panel-width"), "380px", "主聊天至少保留520px");
    measuredWidth = 700; await act(async () => window.dispatchEvent(new window.Event("resize")));
    assert.doesNotMatch(main.className, /conversation__main--split/, "窄窗切换覆盖栏");
    await click('[aria-label="新聊天"]'); await click('[aria-label="新聊天"]');
    assert.equal((host.querySelector("textarea") as HTMLTextAreaElement).value, "新聊天草稿"); assert.match(host.querySelector(".conversation__composer")!.textContent!, /a.txt/);
    await click(".conversation__cwd-trigger");
    await act(async () => host.dispatchEvent(new window.Event("mousedown", { bubbles: true })));
    assert.equal(host.querySelector(".conversation__cwd-menu"), null);
    await click(".conversation__cwd-trigger");
    await act(async () => { const event = new window.Event("keydown", { bubbles: true }); Object.defineProperty(event, "key", { value: "Escape" }); document.dispatchEvent(event); });
    assert.equal(host.querySelector(".conversation__cwd-menu"), null);
    await pick(); assert.equal(host.querySelector(".conversation__cwd-trigger")!.getAttribute("title"), "/one");
    await click(".conversation__cwd-trigger"); fail = true; await pick(); assert.match(host.textContent!, /文件夹未登记：登记失败/);
    assert.equal(host.querySelector(".conversation__cwd-trigger")!.getAttribute("title"), "/one");
    await click(".conversation__cwd-trigger"); fail = false; selection = "/two"; await pick();
    assert.equal(host.querySelector(".conversation__cwd-trigger")!.getAttribute("title"), "/two");
    assert.equal((host.querySelector("textarea") as HTMLTextAreaElement).value, "新聊天草稿"); assert.match(host.querySelector(".conversation__composer")!.textContent!, /a.txt/);
    await click(".conversation__nav-thread-main"); assert.equal((host.querySelector("textarea") as HTMLTextAreaElement).value, "旧会话草稿");
    assert.match(host.querySelector(".conversation__composer")!.textContent!, /b.txt/); assert.doesNotMatch(host.querySelector(".conversation__composer")!.textContent!, /a.txt/);
    const messages = host.querySelector(".conversation__messages") as HTMLElement;
    Object.defineProperties(messages, { scrollHeight: { configurable: true, value: 1000 }, clientHeight: { configurable: true, value: 400 }, scrollTop: { configurable: true, writable: true, value: 0 } });
    await act(async () => messages.dispatchEvent(new window.Event("scroll", { bubbles: true })));
    await act(async () => receive?.({ method: "item/agentMessage/delta", params: { threadId: "existing", turnId: "live", itemId: "answer", delta: "最新回复" } }));
    assert.equal(messages.scrollTop, 0, "上翻时流式回复不拉回");
    await click(".conversation__latest"); assert.equal(messages.scrollTop, 1000);
    await act(async () => receive?.({ method: "item/agentMessage/delta", params: { threadId: "existing", turnId: "live", itemId: "answer", delta: "继续回复" } }));
    assert.equal(messages.scrollTop, 1000);
    await click('[aria-label="新聊天"]'); assert.equal((host.querySelector("textarea") as HTMLTextAreaElement).value, "新聊天草稿");
    assert.equal(host.querySelector('.conversation__cwd-trigger')!.getAttribute('title'),'/two');
    assert.match(host.querySelector('.conversation__composer')!.textContent!,/a.txt/);
    assert.equal(starts, 0, "目录与草稿操作均未创建线程");
  } finally { await act(async () => root.unmount()); Object.assign(conversationApi, original); codexAccountApi.subscribe = subscribe; }
});

test("搜索下方的新聊天入口取消旧会话读取并隔离迟到结果", async () => {
  const original = { ...conversationApi }, accountSubscribe = codexAccountApi.subscribe;
  let resolveRead!: (value: Awaited<ReturnType<typeof conversationApi.readPage>>) => void;
  let readSignal: AbortSignal | undefined;
  let activations = 0;
  codexAccountApi.subscribe = () => () => undefined;
  conversationApi.preferences = async () => ({ pinnedThreads: [], collapsedCwds: [] });
  conversationApi.savePreferences = async value => value;
  conversationApi.list = async () => ({ threads: [{ id: "old-thread", cwd: "/fixture", name: "已有会话" }], nextCursor: null });
  conversationApi.skills = async cwd => ({ cwd, skills: [], errors: [] });
  conversationApi.events = () => () => undefined;
  conversationApi.readPage = (_id, options) => { readSignal = options?.signal; return new Promise(resolve => { resolveRead = resolve; }); };
  const { window } = parseHTML("<html><body></body></html>");
  window.document.oninput = null;
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:" } });
  Object.assign(globalThis, { window, document: window.document, React, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  const host = document.createElement("div"); document.body.append(host);
  const { createRoot } = await import("react-dom/client"); const root = createRoot(host);
  try {
    await act(async () => root.render(<ConversationModule bootstrap={{ settings: { projectRoot: "/fixture" }, projects: [] } as unknown as BootstrapState} selectedProjectId="" onActivate={() => { activations++; }} />));
    const nav = host.querySelector(".conversation__nav")!;
    assert.equal(nav.firstElementChild?.className, "conversation__search");
    const newChat = nav.firstElementChild!.nextElementSibling as HTMLButtonElement;
    assert.equal(newChat.className, "conversation__new-chat");
    assert.equal(newChat.getAttribute("aria-label"), "新聊天");
    assert.equal(nav.querySelector(".conversation__nav-heading button"), null);
    await act(async () => (nav.querySelector(".conversation__nav-thread-main") as HTMLButtonElement).click());
    assert.ok(resolveRead);
    assert.equal(readSignal?.aborted, false);
    const before = activations;
    await act(async () => newChat.click());
    assert.equal(activations, before + 1);
    assert.equal(readSignal?.aborted, true);
    await act(async () => resolveRead({ thread: { id: "old-thread", cwd: "/fixture" }, turns: [{ id: "old-turn", status: "completed", items: [{ id: "old-message", type: "agentMessage", text: "旧会话迟到正文" }] }], nextCursor: null, eventCursor: 0, eventEpoch: "old", historyMode: "native" }));
    assert.doesNotMatch(host.querySelector(".conversation__main")!.textContent!, /旧会话迟到正文/);
    assert.equal(nav.querySelector(".conversation__nav-thread-main.is-active"), null);
  } finally {
    await act(async () => root.unmount()); Object.assign(conversationApi, original); codexAccountApi.subscribe = accountSubscribe;
  }
});

test("维护建议只在展开侧区交现有panel，无项目草稿保存；选择变化隔离迟到建议", async () => {
  const original = { ...conversationApi }, account = codexAccountApi.subscribe; codexAccountApi.subscribe = () => () => undefined;
  const preparation: KnowledgePreparationHandoff = { requestId: "maintenance-request", intent: "维护合成项目", thread: { id: "maintenance-thread", cwd: "/prepare" }, link: { threadId: "maintenance-thread", cwd: "/prepare", createdAt: "now", preparation: { mode: "knowledgePreparation", contractVersion: 1, engineVersion: "0.160.0", requestId: "maintenance-request", workflowId: "obsidian-capture", maintenanceTools: 1, connection: { root: "/wiki", allowedDirectories: ["关于我"], readonly: true, enabled: true }, rule: { name: "obsidian-capture", path: "/capture", sha256: "a".repeat(64) }, companion: { id: "writing-methodology", path: "/writing", sha256: "b".repeat(64), bytes: 20 } } } };
  const preview = { previewId: "prepared", previewHash: "hash", expiresAt: Date.now() + 60000, version: "fixture", changes: [{ path: "关于我/项目总览.md", before: "完整旧项目", after: "完整新项目", diff: "完整差异", action: "更新项目" }] };
  let reads = 0, saved = 0, delayed = false;
  const releases: ((value: Awaited<ReturnType<typeof conversationApi.readMaintenanceSuggestion>>) => void)[] = [];
  const handoffs: import("../../lib/conversation-api.js").KnowledgeMaintenanceHandoff[] = [];
  conversationApi.list = async () => ({ threads: [], nextCursor: null }); conversationApi.preferences = async () => ({ pinnedThreads: [], collapsedCwds: [] }); conversationApi.savePreferences = async value => value; conversationApi.events = () => () => undefined;
  conversationApi.readPage = async () => ({ thread: { ...preparation.thread, status: { type: "idle" } }, link: preparation.link, turns: [{ id: "success-turn", status: "completed", items: [{ id: "final", type: "agentMessage", phase: "final_answer", text: "完整终稿" }] }], nextCursor: null, historyMode: "native", eventCursor: 0, eventEpoch: "maintenance" });
  conversationApi.readItemDetail = async () => ({ text: JSON.stringify({ id: "final", type: "agentMessage", phase: "final_answer", text: "完整终稿" }), nextOffset: null, detailMode: "fullThreadRead" }); conversationApi.readCaptureSuggestion = async () => ({ suggestion: null });
  conversationApi.readMaintenanceSuggestion = async () => { reads++; return delayed ? new Promise(resolve => { releases.push(resolve); }) : { suggestion: { workflow: "profile", preview } }; };
  conversationApi.saveCaptureDraft = async () => { saved++; assert.fail("维护交接不保存无关项目文稿"); };
  const { window } = parseHTML("<html><body></body></html>"); window.document.oninput = null; Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:" } });
  Object.assign(globalThis, { window, document: window.document, React, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true }); Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  const host = document.createElement("div"); document.body.append(host); const { createRoot } = await import("react-dom/client"); let root = createRoot(host);
  const render = (selectedProjectId = "target", active = true) => <ConversationModule bootstrap={{ settings: { projectRoot: "/prepare" }, projects: [{ id: "target", name: "目标项目", path: "/target", status: "active" }, { id: "other", name: "其他项目", path: "/other", status: "active" }] } as unknown as BootstrapState} selectedProjectId={selectedProjectId} active={active} preparationHandoff={preparation} onReviewKnowledgeMaintenance={value => handoffs.push(value)} />;
  async function ready(predicate: () => boolean) { for (let i = 0; i < 80; i++) { if (predicate()) return; await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); }); } assert.fail(host.textContent!); }
  const suggestion = () => [...host.querySelectorAll<HTMLButtonElement>("button")].find(node => node.textContent === "查看资料更新建议");
  try {
    await act(async () => root.render(render())); assert.equal(reads, 0); assert.equal(suggestion(), undefined);
    await act(async () => host.querySelector<HTMLButtonElement>(".conversation__preview-toggle")!.click()); await ready(() => !!suggestion());
    assert.ok(suggestion()!.closest("aside.conversation__preview")); await act(async () => suggestion()!.click()); assert.equal(handoffs.length, 1); assert.equal(saved, 0); assert.deepEqual(handoffs[0], { requestId: "prepared", projectId: "target", workflow: "profile", preview });
    await act(async () => root.unmount()); root = createRoot(host); delayed = true;
    await act(async () => root.render(render())); await act(async () => host.querySelector<HTMLButtonElement>(".conversation__preview-toggle")!.click()); await ready(() => releases.length === 1);
    await act(async () => root.render(render("other"))); await act(async () => releases[0]!({ suggestion: { workflow: "profile", preview } })); assert.equal(suggestion(), undefined); assert.equal(handoffs.length, 1);
    await act(async () => root.unmount()); root = createRoot(host); const previous = releases.length;
    await act(async () => root.render(render())); await act(async () => host.querySelector<HTMLButtonElement>(".conversation__preview-toggle")!.click()); await ready(() => releases.length > previous);
    const pending = releases[previous]!; await act(async () => root.render(render("target", false))); await act(async () => pending({ suggestion: { workflow: "profile", preview } })); assert.equal(suggestion(), undefined); assert.equal(saved, 0);
  } finally { await act(async () => root.unmount()); Object.assign(conversationApi, original); codexAccountApi.subscribe = account; }
});

test("点击才读取并订阅子任务，关闭时保留父线程输入和订阅", async context => {
  const original = { ...conversationApi };
  const reads: string[] = []; const subscriptions: string[] = []; const closed: string[] = [];
  conversationApi.list = async () => ({ threads: [{ id: "parent", cwd: "/fixture", name: "父任务" }], nextCursor: null });
  conversationApi.preferences = async () => ({ pinnedThreads: [{ id: "parent", cwd: "/fixture", title: "父任务" }], collapsedCwds: [] });
  conversationApi.savePreferences = async (value) => value;
  conversationApi.events = (id) => { subscriptions.push(id); return () => { closed.push(id); }; };
  conversationApi.readPage = async (id) => {
    reads.push(id);
    return { thread: { id, cwd: id === "parent" ? "/fixture" : "/other", ...(id !== "parent" ? { parentThreadId: "parent" } : {}) }, turns: [{ id: "turn", status: "completed", items: id === "parent" ? [
      { id: "parent-body", type: "agentMessage", text: "父任务正文", path: "/fixture/parent-result.md" },
      { id: "parent-result", type: "dynamicToolCall", status: "completed", tool: "fixture", path: "/fixture/parent-result.md" },
      { id: "action", type: "collabAgentToolCall", status: "completed", receiverThreadIds: ["child"], agentsStates: { child: { status: "running" } } }
    ] : [{ id: "child-body", type: "agentMessage", text: "子任务正文" }] }], nextCursor: null, eventCursor: 0, eventEpoch: "fixture", historyMode: "native" };
  };
  conversationApi.send = async () => { assert.fail("只读视图不得发送"); };
  const parentFile = "/fixture/parent-result.md";
  const fileReads: string[] = [];
  context.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname !== "/api/conversations/parent/file-preview") return Response.json({}, { status: 404 });
    const path = url.searchParams.get("path");
    assert.equal(path, parentFile);
    fileReads.push(path);
    return Response.json({ path, content: "# 父任务文件正文" });
  });
  const { window } = parseHTML("<html><body></body></html>");
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:" } }); window.document.oninput = null;
  Object.assign(globalThis, { React, window, document: window.document, HTMLElement: window.HTMLElement, HTMLTextAreaElement: window.HTMLTextAreaElement, HTMLInputElement: window.HTMLInputElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  const host = window.document.createElement("div"); window.document.body.append(host); const { createRoot } = await import("react-dom/client"); const root = createRoot(host);
  const click = async (label: string) => { const button = [...host.querySelectorAll<HTMLButtonElement>("button")].find((node) => node.textContent === label); assert.ok(button, label); await act(async () => button.click()); };
  try {
    await act(async () => root.render(<ConversationModule bootstrap={{ settings: { projectRoot: "/fixture" }, projects: [] } as unknown as BootstrapState} selectedProjectId="" />));
    await click("父任务");
    const input = host.querySelector("textarea")!;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    await act(async () => { setter.call(input, "父输入保留"); input.dispatchEvent(new window.Event("input", { bubbles: true })); });
    const before = [...subscriptions]; assert.deepEqual(reads, ["parent"]);
    await click("查看子任务"); assert.deepEqual(reads, ["parent", "child"]);
    assert.deepEqual(subscriptions, [...before, "child"]); assert.ok(host.querySelector("textarea") === input); assert.equal(input.value, "父输入保留");
    assert.match(host.textContent!, /父任务正文/); assert.match(host.querySelector(".conversation__subtask-viewer")!.textContent!, /子任务正文/);
    const toggle = host.querySelector<HTMLButtonElement>('[aria-label="收起检查器"]')!;
    assert.equal(toggle.getAttribute("aria-pressed"), "true"); assert.equal(toggle.getAttribute("aria-label"), "收起检查器");
    await act(async () => toggle.click()); assert.equal(host.querySelector(".conversation__preview"), null);
    assert.deepEqual(closed, ["child"]);
    assert.equal(toggle.getAttribute("aria-pressed"), "false");
    await click("查看子任务");
    const timelineArtifact = host.querySelector<HTMLButtonElement>('[data-entry-key="turn:parent-body"] .conversation__artifact')!;
    await act(async () => timelineArtifact.click());
    assert.equal(host.querySelector(".conversation__subtask-viewer"), null); assert.match(host.querySelector(".conversation__preview")!.textContent!, /父任务文件正文/);
    await click("查看子任务");
    const summaryArtifact = host.querySelector<HTMLButtonElement>('[aria-label="本轮成果入口"] button')!;
    assert.ok(summaryArtifact); await act(async () => summaryArtifact.click());
    assert.equal(host.querySelector(".conversation__subtask-viewer"), null); assert.match(host.querySelector(".conversation__preview")!.textContent!, /父任务文件正文/);
    assert.deepEqual(fileReads, [parentFile, parentFile]);
    await act(async () => toggle.click()); assert.equal(host.querySelector(".conversation__preview"), null);
    await act(async () => toggle.click()); assert.ok(host.querySelector(".conversation__preview"));
    await click("关闭"); assert.equal(host.querySelector(".conversation__subtask-viewer"), null); assert.equal(input.value, "父输入保留");
  } finally { await act(async () => root.unmount()); Object.assign(conversationApi, original); }
});

test("资料分流会话只提供宿主审阅入口，机器报告不能直接普通保存，项目切换与双绑定不串线", async () => {
  const original = { ...conversationApi }; const originalContents = { ...projectContentApi };
  const handoff: KnowledgePreparationHandoff = { requestId: "intake-review", intent: "整理提供的正文", thread: { id: "intake-thread", cwd: "/fixture" }, link: { threadId: "intake-thread", cwd: "/fixture", createdAt: "now", preparation: { mode: "knowledgePreparation", contractVersion: 1, engineVersion: "0.160.0", requestId: "intake-review", workflowId: "obsidian-intake", connection: { root: "/fixture/wiki", allowedDirectories: ["项目/工作台"], readonly: true, enabled: true }, rule: { name: "obsidian-intake", path: "/fixture/intake-skill", sha256: "hash" }, companion: { id: "writing-methodology", path: "/fixture/writing", sha256: "writing", bytes: 20 }, intake: { projectId: "intake-project", runId: "intake-run" } } } };
  const reviews: unknown[] = []; let sends = 0; let saves = 0; let currentHandoff = handoff;
  conversationApi.list = async () => ({ threads: [], nextCursor: null }); conversationApi.preferences = async () => ({ pinnedThreads: [], collapsedCwds: [] }); conversationApi.savePreferences = async (value) => value; conversationApi.events = () => () => undefined;
  conversationApi.readPage = async () => ({ thread: currentHandoff.thread, link: currentHandoff.link, turns: [{ id: "final-turn", status: "completed", items: [{ id: "final-message", type: "agentMessage", text: '{"draftMarkdown":"草稿正文"}' }] }], nextCursor: null, historyMode: "native", eventCursor: 0, eventEpoch: "intake" });
  conversationApi.send = async () => { sends++; return { turnId: "sent" }; }; projectContentApi.list = async () => []; projectContentApi.save = async () => { saves++; throw new Error("机器JSON不可直接存草稿"); };
  const { window } = parseHTML("<html><body></body></html>"); window.document.oninput = null; Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:" } });
  Object.assign(globalThis, { window, document: window.document, React, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true }); Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  const host = window.document.createElement("div"); window.document.body.append(host); const { createRoot } = await import("react-dom/client"); const root = createRoot(host);
  const render = (projectId = "intake-project", key = "normal") => <ConversationModule key={key} bootstrap={{ settings: { projectRoot: "/fixture" }, projects: [{ id: "intake-project", name: "资料项目", path: "/fixture", status: "active" }] } as unknown as BootstrapState} selectedProjectId={projectId} preparationHandoff={currentHandoff} onReviewKnowledgeIntake={(value) => reviews.push(value)} onReviewKnowledgeIngest={() => assert.fail("不得走沉淀审阅")} />;
  const button = (text: string) => [...host.querySelectorAll("button")].find((item) => item.textContent === text);
  try {
    await act(async () => root.render(render())); assert.equal(sends, 0); assert.equal(saves, 0); assert.equal(button("保存这段文字"), undefined); assert.equal(button("审阅沉淀建议"), undefined);
    assert.equal(button("审阅资料分流")!.disabled, false); await act(async () => button("审阅资料分流")!.click()); assert.deepEqual(reviews, [{ projectId: "intake-project", runId: "intake-run", threadId: "intake-thread" }]);
    await act(async () => root.render(render("other"))); assert.equal(button("审阅资料分流"), undefined); assert.match(host.textContent!, /回到原项目审阅资料分流/);
    currentHandoff = structuredClone(handoff); currentHandoff.requestId = "mixed-binding"; currentHandoff.link.preparation!.ingest = { projectId: "intake-project", runId: "ingest-run" };
    await act(async () => root.render(render("intake-project", "mixed"))); assert.equal(button("审阅资料分流"), undefined); assert.equal(button("审阅沉淀建议"), undefined); assert.equal(button("保存这段文字"), undefined); assert.equal(saves, 0);
  } finally { await act(async () => root.unmount()); Object.assign(conversationApi, original); Object.assign(projectContentApi, originalContents); }
});

test("绑定沉淀会话仅在完成回合提供审阅入口，项目与线程切换不交错且客户端不传正文", async () => {
  const original = { ...conversationApi }; const originalContents = projectContentApi.list;
  const handoff: KnowledgePreparationHandoff = { requestId: "ingest-review", intent: "审阅勾选资料", thread: { id: "ingest-thread", cwd: "/fixture" }, link: { threadId: "ingest-thread", cwd: "/fixture", createdAt: "now", preparation: { mode: "knowledgePreparation", contractVersion: 1, engineVersion: "fixture", requestId: "ingest-review", workflowId: "obsidian-wiki", connection: { root: "/fixture/wiki", allowedDirectories: ["收件箱"], readonly: true, enabled: true }, rule: { name: "obsidian-wiki", path: "/fixture/wiki-skill", sha256: "hash" }, ingest: { projectId: "ingest-project", runId: "ingest-run" } } } };
  let sends = 0; const reviews: unknown[] = [];
  conversationApi.list = async () => ({ threads: [], nextCursor: null }); conversationApi.preferences = async () => ({ pinnedThreads: [], collapsedCwds: [] }); conversationApi.savePreferences = async (value) => value;
  conversationApi.events = () => () => undefined; conversationApi.send = async () => { sends++; return { turnId: "sent" }; }; projectContentApi.list = async () => [];
  conversationApi.readPage = async () => ({ thread: handoff.thread, link: handoff.link, turns: [{ id: "turn", status: "completed", items: [{ id: "final", type: "agentMessage", text: '{"decisions":[]}' }] }], nextCursor: null, historyMode: "native", eventCursor: 0, eventEpoch: "ingest" });
  const { window } = parseHTML("<html><body></body></html>"); window.document.oninput = null; Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:" } });
  Object.assign(globalThis, { window, document: window.document, React, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true }); Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  const host = window.document.createElement("div"); window.document.body.append(host); const { createRoot } = await import("react-dom/client"); const root = createRoot(host);
  const render = (projectId: string) => <ConversationModule bootstrap={{ settings: { projectRoot: "/fixture" }, projects: [] } as unknown as BootstrapState} selectedProjectId={projectId} preparationHandoff={handoff} onReviewKnowledgeIngest={(value) => reviews.push(value)} />;
  try {
    await act(async () => root.render(render("ingest-project"))); assert.equal(sends, 0); assert.deepEqual(reviews, []);
    let button = [...host.querySelectorAll("button")].find((item) => item.textContent === "审阅沉淀建议")!; assert.equal(button.disabled, false);
    await act(async () => button.click()); assert.deepEqual(reviews, [{ projectId: "ingest-project", runId: "ingest-run", threadId: "ingest-thread" }]);
    await act(async () => root.render(render("other-project"))); button = [...host.querySelectorAll("button")].find((item) => item.textContent === "审阅沉淀建议")!; assert.equal(button, undefined); assert.match(host.textContent!, /回到原项目审阅沉淀建议/); assert.equal(reviews.length, 1);
  } finally { await act(async () => root.unmount()); Object.assign(conversationApi, original); projectContentApi.list = originalContents; }
});

test("记录会话只保存已展示完整终稿，冻结目标项目且迟到响应不串项目", async () => {
  const original = { ...conversationApi }; const originalKnowledge = { ...knowledgeApi }; const subscribe = codexAccountApi.subscribe;
  codexAccountApi.subscribe = () => () => undefined;
  const complete = "# 记录正文\n\n" + "完整信息。".repeat(800) + "\nEND";
  const handoff: KnowledgePreparationHandoff = { requestId: "capture-request", intent: "记录信息", thread: { id: "capture-thread", cwd: "/prepare" }, link: { threadId: "capture-thread", cwd: "/prepare", createdAt: "now", preparation: {
    mode: "knowledgePreparation", contractVersion: 1, engineVersion: "0.160.0", requestId: "capture-request", workflowId: "obsidian-capture",
    connection: { root: "/wiki", allowedDirectories: ["."], readonly: true, enabled: true }, rule: { name: "obsidian-capture", path: "/capture", sha256: "a".repeat(64) },
    companion: { id: "writing-methodology", path: "/writing", sha256: "b".repeat(64), bytes: 20 }
  } } };
  let status = "completed"; let phase = "final_answer"; let sends = 0; let details = 0; const saved: unknown[] = []; const received: KnowledgeSaveHandoff[] = [];
  let resolveSave: ((value: KnowledgeSaveHandoff) => void) | undefined;
  conversationApi.list = async () => ({ threads: [], nextCursor: null }); conversationApi.preferences = async () => ({ pinnedThreads: [], collapsedCwds: [] });
  conversationApi.savePreferences = async value => value; conversationApi.events = () => () => undefined;
  conversationApi.readPage = async () => ({ thread: { ...handoff.thread, status: { type: "idle" } }, link: handoff.link, turns: [{ id: "turn", status, items: [{ id: "final", type: "agentMessage", phase, text: "截断预览", truncated: true }] }], nextCursor: null, historyMode: "native", eventCursor: 0, eventEpoch: "capture" });
  conversationApi.readItemDetail = async () => { details++; return { text: JSON.stringify({ id: "final", type: "agentMessage", phase: "final_answer", text: complete }), nextOffset: null, detailMode: "fullThreadRead" }; };
  conversationApi.send = async () => { sends++; return { turnId: "sent" }; };
  conversationApi.saveCaptureDraft = async (id, input) => { assert.equal(id, "capture-thread"); saved.push(input); return new Promise(resolve => { resolveSave = resolve; }); };
  const planned: Parameters<typeof conversationApi.prepareCapturePlan>[1][] = [];
  conversationApi.prepareCapturePlan = async (_id, input) => { planned.push(input); return { planId: "plan-fixture", plan: { record_type: "operation", title: "知识记录", target_dir: "操作", concepts: [{ name: "概念", reason: "[降级]关键词", source: "fallback" }], related_pages: [], next_step: "确认" }, candidatePaths: [], source: "词频降级" }; };
  conversationApi.cancelCapturePlan = async () => ({ cancelled: true });
  conversationApi.readCaptureSuggestion = async () => ({ suggestion: null });
  knowledgeApi.previewSave = async () => assert.fail("不能自动预览知识库写入");
  knowledgeApi.confirmSave = async () => assert.fail("不能自动写入知识库");
  const { window } = parseHTML("<html><body></body></html>"); window.document.oninput = null;
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:" } });
  Object.assign(globalThis, { window, document: window.document, React, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  const host = window.document.createElement("div"); window.document.body.append(host); const { createRoot } = await import("react-dom/client"); const root = createRoot(host);
  const render = (projectId = "target", key = "normal") => <ConversationModule key={key} bootstrap={{ settings: { projectRoot: "/prepare" }, projects: [{ id: "target", name: "目标项目", path: "/other-project", status: "active" }, { id: "other", name: "其他项目", path: "/third", status: "active" }] } as unknown as BootstrapState} selectedProjectId={projectId} preparationHandoff={handoff} onContinueKnowledgeSave={value => received.push(value)} />;
  const button = () => [...host.querySelectorAll("button")].find(node => node.textContent === "保存为项目文稿并继续")!;
  const open = async () => { await act(async () => host.querySelector<HTMLButtonElement>(".conversation__preview-toggle")!.click()); await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); }); };
  try {
    await act(async () => root.render(render())); assert.equal(sends, 0); assert.equal(saved.length, 0); assert.equal(details, 0);
    await open(); assert.match(host.querySelector(".conversation__preview")!.textContent!, /END/); assert.match(host.textContent!, /保存到项目：目标项目/); assert.equal(button().disabled, false);
    await act(async () => { button().click(); button().click(); }); assert.equal(saved.length, 1);
    const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(complete))), value => value.toString(16).padStart(2, "0")).join("");
    assert.deepEqual(saved[0], { projectId: "target", turnId: "turn", itemId: "final", expectedTextSha256: hash, confirmed: true });
    await act(async () => root.render(render("other"))); await act(async () => root.render(render())); await act(async () => resolveSave!({ requestId: "e92ef22e-5389-58ba-89cf-086942c81533", projectId: "target", contentId: "e92ef22e-5389-58ba-89cf-086942c81533", createdAt: Date.now() })); assert.deepEqual(received, []);
    await act(async () => root.render(render())); await act(async () => button().click());
    await act(async () => root.render(render())); await act(async () => resolveSave!({ requestId: "e92ef22e-5389-58ba-89cf-086942c81533", projectId: "target", contentId: "e92ef22e-5389-58ba-89cf-086942c81533", createdAt: Date.now() })); assert.equal(received.length, 1);
    await act(async () => [...host.querySelectorAll("button")].find(node => node.textContent === "生成分类与关联预览")!.click());
    assert.equal(planned.length, 1); assert.deepEqual(planned[0]!.candidatePaths, []);
    assert.match(host.textContent!, /分类：工作学习记录/); assert.match(host.textContent!, /概念按正文关键词整理/); assert.doesNotMatch(host.textContent!, /\[降级\]/);
    const confirm = [...host.querySelectorAll("button")].find(node => node.textContent === "确认计划，生成草稿并继续")!;
    await act(async () => confirm.click());
    assert.equal((saved[2] as { planId: string }).planId, "plan-fixture");
    await act(async () => resolveSave!({ requestId: "planned-result", projectId: "target", contentId: "planned-result", createdAt: Date.now() }));
    conversationApi.readCaptureSuggestion = async () => ({ suggestion: { recordType: "method", title: "AI分类标题", concepts: [{ name: "AI概念", reason: "语义理由" }] } });
    await act(async () => root.render(render("target", "suggested"))); await open();
    assert.equal(host.querySelector<HTMLInputElement>('[aria-label="知识记录标题"]')!.value, "AI分类标题");
    assert.equal(host.querySelector('[aria-label="知识记录类型"]')!.getAttribute("value"), "method");
    assert.equal(host.querySelector<HTMLInputElement>('[aria-label="概念名称 1"]')!.value, "AI概念");
    assert.match(host.textContent!, /AI 已提供分类/);
    const inputSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
    for (const [label, value] of [["知识记录标题", "人工标题"], ["概念名称 1", "人工概念"], ["概念理由 1", "人工理由"]]) {
      const field = host.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!;
      await act(async () => { inputSetter.call(field, value); field.dispatchEvent(new window.Event("input", { bubbles: true })); });
    }
    await act(async () => [...host.querySelectorAll("button")].find(node => node.textContent === "生成分类与关联预览")!.click());
    assert.equal(planned[1]!.title, "人工标题"); assert.equal(planned[1]!.recordType, "method");
    assert.deepEqual(planned[1]!.concepts, [{ name: "人工概念", reason: "人工理由" }]);
    await act(async () => [...host.querySelectorAll(".conversation__preview header button")].find((button) => button.textContent === "关闭")!.click()); await open();
    assert.equal(host.querySelector<HTMLInputElement>('[aria-label="知识记录标题"]')!.value, "人工标题");
    assert.equal(host.querySelector<HTMLInputElement>('[aria-label="概念名称 1"]')!.value, "人工概念");
    status = "failed"; await act(async () => root.render(render("target", "failed"))); await open(); assert.equal(button().disabled, true);
    status = "completed"; phase = "commentary"; await act(async () => root.render(render("target", "commentary"))); await open(); assert.equal(button().disabled, true);
    assert.equal(saved.length, 3);
  } finally { await act(async () => root.unmount()); Object.assign(conversationApi, original); Object.assign(knowledgeApi, originalKnowledge); codexAccountApi.subscribe = subscribe; }
});

test("准备会话只消费一次交接，预填后由用户发送，草稿只读预览且不执行 HTML", async () => {
  const original = { ...conversationApi }; const originalContent = projectContentApi.list;
  const handoff: KnowledgePreparationHandoff = { requestId: "request-1", intent: "确认资料去向", thread: { id: "prepared", cwd: "/workspace" }, link: { threadId: "prepared", cwd: "/workspace", createdAt: "now", preparation: {
    mode: "knowledgePreparation", contractVersion: 1, engineVersion: "0.160.0", requestId: "request-1", workflowId: "obsidian-intake", connection: { root: "/wiki", allowedDirectories: ["收件箱"], enabled: true, readonly: true }, rule: { name: "obsidian-intake", path: "/skills/intake/SKILL.md", sha256: "a".repeat(64) }
  } } };
  let consumes = 0; const sends: string[] = []; let starts = 0;
  conversationApi.list = async () => ({ threads: [], nextCursor: null });
  conversationApi.preferences = async () => ({ pinnedThreads: [], collapsedCwds: [] });
  conversationApi.savePreferences = async (value) => value;
  conversationApi.events = () => () => undefined;
  conversationApi.start = async () => { starts++; throw new Error("不应创建普通会话"); };
  conversationApi.send = async (id, input) => { assert.equal(id, "prepared"); sends.push(input.text); return { turnId: "sent" }; };
  conversationApi.readPage = async () => ({ thread: handoff.thread, link: handoff.link, turns: [{ id: "draft-turn", status: "completed", items: [{ id: "draft", type: "agentMessage", text: "# 草稿\n<script>不执行</script>" }] }], nextCursor: null, historyMode: "native", eventCursor: 0, eventEpoch: "test" });
  projectContentApi.list = async () => [];
  const { window } = parseHTML("<html><body></body></html>");
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:" } });
  window.document.oninput = null;
  Object.assign(globalThis, { window, document: window.document, React, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  const host = window.document.createElement("div"); window.document.body.append(host);
  const { createRoot } = await import("react-dom/client"); const root = createRoot(host);
  const consumed = () => { consumes++; };
  const element = () => <React.StrictMode><ConversationModule bootstrap={{ settings: { projectRoot: "/workspace" }, projects: [] } as unknown as BootstrapState} selectedProjectId="" preparationHandoff={handoff} onPreparationConsumed={consumed} /></React.StrictMode>;
  try {
    await act(async () => root.render(element()));
    await act(async () => root.render(element()));
    assert.equal(consumes, 1); assert.equal(starts, 0); assert.deepEqual(sends, []);
    assert.equal((host.querySelector("textarea") as HTMLTextAreaElement).value, "确认资料去向");
    assert.match(host.querySelector('[aria-label="只读准备"]')!.textContent!, /此会话仅做只读准备/);
    assert.equal(host.querySelector('[aria-label="引用内容"]'), null);
    await act(async () => (host.querySelector('[aria-label="打开检查器"]') as HTMLButtonElement).click());
    assert.match(host.querySelector(".conversation__preview")!.textContent!, /草稿预览.*# 草稿.*<script>不执行<\/script>/s);
    assert.equal(host.querySelector("script"), null);
    await act(async () => { const button = host.querySelector('[aria-label="发送"]') as HTMLButtonElement; button.click(); button.click(); });
    assert.deepEqual(sends, ["确认资料去向"]); assert.equal(starts, 0);
    await act(async () => root.render(element()));
    assert.equal((host.querySelector("textarea") as HTMLTextAreaElement).value, "");
    assert.equal(consumes, 1);
  } finally { await act(async () => root.unmount()); Object.assign(conversationApi, original); projectContentApi.list = originalContent; }
});

test("会话标题保留命名，长预览只取首行短文本且不改原文", () => {
  const preview = "请按已经确认的制作方向继续完成这份长提示词对应的课堂内容与展示。".repeat(20) + "\n第二行原文";
  const thread = { id: "long-preview", preview };
  assert.equal(threadTitle(thread), Array.from(preview.split("\n")[0]).slice(0, 28).join("") + "…");
  assert.equal(thread.preview, preview);
  assert.equal(threadTitle({ ...thread, name: "已命名会话" }), "已命名会话");
  assert.equal(threadTitle({ id: "short", preview: "简短首行\n更多原文" }), "简短首行");
  assert.equal(threadTitle({ id: "01a120de" }), "新会话");
});

test("原记录显式查看才读正文，只读分页不开放输入，导入后选择新的工作台会话", async () => {
  const original = {
    list: conversationApi.list, preferences: conversationApi.preferences, savePreferences: conversationApi.savePreferences,
    sources: conversationApi.sources, sourcePage: conversationApi.sourcePage, importSource: conversationApi.importSource,
    readPage: conversationApi.readPage, events: conversationApi.events, send: conversationApi.send
  };
  const source = { sourceKey: "source-key", threadId: "original-thread", cwd: "/old-directory", title: "测试原记录", createdAt: "2026-01-01", updatedAt: "2026-01-02", archived: false, revision: "revision-1" };
  let lists = 0;
  const pages: Array<string | undefined> = [];
  const imports: Array<{ cwd: string; projectId?: string }> = [];
  const reads: string[] = [];
  let sends = 0;
  conversationApi.list = async () => ({ threads: [], nextCursor: null });
  conversationApi.preferences = async () => ({ pinnedThreads: [], collapsedCwds: [] });
  conversationApi.savePreferences = async (value) => value;
  conversationApi.sources = async () => { lists += 1; return { sources: [source], nextCursor: null, warnings: [] }; };
  conversationApi.sourcePage = async (selected, cursor) => {
    assert.equal(selected.revision, "revision-1"); pages.push(cursor);
    return { source, readOnly: true, items: cursor ? [{ id: "tool", type: "commandExecution", text: "公开工具结果", truncated: true }] : [{ id: "message", type: "agentMessage", text: "原记录公开文字" }], nextCursor: cursor ? null : "next-page", warnings: ["原记录图片预览尚未支持"] };
  };
  conversationApi.importSource = async (selected, input) => {
    assert.equal(selected.threadId, "original-thread"); imports.push(input);
    if (imports.length === 1) throw new Error("原记录仍在变化，请结束后再导入。");
    return { thread: { id: "new-target-thread", cwd: input.cwd }, link: { threadId: "new-target-thread", cwd: input.cwd, createdAt: "now" } };
  };
  conversationApi.readPage = async (id) => { reads.push(id); return { thread: { id, cwd: "/workspace/project" }, turns: [], nextCursor: null, historyMode: "native", eventCursor: 0, eventEpoch: "test" }; };
  conversationApi.events = () => () => undefined;
  conversationApi.send = async () => { sends += 1; return { turnId: "unexpected" }; };
  const { window } = parseHTML("<html><body></body></html>");
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:" } });
  window.document.oninput = null;
  globalThis.window = window as typeof globalThis.window;
  globalThis.document = window.document;
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  globalThis.HTMLElement = window.HTMLElement;
  globalThis.HTMLTextAreaElement = window.HTMLTextAreaElement;
  globalThis.HTMLInputElement = window.HTMLInputElement;
  globalThis.Event = window.Event;
  globalThis.Node = window.Node;
  (globalThis as typeof globalThis & { React: typeof React; IS_REACT_ACT_ENVIRONMENT: boolean }).React = React;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = window.document.createElement("div");
  window.document.body.append(host);
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(host);
  const clickText = async (label: string) => {
    const button = [...window.document.querySelectorAll("button")].find((entry) => entry.textContent === label);
    assert.ok(button, label);
    await act(async () => button.click());
  };
  function Flow() {
    const [opened, setOpened] = React.useState<{ threadId: string; cwd: string } | null>(null);
    const bootstrap = { settings: { projectRoot: "/workspace/project" }, projects: [] } as unknown as BootstrapState;
    return opened
      ? <ConversationModule bootstrap={bootstrap} selectedProjectId="" openThreadRequest={{ requestId: "imported", ...opened }} />
      : <ConversationDataSettings bootstrap={bootstrap} directories={[{ cwd: "/workspace/project", name: "项目", status: "available" }]} onImported={(threadId, cwd) => setOpened({ threadId, cwd })} />;
  }
  try {
    await act(async () => root.render(<React.StrictMode><Flow /></React.StrictMode>));
    assert.equal(lists, 0);
    assert.deepEqual(pages, []);
    await clickText("选择并导入");
    assert.equal(lists, 0);
    await clickText("Codex 原记录");
    assert.equal(lists, 1);
    assert.deepEqual(pages, []);
    await clickText("查看原记录");
    const viewer = window.document.querySelector('[aria-label="原记录，只读"]');
    assert.ok(viewer);
    assert.equal(host.querySelector("textarea"), null);
    assert.equal(viewer.querySelector('[aria-label="需要确认"]'), null);
    assert.equal(viewer.querySelector("img"), null);
    assert.match(viewer.textContent ?? "", /原记录公开文字/);
    await clickText("读取下一页原记录");
    assert.deepEqual(pages, [undefined, undefined, "next-page"]);
    assert.equal(viewer.querySelectorAll("article").length, 2);
    assert.match(viewer.textContent ?? "", /公开工具结果/);
    assert.match(viewer.textContent ?? "", /已截断/);
    assert.equal(sends, 0);
    await clickText("导入并继续");
    assert.equal(window.document.querySelector('[aria-label="导入后的工作目录"]')?.getAttribute("value"), "/workspace/project");
    await clickText("确认导入并继续");
    assert.ok(window.document.querySelector('[aria-label="原记录，只读"]'));
    assert.match(window.document.body.textContent ?? "", /原记录仍在变化/);
    assert.deepEqual(reads, []);
    await clickText("确认导入并继续");
    assert.deepEqual(imports, [{ cwd: "/workspace/project" }, { cwd: "/workspace/project" }]);
    assert.deepEqual(reads, ["new-target-thread"]);
    assert.equal(window.document.querySelector('[aria-label="原记录，只读"]'), null);
    assert.ok(host.querySelector("textarea"));
    assert.equal(sends, 0);
  } finally {
    await act(async () => root.unmount());
    Object.assign(conversationApi, original);
  }
});

test("工作台动态工具回执仅提取结果路径与摘要", () => {
  const item = {
    type: "dynamicToolCall",
    tool: "tuyan_generate_image",
    contentItems: [{ type: "inputText", text: JSON.stringify({
      summary: "已生成 1 张图片",
      artifactPaths: ["/workspace/output.png", "file:///tmp/unsafe.png", "/tmp/../escape.png"]
    }) }]
  };
  assert.equal(toolResult(item)?.summary, "已生成 1 张图片");
  assert.deepEqual(artifactPaths(item), ["/workspace/output.png"]);
});

test("原生会话被其他客户端占用时显示可操作提示", () => {
  assert.equal(conversationError(new Error("-32600: already has an active writer")),
    "该会话正被其他 Codex 客户端占用。已有记录可查看；请在原客户端释放会话后重试，或新建会话。");
});

test("侧栏先加载全局最近会话，目录会话默认自动加载", async () => {
  const originalList = conversationApi.list;
  const originalSkills = conversationApi.skills;
  const originalPreferences = conversationApi.preferences;
  const originalSavePreferences = conversationApi.savePreferences;
  const savedPreferences: Array<Awaited<ReturnType<typeof conversationApi.preferences>>> = [];
  conversationApi.preferences = async () => ({ pinnedThreads: [], collapsedCwds: [] });
  conversationApi.savePreferences = async (value) => { savedPreferences.push(value); return value; };
  let resolveList!: (value: Awaited<ReturnType<typeof conversationApi.list>>) => void;
  const calls: Array<string | undefined> = [];
  conversationApi.list = (cwd) => { calls.push(cwd); return cwd
    ? Promise.resolve({ threads: [{ id: "directory-thread", cwd, name: "目录内会话" }], nextCursor: null })
    : new Promise((resolve) => { resolveList = resolve; }); };
  let skillCalls = 0;
  conversationApi.skills = async (cwd) => { skillCalls += 1; return { cwd, skills: [], errors: [] }; };
  const { window } = parseHTML("<html><body></body></html>");
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:" } });
  window.document.oninput = null;
  globalThis.window = window as typeof globalThis.window;
  globalThis.document = window.document;
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  globalThis.HTMLElement = window.HTMLElement;
  globalThis.HTMLTextAreaElement = window.HTMLTextAreaElement;
  globalThis.Node = window.Node;
  globalThis.React = React;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = window.document.createElement("div");
  window.document.body.append(host);
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(host);
  try {
    const bootstrap = { settings: { projectRoot: "/workspace/project" }, projects: [] } as BootstrapState;
    await act(async () => root.render(<ConversationModule bootstrap={bootstrap} selectedProjectId="" />));
    const nav = host.querySelector(".conversation__nav") as HTMLElement;
    assert.equal(host.querySelector(".conversation")?.firstElementChild, nav);
    assert.equal(host.querySelector(".conversation")?.children.length, 2);
    assert.equal(host.querySelector(".conversation__main textarea")?.closest(".conversation__main"), host.querySelector(".conversation__main"));
    assert.equal(host.querySelector(".conversation__preview"), null);
    await act(async () => (host.querySelector(".conversation__preview-toggle") as HTMLButtonElement).click());
    assert.ok(host.querySelector(".conversation__main > .conversation__preview"));
    assert.equal(host.querySelector(".conversation")?.children.length, 2);
    assert.deepEqual(calls, [undefined, "/workspace/project"], "项目目录会话默认自动加载");
    assert.equal(skillCalls, 0);
    assert.match(nav.textContent ?? "", /正在读取最近会话/);
    const longPreview = "本批需要执行的完整提示词与资料说明。".repeat(20) + "\n第二行原文保留";
    await act(async () => resolveList({ threads: [{ id: "recent", cwd: "/workspace/project", preview: longPreview }], nextCursor: null }));
    const findThread = (title: string) => [...nav.querySelectorAll<HTMLButtonElement>(".conversation__nav-thread-main")].find((button) => button.textContent === title);
    const recentTitle = findThread(threadTitle({ id: "recent", preview: longPreview }))!;
    assert.ok(recentTitle);
    assert.equal(recentTitle.title, longPreview);
    assert.equal(recentTitle.textContent, threadTitle({ id: "recent", preview: longPreview }));
    const selectRowMenu = async (row: Element, label: string) => {
      Object.defineProperties(window, { innerWidth: { configurable: true, value: 1280 }, innerHeight: { configurable: true, value: 800 } });
      await act(async () => row.dispatchEvent(new window.Event("contextmenu", { bubbles: true, cancelable: true })));
      const item = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(button => button.textContent === label);
      assert.ok(item, label); await act(async () => item.click());
    };
    await selectRowMenu(recentTitle.closest(".conversation__nav-thread")!, "置顶");
    const pinnedTitle = nav.querySelector(".conversation__nav-thread-main") as HTMLButtonElement;
    assert.equal(pinnedTitle.textContent, threadTitle({ id: "recent", preview: longPreview }), "置顶会话排在最上");
    assert.equal(pinnedTitle.title, longPreview);
    assert.equal(savedPreferences.at(-1)?.pinnedThreads[0]?.title, longPreview.slice(0, 160));
    await selectRowMenu(pinnedTitle.closest(".conversation__nav-thread")!, "取消置顶");
    assert.match(nav.textContent ?? "", /项目/);
    assert.ok(!Array.from(nav.querySelectorAll("button")).some((button) => button.textContent === "加载此目录会话"), "目录会话应自动加载，不再提供手动按钮");
    assert.deepEqual(calls, [undefined, "/workspace/project"]);
    assert.match(nav.textContent ?? "", /目录内会话/);
    const directoryRow = findThread("目录内会话")?.closest(".conversation__nav-thread");
    assert.ok(directoryRow); await selectRowMenu(directoryRow, "置顶");
    assert.deepEqual(savedPreferences.at(-1)?.pinnedThreads, [{ id: "directory-thread", title: "目录内会话", cwd: "/workspace/project" }]);
    const toggle = nav.querySelector(".conversation__nav-project-toggle") as HTMLButtonElement;
    await act(async () => toggle.click());
    assert.deepEqual(savedPreferences.at(-1)?.collapsedCwds, ["/workspace/project"]);
    conversationApi.preferences = async () => ({ pinnedThreads: [], collapsedCwds: [], hiddenCwds: ["/workspace/project"] });
    await act(async () => window.dispatchEvent(new window.Event("workbench:conversation-directories-changed")));
    assert.equal(nav.querySelector(".conversation__nav-project"), null, "移出列表后最近会话不应重新补出目录");
  } finally {
    await act(async () => root.unmount());
    conversationApi.list = originalList;
    conversationApi.skills = originalSkills;
    conversationApi.preferences = originalPreferences;
    conversationApi.savePreferences = originalSavePreferences;
  }
});

for (const scenario of ["normal", "accepted", "rejected", "rejected-edited", "opening", "edited", "template"] as const) test({
  normal: "新线程首回合完成前不读取空 rollout，并阻止重复发送",
  accepted: "点击即清空草稿，原生确认后回执报错也不回填",
  rejected: "原生回合未开始且发送失败时保留草稿",
  "rejected-edited": "发送失败时保留原文与等待期间新增的草稿",
  opening: "首发创建新会话期间即显示发送中，创建失败时恢复草稿",
  edited: "原生回合确认时保留发送后新写的文字",
  template: "商品模板会话运行中回车追加，显式排队使用标准取消按钮"
}[scenario], async () => {
  const originals = {
    list: conversationApi.list, skills: conversationApi.skills, start: conversationApi.start,
    preferences: conversationApi.preferences, savePreferences: conversationApi.savePreferences,
    send: conversationApi.send, readPage: conversationApi.readPage, events: conversationApi.events,
    interrupt: conversationApi.interrupt, approve: conversationApi.approve, steer: conversationApi.steer, queue: conversationApi.queue
  };
  const thread = { id: "new-thread", cwd: "/workspace/project", status: { type: "idle" } };
  let reads = 0;
  let failCompletionRead = true;
  let sends = 0;
  let submissionId: string | undefined;
  let failAfterStart!: (error: Error) => void;
  let failOpening!: (error: Error) => void;
  let interrupts = 0;
  const productSkill = { name: "xiaohongshu-product-upload", path: "/workspace/project/skills/product/SKILL.md", enabled: true };
  const steers: Array<Parameters<typeof conversationApi.steer>[1]> = [];
  let finishSteer!: () => void;
  let queues = 0;
  conversationApi.steer = async (_id, input) => {
    steers.push(input);
    await new Promise<void>(resolve => { finishSteer = resolve; });
    return { turnId: "turn-1" };
  };
  conversationApi.queue = async () => { queues += 1; return { queued: true }; };
  const approvalReplies: Array<{ requestId: string; connectionNonce?: string }> = [];
  let onEvent: ((event: { method: string; params: Record<string, unknown>; requestId?: string; connectionNonce?: string; eventId?: string; sequence?: number }) => void) | null = null;
  let finishList!: (value: Awaited<ReturnType<typeof conversationApi.list>>) => void;
  conversationApi.list = () => new Promise((resolve) => { finishList = resolve; });
  conversationApi.preferences = async () => ({ pinnedThreads: [], collapsedCwds: [] });
  conversationApi.savePreferences = async (value) => value;
  conversationApi.skills = async (cwd) => ({ cwd, skills: scenario === "template" ? [productSkill] : [], errors: [] });
  conversationApi.start = async () => scenario === "opening"
    ? new Promise((_resolve, reject) => { failOpening = reject; }) : { thread };
  conversationApi.send = async (_id, _input, id) => {
    sends += 1;
    if (sends === 2) throw new Error("发送失败");
    if (scenario === "normal" || scenario === "template") return { turnId: "turn-1" };
    submissionId = id;
    return new Promise((_resolve, reject) => { failAfterStart = reject; });
  };
  conversationApi.readPage = async () => {
    reads += 1;
    if (failCompletionRead) { failCompletionRead = false; throw new Error("完成记录暂时读取失败"); }
    return { thread, turns: [{ id: "turn-1", status: "completed", items: [
      { id: "user-1", type: "userMessage", text: "验证首轮" },
      { id: "agent-1", type: "agentMessage", text: "验证通过" }
    ] }], nextCursor: null, historyMode: "native", eventCursor: 0, eventEpoch: "test" };
  };
  conversationApi.interrupt = async () => { interrupts += 1; return { ok: true }; };
  conversationApi.approve = async (_id, requestId, input) => { approvalReplies.push({ requestId, connectionNonce: input.connectionNonce }); return { ok: true }; };
  conversationApi.events = (_id, callback) => { onEvent = callback; return () => undefined; };
  const { window } = parseHTML("<html><body></body></html>");
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:" } });
  window.document.oninput = null;
  globalThis.window = window as typeof globalThis.window;
  globalThis.document = window.document;
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  globalThis.HTMLElement = window.HTMLElement;
  globalThis.HTMLTextAreaElement = window.HTMLTextAreaElement;
  globalThis.Event = window.Event;
  globalThis.MouseEvent = window.MouseEvent;
  globalThis.Node = window.Node;
  globalThis.getComputedStyle = window.getComputedStyle ? window.getComputedStyle.bind(window) : (() => ({}) as CSSStyleDeclaration);
  globalThis.React = React;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = window.document.createElement("div");
  window.document.body.append(host);
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(host);
  try {
    const bootstrap = { settings: { projectRoot: "/workspace/project" }, projects: [] } as BootstrapState;
    const view = (template = false) => <ConversationModule bootstrap={bootstrap} selectedProjectId=""
      pinnedSkill={scenario === "template" ? productSkill : undefined}
      productTemplates={template ? [{ id: "blue-orange", name: "蓝白＋亮橙" }] : undefined} />;
    await act(async () => root.render(view()));
    const textarea = host.querySelector("textarea") as HTMLTextAreaElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    assert.ok(setter);
    await act(async () => {
      setter.call(textarea, "验证首轮");
      textarea.dispatchEvent(new window.Event("input", { bubbles: true }));
      textarea.dispatchEvent(new window.Event("change", { bubbles: true }));
    });
    const send = host.querySelector('button[aria-label="发送"]') as HTMLButtonElement;
    assert.ok(send);
    assert.equal((send as HTMLButtonElement).disabled, false);
    await act(async () => send.dispatchEvent(new window.Event("click", { bubbles: true })));
    assert.equal(reads, 0);
    assert.equal(textarea.value, "");
    if (scenario === "opening") {
      assert.equal(sends, 0);
      assert.equal(host.querySelector(".conversation__process-title")?.textContent, "发送中");
      await act(async () => failOpening(new Error("创建会话失败")));
      assert.equal(textarea.value, "验证首轮");
      return;
    }
    assert.equal(sends, 1);
    if (scenario === "template") {
      await act(async () => root.render(view(true)));
      await act(async () => {
        setter.call(textarea, "按这组模板继续");
        textarea.dispatchEvent(new window.Event("input", { bubbles: true }));
      });
      assert.ok(host.querySelector('button[aria-label="追加要求"]'));
      const enter = () => {
        const event = new window.Event("keydown", { bubbles: true, cancelable: true });
        Object.defineProperty(event, "key", { value: "Enter" });
        textarea.dispatchEvent(event);
      };
      await act(async () => { enter(); enter(); });
      assert.equal(textarea.value, "");
      assert.equal(steers.length, 1);
      assert.ok([...host.querySelectorAll('[role="status"]')].some(element => element.textContent === "发送中"));
      assert.equal(steers[0]?.expectedTurnId, "turn-1");
      assert.deepEqual(steers[0]?.productTemplateIds, ["blue-orange"]);
      assert.equal(queues, 0);
      await act(async () => finishSteer());
      await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="运行中输入方式"]')!.click());
      const queueAction = [...document.querySelectorAll<HTMLButtonElement>('button[role="option"]')].find(button => button.textContent?.includes("排队下一轮"));
      assert.ok(queueAction);
      await act(async () => queueAction.click());
      await act(async () => enter());
      assert.equal(queues, 1);
      assert.equal(host.querySelector(".conversation__queued .ghost-button")?.textContent, "取消并编辑");
      assert.doesNotMatch(host.textContent ?? "", /消息已排队，原生前轮结束后执行/);
      return;
    }
    if (scenario !== "normal") {
      assert.ok(submissionId);
      assert.equal(host.querySelector(".conversation__process-title")?.textContent, "发送中");
      if (scenario === "rejected" || scenario === "rejected-edited") {
        if (scenario === "rejected-edited") await act(async () => {
          setter.call(textarea, "下一条草稿");
          textarea.dispatchEvent(new window.Event("input", { bubbles: true }));
        });
        await act(async () => failAfterStart(new Error("发送失败")));
        assert.equal(textarea.value, scenario === "rejected-edited" ? "验证首轮\n\n下一条草稿" : "验证首轮");
        assert.match(host.textContent ?? "", /发送失败/);
        assert.equal(host.querySelector(".conversation__running"), null);
        return;
      }
      await act(async () => onEvent?.({ method: "turn/started", params: { threadId: thread.id, turn: { id: "unrelated" }, submissionId: "another-send" } }));
      assert.equal(host.querySelector(".conversation__process-title")?.textContent, "发送中", "仅当前发送的确认可结束等待");
      const nextDraft = scenario === "edited" ? "下一条草稿" : "";
      if (nextDraft) await act(async () => {
        setter.call(textarea, nextDraft);
        textarea.dispatchEvent(new window.Event("input", { bubbles: true }));
      });
      await act(async () => onEvent?.({ method: "turn/started", params: { threadId: thread.id, turn: { id: "turn-1" }, submissionId } }));
      assert.equal(host.querySelector(".conversation__process-title")?.textContent, "正在处理");
      assert.equal(textarea.value, nextDraft, "原生确认只清空刚发送的草稿");
      await act(async () => failAfterStart(new Error("确认回执读取失败")));
      assert.equal(textarea.value, nextDraft, "后续回执失败不能让已发送的文字再次可发送");
      assert.match(host.textContent ?? "", /消息已发送，后续确认失败/);
      return;
    }
    assert.match(host.textContent ?? "", /验证首轮/);
    const userMessages = () => [...host.querySelectorAll(".conversation__item--user .conversation__item-text, .conversation__timeline-row--user .conversation__timeline-text")].map((item) => item.textContent);
    assert.deepEqual(userMessages(), ["验证首轮"]);
    assert.equal(host.querySelector(".conversation__header-title strong")?.textContent, "验证首轮");
    await act(async () => onEvent?.({ method: "item/started", params: { threadId: thread.id, turnId: "turn-1", item: { id: "user-1", type: "userMessage", text: "验证首轮" } } }));
    assert.deepEqual(userMessages(), ["验证首轮"], "原生消息到达后同回合乐观副本隐藏");
    await act(async () => finishList({ threads: [{ ...thread, name: "查看 Roadmap 待办" }], nextCursor: null }));
    assert.equal(host.querySelector(".conversation__header-title strong")?.textContent, "查看 Roadmap 待办", "空的thread/start缓存不能遮住列表名称");
    await act(async () => onEvent?.({ method: "turn/started", params: { threadId: thread.id, turnId: "turn-1" } }));
    await act(async () => onEvent?.({ method: "item/commandExecution/requestApproval", requestId: "7", connectionNonce: "old", params: { threadId: thread.id, command: "old" } }));
    assert.equal(host.querySelectorAll('[aria-label="需要确认"]').length, 1);
    await act(async () => onEvent?.({ method: "item/commandExecution/requestApproval", requestId: "7", connectionNonce: "new", params: { threadId: thread.id, command: "new" } }));
    assert.equal(host.querySelectorAll('[aria-label="需要确认"]').length, 1);
    assert.match(host.querySelector('[aria-label="需要确认"]')?.textContent ?? "", /new/);
    await act(async () => onEvent?.({ method: "conversation/connectionLost", connectionNonce: "old", params: { threadId: thread.id, connectionNonce: "old" } }));
    assert.equal(host.querySelectorAll('[aria-label="需要确认"]').length, 1);
    const approve = Array.from(host.querySelectorAll('[aria-label="需要确认"] button')).find((button) => button.textContent === "批准本次");
    assert.ok(approve);
    await act(async () => (approve as HTMLButtonElement).click());
    assert.deepEqual(approvalReplies, [{ requestId: "7", connectionNonce: "new" }]);
    await act(async () => onEvent?.({ method: "item/commandExecution/requestApproval", requestId: "8", connectionNonce: "new", params: { threadId: thread.id, command: "second" } }));
    await act(async () => onEvent?.({ method: "conversation/connectionLost", connectionNonce: "new", params: { threadId: thread.id, connectionNonce: "new" } }));
    assert.equal(host.querySelectorAll('[aria-label="需要确认"]').length, 0);
    await act(async () => onEvent?.({ method: "conversation/approvalSnapshot", params: { threadId: thread.id, requests: [
      { method: "item/commandExecution/requestApproval", requestId: "9", connectionNonce: "next", params: { threadId: thread.id, command: "pending" } }
    ] } }));
    assert.match(host.querySelector('[aria-label="需要确认"]')?.textContent ?? "", /pending/);
    await act(async () => onEvent?.({ method: "conversation/approvalSnapshot", params: { threadId: thread.id, requests: [] } }));
    assert.equal(host.querySelectorAll('[aria-label="需要确认"]').length, 0);
    assert.equal(reads, 0);
    const stop = host.querySelector('button[aria-label="暂停"]');
    assert.ok(stop);
    assert.equal((stop as HTMLButtonElement).disabled, false);
    await act(async () => stop.dispatchEvent(new window.Event("click", { bubbles: true })));
    assert.equal(interrupts, 1);
    assert.equal(reads, 0);
    assert.match(host.textContent ?? "", /正在停止/);
    const hook = { id: "actual-run", eventName: "preToolUse", scope: "thread", startedAt: 123, status: "running", statusMessage: null, entries: [] };
    await act(async () => onEvent?.({ method: "hook/started", params: { threadId: "other-thread", turnId: null, run: hook } }));
    assert.equal(host.querySelectorAll(".conversation__check-group").length, 0);
    await act(async () => onEvent?.({ method: "hook/started", params: { threadId: thread.id, turnId: null, run: hook } }));
    assert.equal(host.querySelectorAll(".conversation__check-group").length, 0, "正常检查过程保持折叠");
    const hookDone = { method: "hook/completed", eventId: "test:1", sequence: 1, params: { threadId: thread.id, turnId: null,
      run: { ...hook, status: "blocked", entries: [{ kind: "feedback", text: "真实检查原因" }] } } };
    await act(async () => { onEvent?.(hookDone); onEvent?.(hookDone); });
    assert.equal(host.querySelectorAll(".conversation__check-group").length, 1);
    await act(async () => onEvent?.({ method: "turn/completed", params: { threadId: thread.id, turnId: "turn-1" } }));
    assert.match(host.textContent ?? "", /完成记录暂时读取失败/);
    assert.equal(reads, 1);
    assert.doesNotMatch(host.textContent ?? "", /验证通过/, "回读失败时不显示尚未取得的最终回复");
    const retryRead = host.querySelector(".conversation__load-state--error button") as HTMLButtonElement;
    await act(async () => retryRead.click());
    assert.equal(host.querySelector(".conversation__running"), null, "重试真实completed应清除旧pending与停止状态");
    assert.deepEqual(userMessages(), ["验证首轮"], "历史回读也只呈现一份同回合用户消息");
    assert.equal(host.querySelector(".conversation__header-title strong")?.textContent, "查看 Roadmap 待办");
    await act(async () => onEvent?.({ method: "item/started", params: { threadId: thread.id, turnId: "turn-2", item: { id: "user-2", type: "userMessage", text: "验证首轮" } } }));
    assert.deepEqual(userMessages(), ["验证首轮", "验证首轮"], "不同回合同文案保留");
    assert.equal(reads, 2);
    assert.match(host.textContent ?? "", /验证通过/);
    assert.match(host.textContent ?? "", /已阻止/);
    const checkDetails = host.querySelector<HTMLDetailsElement>(".conversation__check-group details");
    assert.ok(checkDetails);
    checkDetails.open = true;
    const expandCheck = checkDetails.querySelector<HTMLButtonElement>(".conversation__timeline-toggle");
    assert.ok(expandCheck);
    await act(async () => expandCheck.click());
    assert.match(checkDetails.textContent ?? "", /真实检查原因/);
    await act(async () => onEvent?.({ method: "thread/started", params: { thread: { ...thread, name: "手动确认的标题" } } }));
    assert.equal(host.querySelector(".conversation__header-title strong")?.textContent, "手动确认的标题");
    const reopen = host.querySelector<HTMLButtonElement>(".conversation__nav-thread-main.is-active");
    assert.ok(reopen);
    await act(async () => reopen.click());
    assert.equal(host.querySelector(".conversation__header-title strong")?.textContent, "手动确认的标题", "空元信息回读不抹掉已有有效名称");
    const nextTextarea = host.querySelector("textarea") as HTMLTextAreaElement;
    await act(async () => { setter.call(nextTextarea, "保留草稿"); nextTextarea.dispatchEvent(new window.Event("input", { bubbles: true })); });
    const nextSend = host.querySelector('button[aria-label="发送"]') as HTMLButtonElement;
    assert.ok(nextSend);
    await act(async () => nextSend.dispatchEvent(new window.Event("click", { bubbles: true })));
    assert.equal(sends, 2);
    assert.equal((host.querySelector("textarea") as HTMLTextAreaElement).value, "保留草稿");
    assert.match(host.textContent ?? "", /发送失败/);
    assert.equal(host.querySelector(".conversation__running"), null);
    const oldCallback = onEvent;
    await act(async () => (host.querySelector('button[aria-label="新聊天"]') as HTMLButtonElement).click());
    assert.doesNotMatch(host.textContent ?? "", /真实检查原因|已阻止/);
    await act(async () => oldCallback?.(hookDone));
    assert.doesNotMatch(host.textContent ?? "", /真实检查原因|已阻止/);
  } finally {
    await act(async () => root.unmount());
    Object.assign(conversationApi, originals);
  }
});

test("目录切换后斜杠选择技能只选不发，IME 回车不发，技能单独可发送", async () => {
  const originals = {
    list: conversationApi.list, skills: conversationApi.skills, start: conversationApi.start,
    send: conversationApi.send, events: conversationApi.events,
    preferences: conversationApi.preferences, savePreferences: conversationApi.savePreferences,
    contentList: projectContentApi.list
  };
  const starts: Array<{ cwd: string; projectId?: string }> = [];
  const sends: Array<{ text: string; skillPaths?: Array<{ name: string; path: string }> }> = [];
  let selectedProject = "first";
  conversationApi.list = async () => ({ threads: [], nextCursor: null });
  conversationApi.preferences = async () => ({ pinnedThreads: [], collapsedCwds: [] });
  conversationApi.savePreferences = async (value) => value;
  conversationApi.skills = async (cwd) => {
    if (cwd === "/workspace/bad") throw new Error("技能目录不可读");
    return { cwd, errors: [], skills: cwd === "/workspace/second"
      ? [
        { name: "画封面", description: "已停用", path: "/workspace/second/skills/disabled", enabled: false },
        { name: "画封面", description: "封面", path: "/workspace/second/skills/cover", enabled: true, scope: "repo" as const, identity: { status: "checked" as const, sourceKey: "first", contentHash: "same" } },
        { name: "画封面", description: "未知", path: "/workspace/second/skills/unknown", scope: "user" as const, identity: { status: "checked" as const, sourceKey: "second", contentHash: "same" } },
        { name: "其他技能", description: "其他", path: "/workspace/second/skills/other", enabled: true,
          dependencies: { tools: [{ type: "mcp", value: "缺失服务", transport: "stdio", command: "missing-program" }] },
          dependencyChecks: [{ status: "missing" as const, evidence: "none" as const, reason: "前置程序缺失：未找到 missing-program；尚未验证连接。" }] }
      ] : [] };
  };
  conversationApi.start = async (input) => { starts.push(input); return { thread: { id: "selected-skill-thread", cwd: input.cwd } }; };
  conversationApi.send = async (_id, input) => { sends.push(input); return { turnId: "turn-1" }; };
  conversationApi.events = () => () => undefined;
  projectContentApi.list = async () => [];
  const { window } = parseHTML("<html><body></body></html>");
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:" } });
  window.document.oninput = null;
  globalThis.window = window as typeof globalThis.window;
  globalThis.document = window.document;
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  globalThis.HTMLElement = window.HTMLElement;
  globalThis.HTMLTextAreaElement = window.HTMLTextAreaElement;
  globalThis.HTMLInputElement = window.HTMLInputElement;
  globalThis.Event = window.Event;
  globalThis.Node = window.Node;
  globalThis.React = React;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = window.document.createElement("div");
  window.document.body.append(host);
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(host);
  const keydown = async (element: Element, key: string, isComposing = false) => act(async () => {
    const event = new window.Event("keydown", { bubbles: true });
    Object.defineProperty(event, "key", { value: key });
    Object.defineProperty(event, "isComposing", { value: isComposing });
    element.dispatchEvent(event);
  });
  try {
    const bootstrap = { settings: { projectRoot: "/workspace/first" }, projects: [
      { id: "first", name: "first", path: "/workspace/first", status: "active" }
    ] } as BootstrapState;
    await act(async () => root.render(<ConversationModule bootstrap={bootstrap} workspaceDirectories={[
      { cwd: "/workspace/first", name: "重复登记", status: "available" },
      { cwd: "/workspace/second", name: "second", status: "available" },
      { cwd: "/workspace/missing", name: "missing", status: "missing", error: "文件夹已不存在" }
    ]} selectedProjectId="first" onSelectProject={(id) => { selectedProject = id; }} />));
    assert.equal(host.querySelectorAll('.conversation__nav-project-toggle[title="/workspace/first"]').length, 1);
    assert.equal((host.querySelector('.conversation__nav-project-toggle[title="/workspace/missing"]') as HTMLButtonElement).disabled, true);
    assert.match(host.querySelector(".conversation__nav")?.textContent ?? "", /文件夹已不存在/);
    await act(async () => (host.querySelector(".conversation__cwd-trigger") as HTMLButtonElement).click());
    await act(async () => (host.querySelector('.conversation__cwd-menu button[title="/workspace/second"]') as HTMLButtonElement).click());
    assert.match(host.querySelector(".conversation__cwd-trigger")?.textContent ?? "", /second/);
    assert.equal(selectedProject, "first");
    const textarea = host.querySelector("textarea") as HTMLTextAreaElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    assert.ok(setter);
    await act(async () => { setter.call(textarea, "/"); textarea.dispatchEvent(new window.Event("input", { bubbles: true })); });
    assert.match(host.textContent ?? "", /画封面/);
    const choice = (name: string) => host.querySelector<HTMLButtonElement>(`.conversation__skill-menu button[title$="/workspace/second/skills/${name}"]`);
    assert.equal(choice("disabled"), null);
    assert.match(choice("unknown")?.textContent ?? "", /用户/);
    assert.match(choice("cover")?.textContent ?? "", /项目/);
    await keydown(textarea, "Enter", true);
    assert.equal(starts.length, 0);
    assert.equal(host.querySelector(".conversation__skill-chip"), null);
    assert.equal(choice("cover")?.parentElement, choice("unknown")?.parentElement, "同内容的两个来源保留为不同选项");
    await act(async () => choice("cover")!.click());
    await act(async () => { setter.call(textarea, "/其他"); textarea.dispatchEvent(new window.Event("input", { bubbles: true })); });
    await act(async () => choice("other")!.click());
    await act(async () => { setter.call(textarea, "保留草稿 /画"); textarea.dispatchEvent(new window.Event("input", { bubbles: true })); });
    await keydown(textarea, "ArrowDown");
    await keydown(textarea, "Enter");
    assert.equal(starts.length, 0);
    assert.match(host.querySelector('.conversation__skill-chip[title="/workspace/second/skills/unknown"]')?.textContent ?? "", /画封面/);
    assert.equal(host.querySelectorAll(".conversation__skill-chip").length, 2);
    assert.ok(host.querySelector('.conversation__skill-chip[title="/workspace/second/skills/other"]'));
    assert.ok(host.querySelector('.conversation__skill-chip[title="/workspace/second/skills/unknown"]'));
    assert.equal(host.querySelector('.conversation__skill-chip[title="/workspace/second/skills/cover"]'), null);
    assert.equal(textarea.value, "保留草稿 ");
    assert.match(host.querySelector(".conversation__composer")?.textContent ?? "", /已替换「画封面」来源：.*cover → .*unknown/);
    assert.equal((host.querySelector('button[aria-label="发送"]') as HTMLButtonElement).disabled, false);
    assert.match(host.querySelector('[aria-label="所选技能运行条件"]')?.textContent ?? "", /未找到 missing-program.*尚未验证连接/);
    assert.match(host.querySelector('[aria-label="所选技能运行条件"]')?.textContent ?? "", /未声明运行依赖.*技能整体可用性尚未核验/);
    await keydown(textarea, "Enter");
    assert.deepEqual(starts, [{ cwd: "/workspace/second", provider: "openai" }]);
    assert.equal(sends.length, 1);
    assert.equal(sends[0]?.text, "保留草稿");
    assert.deepEqual(sends[0]?.skillPaths, [
      { name: "其他技能", path: "/workspace/second/skills/other" },
      { name: "画封面", path: "/workspace/second/skills/unknown" },
    ]);
    await act(async () => (host.querySelector(".conversation__cwd-trigger") as HTMLButtonElement).click());
    const directoryInput = host.querySelector('input[aria-label="本机目录绝对路径"]') as HTMLInputElement;
    const inputSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    assert.ok(inputSetter);
    await act(async () => { inputSetter.call(directoryInput, "/workspace/external"); directoryInput.dispatchEvent(new window.Event("input", { bubbles: true })); directoryInput.dispatchEvent(new window.Event("change", { bubbles: true })); });
    await act(async () => (host.querySelector(".conversation__cwd-entry button") as HTMLButtonElement).click());
    assert.match(host.querySelector(".conversation__cwd-trigger")?.textContent ?? "", /external/);
    assert.equal(selectedProject, "first");
    await act(async () => { setter.call(textarea, "/"); textarea.dispatchEvent(new window.Event("input", { bubbles: true })); });
    assert.match(host.querySelector(".conversation__skill-menu")?.textContent ?? "", /没有匹配的技能/);
    await keydown(textarea, "Enter");
    assert.equal(starts.length, 1);
    await keydown(textarea, "Escape");
    await act(async () => { setter.call(textarea, "普通文本"); textarea.dispatchEvent(new window.Event("input", { bubbles: true })); });
    await keydown(textarea, "Enter");
    assert.deepEqual(starts[1], { cwd: "/workspace/external", provider: "openai" });
    await act(async () => (host.querySelector(".conversation__cwd-trigger") as HTMLButtonElement).click());
    const nextInput = host.querySelector('input[aria-label="本机目录绝对路径"]') as HTMLInputElement;
    await act(async () => { inputSetter.call(nextInput, "/workspace/bad"); nextInput.dispatchEvent(new window.Event("input", { bubbles: true })); nextInput.dispatchEvent(new window.Event("change", { bubbles: true })); });
    await act(async () => (host.querySelector(".conversation__cwd-entry button") as HTMLButtonElement).click());
    await act(async () => { setter.call(textarea, "/"); textarea.dispatchEvent(new window.Event("input", { bubbles: true })); });
    assert.match(host.querySelector(".conversation__skill-menu")?.textContent ?? "", /技能读取失败：技能目录不可读/);
  } finally {
    await act(async () => root.unmount());
    Object.assign(conversationApi, originals);
    projectContentApi.list = originals.contentList;
  }
});

test('拖入文件夹和图片与粘贴共用附件通道，保留草稿且不自动发送',async context=>{
  const {window}=parseHTML('<html><body></body></html>');window.document.oninput=null;
  Object.defineProperty(window,'location',{configurable:true,value:{protocol:'http:',hostname:'127.0.0.1',port:'5274'}});
  Object.defineProperty(window,'top',{configurable:true,value:window});
  Object.defineProperty(window,'tuyanDesktop',{configurable:true,value:{clipboardFilePath:(file:File)=>'/project/'+file.name,saveClipboardFile:async()=>{throw new Error('已有本机路径，不写副本');}}});
  const values=new Map<string,string>();Object.defineProperty(window,'localStorage',{ configurable: true,value:{getItem:(key:string)=>values.get(key)??null,setItem:(key:string,value:string)=>values.set(key,value)}});
  Object.assign(globalThis,{React,window,document:window.document,HTMLElement:window.HTMLElement,HTMLInputElement:window.HTMLInputElement,HTMLTextAreaElement:window.HTMLTextAreaElement,Event:window.Event,Node:window.Node,IS_REACT_ACT_ENVIRONMENT:true});
  context.mock.method(conversationApi,'preferences',async()=>({pinnedThreads:[],collapsedCwds:[]}));context.mock.method(conversationApi,'savePreferences',async value=>value);
  context.mock.method(conversationApi,'clientState',async()=>({'new:/project':{draft:'保留这段制作要求',attachments:[]}}));context.mock.method(conversationApi,'saveClientState',async()=>({}));
  context.mock.method(conversationApi,'list',async()=>({threads:[],nextCursor:null}));context.mock.method(conversationApi,'events',()=>()=>{});
  context.mock.method(conversationApi,'skills',async cwd=>({cwd,skills:[],errors:[]}));
  const send=context.mock.method(conversationApi,'send',async()=>{throw new Error('不能自动发送');});
  const {createRoot}=await import('react-dom/client');const host=document.createElement('div');document.body.append(host);const root=createRoot(host);
  const bootstrap={settings:{projectRoot:'/project'},projects:[{id:'p',path:'/project',name:'项目',status:'available'}]} as unknown as BootstrapState;
  function transfer(type:'drop'|'paste',files:File[]){
    const event=new window.Event(type,{bubbles:true,cancelable:true});Object.defineProperty(event,type==='drop'?'dataTransfer':'clipboardData',{value:{files,items:[],types:['Files']}});
    (type==='drop'?host.querySelector('.conversation__main'):host.querySelector('textarea'))!.dispatchEvent(event);
  }
  try{
    await act(async()=>root.render(<ConversationModule bootstrap={bootstrap} selectedProjectId="p" embedded attachmentLimit={18}/>));
    await act(async()=>transfer('drop',[new File([],'素材文件夹'),new File(['image'],'封面.png',{type:'image/png'})]));
    assert.equal(host.querySelectorAll('.conversation__skill-chip').length,2);
    assert.equal((host.querySelector('textarea') as HTMLTextAreaElement).value,'保留这段制作要求');
    await act(async()=>transfer('paste',Array.from({length:16},(_,i)=>new File(['image'],`${i}.png`,{type:'image/png'}))));
    assert.equal(host.querySelectorAll('.conversation__skill-chip').length,18);
    await act(async()=>transfer('drop',[new File(['image'],'超出.png',{type:'image/png'})]));
    assert.match(host.textContent!,/最多可附加 18/);assert.equal(host.querySelectorAll('.conversation__skill-chip').length,18);assert.equal(send.mock.callCount(),0);
    await act(async()=>root.render(<ConversationModule key="regular" bootstrap={bootstrap} selectedProjectId="p" embedded/>));
    await act(async()=>transfer('drop',Array.from({length:17},(_,i)=>new File(['image'],`regular-${i}.png`,{type:'image/png'}))));
    assert.match(host.textContent!,/最多可附加 16/);assert.equal(host.querySelectorAll('.conversation__skill-chip').length,0);
  }finally{await act(async()=>root.unmount());}
});

test("所属intent聊天只显示本人原文和正常回复，内部整理合同与协议块隐藏",async()=>{
 const original={...conversationApi};
 conversationApi.preferences=async()=>({pinnedThreads:[],collapsedCwds:[]});conversationApi.savePreferences=async value=>value;
 conversationApi.clientState=async()=>({});conversationApi.saveClientState=async()=>({});conversationApi.skills=async cwd=>({cwd,skills:[],errors:[]});
 conversationApi.list=async()=>({threads:[{id:"natural-display",cwd:"/work",name:"自然语言聊天"}],nextCursor:null});
 conversationApi.readPage=async id=>({thread:{id,cwd:"/work",name:"自然语言聊天"},link:{threadId:id,cwd:"/work",createdAt:"now"},turns:[{id:"natural-turn",status:"completed",items:[{id:"u",type:"userMessage",content:[{type:"text",text:"请新建独立会话\n工作台本轮范围整理 INTERNAL_HOST_ONLY"},{type:"localImage",mediaUrl:"/api/conversations/natural-display/media/first-image"}]},{id:"cmd",type:"commandExecution",command:"读取材料",status:"completed"},{id:"followup",type:"userMessage",content:[{type:"text",text:"补充：使用新课件"},{type:"text",text:"本轮任务规则发现（流程约定，非机械权限拦截）：INTERNAL_RULE_CONTEXT"},{type:"localImage",mediaUrl:"/api/conversations/natural-display/media/followup-image"}]},{id:"a",type:"agentMessage",phase:"final_answer",text:'已整理只读范围\n<workbench-collaboration>{"intentId":"PRIVATE_INTENT_ID"}</workbench-collaboration>'}]}],nextCursor:null,eventCursor:0,eventEpoch:"test",historyMode:"native"});
 conversationApi.readCollaboration=async()=>({tasks:[],messages:[],questions:[],intents:[],display:[{turnId:"natural-turn",userText:"请新建独立会话"}]});conversationApi.listCollaborationOutcomes=async()=>[];conversationApi.events=()=>()=>{};
 const {window}=parseHTML("<html><body></body></html>");window.document.oninput=null;
 Object.defineProperty(window,"location",{configurable:true,value:{protocol:"http:"}});
 Object.assign(globalThis,{React,window,document:window.document,HTMLElement:window.HTMLElement,HTMLTextAreaElement:window.HTMLTextAreaElement,HTMLInputElement:window.HTMLInputElement,Event:window.Event,Node:window.Node,IS_REACT_ACT_ENVIRONMENT:true});Object.defineProperty(globalThis,"navigator",{configurable:true,value:window.navigator});
 const host=document.createElement("div");document.body.append(host);const {createRoot}=await import("react-dom/client");const root=createRoot(host);
 try {await act(async()=>root.render(<ConversationModule bootstrap={{settings:{projectRoot:"/work"},projects:[]} as unknown as BootstrapState} selectedProjectId=""/>));await act(async()=>[...host.querySelectorAll<HTMLButtonElement>("button")].find(node=>node.textContent?.includes("自然语言聊天"))!.click());
 assert.match(host.textContent!,/请新建独立会话/);assert.match(host.textContent!,/已整理只读范围/);assert.doesNotMatch(host.textContent!,/INTERNAL_HOST_ONLY|PRIVATE_INTENT_ID|workbench-collaboration|INTERNAL_RULE_CONTEXT/);
 assert.match(host.querySelector('[data-entry-key="natural-turn:followup"]')!.textContent!,/补充：使用新课件/);
 assert.equal(host.querySelectorAll('.conversation__timeline-row--user img').length,2);
 }finally{await act(async()=>root.unmount());Object.assign(conversationApi,original);}
});

test("协作记录读取中或失败时，用户内部上下文和助手协议仍隐藏",async()=>{
 const original={...conversationApi};
 conversationApi.preferences=async()=>({pinnedThreads:[],collapsedCwds:[]});conversationApi.savePreferences=async value=>value;
 conversationApi.clientState=async()=>({});conversationApi.saveClientState=async()=>({});conversationApi.skills=async cwd=>({cwd,skills:[],errors:[]});
 conversationApi.list=async()=>({threads:[{id:'pending-display',cwd:'/work',name:'记录延迟测试'}],nextCursor:null});
 conversationApi.readPage=async id=>({thread:{id,cwd:'/work'},link:{threadId:id,cwd:'/work',createdAt:'now'},turns:[{id:'turn',status:'completed',items:[{id:'u',type:'userMessage',content:[{type:'text',text:'完成了吗'},{type:'text',text:'本轮任务规则发现（流程约定，非机械权限拦截）：PRIVATE_RULE'},{type:'text',text:'工作台可选范围建议（只整理，不创建或移交）：PRIVATE_SCOPE'}]},{id:'a',type:'agentMessage',text:'已核对。<workbench-collaboration>{"nonce":"PRIVATE_PROTOCOL"}</workbench-collaboration>'}]}],nextCursor:null,eventCursor:0,eventEpoch:'test',historyMode:'native'});
 let reject!:(reason:Error)=>void;
 conversationApi.readCollaboration=()=>new Promise((_resolve,rejectPromise)=>{reject=rejectPromise;});
 conversationApi.listCollaborationOutcomes=async()=>[];conversationApi.events=()=>()=>{};
 const {window}=parseHTML('<html><body><div id="root"></div></body></html>');window.document.oninput=null;
 Object.defineProperty(window,'location',{configurable:true,value:{protocol:'http:'}});
 Object.assign(globalThis,{React,window,document:window.document,HTMLElement:window.HTMLElement,HTMLTextAreaElement:window.HTMLTextAreaElement,HTMLInputElement:window.HTMLInputElement,Event:window.Event,Node:window.Node,IS_REACT_ACT_ENVIRONMENT:true});Object.defineProperty(globalThis,'navigator',{configurable:true,value:window.navigator});
 const host=document.getElementById('root')!,{createRoot}=await import('react-dom/client'),root=createRoot(host);
 const check=()=>{assert.match(host.textContent!,/完成了吗/);assert.match(host.textContent!,/已核对/);assert.doesNotMatch(host.textContent!,/PRIVATE_RULE|PRIVATE_SCOPE|PRIVATE_PROTOCOL|workbench-collaboration/);};
 try{
  await act(async()=>root.render(<ConversationModule bootstrap={{settings:{projectRoot:'/work'},projects:[]} as unknown as BootstrapState} selectedProjectId=""/>));
  await act(async()=>[...host.querySelectorAll<HTMLButtonElement>('button')].find(node=>node.textContent?.includes('记录延迟测试'))!.click());
  check();
  await act(async()=>reject(new Error('协作记录暂不可读')));
  check();assert.match(host.textContent!,/协作记录暂不可读/);
 }finally{await act(async()=>root.unmount());Object.assign(conversationApi,original);}
});

test("草稿来源保留程序片段，手动追加无需清空引用即可发起",()=>{
 const inserted="请新建一个独立会话检查材料";
 const initial={text:inserted,mask:"0".repeat(inserted.length)};
 assert.deepEqual(composerSource(initial).userRanges,[]);
 const manual="\n请新建一个独立会话只读核对",edited=editComposerDraft(initial,inserted+manual,true);
 const source=composerSource(edited);assert.equal(source.userRanges.length,1);assert.equal(source.text.slice(source.userRanges[0]!.start,source.userRanges[0]!.end),manual);
 const appended=editComposerDraft(edited,edited.text+"\n程序材料",false);assert.deepEqual(composerSource(appended).userRanges,source.userRanges);
});
test("程序插入没有输入事件时只作为参考发送，手动追加仍保留来源", async context => {
  context.mock.method(codexAccountApi, "subscribe", () => () => {});
  let receive:Parameters<typeof conversationApi.events>[1]|undefined;
  const original = { ...conversationApi }; const sent: unknown[] = []; let state: "active" | "retired" = "active";
  conversationApi.preferences = async () => ({ pinnedThreads: [], collapsedCwds: [] }); conversationApi.savePreferences = async value => value;
  conversationApi.skills = async cwd => ({ cwd, skills: [], errors: [] }); conversationApi.clientState = async () => ({ "next-controller": { draft: "", controls: { provider: "openai", model: "gpt-6.1-sol", effort: "medium", permissions: ":danger-full-access" } } }); conversationApi.saveClientState = async () => ({});
  conversationApi.list = async () => ({ threads: [{ id: "next-controller", name: "接续主控", cwd: "/work" }], nextCursor: null });
  conversationApi.readPage = async id => ({ thread: { id, cwd: "/work", name: "接续主控" }, link: { threadId: id, cwd: "/work", createdAt: "now", controllerContinuation: { previewId: "handoff", state, writable: false } }, turns: [], nextCursor: null, eventCursor: 0, eventEpoch: "test", historyMode: "native" });
  conversationApi.readCollaboration = async () => ({ tasks: [], messages: [], questions: [] }); conversationApi.listCollaborationOutcomes = async () => [];
  conversationApi.events = (_id,callback) => {receive=callback;return ()=>{};}; conversationApi.send = async (_id, input) => { sent.push(input); return { turnId: "next-turn" }; };
  const { window } = parseHTML("<html><body></body></html>"); window.document.oninput = null;
  Object.defineProperty(window,"location",{configurable:true,value:{protocol:"http:"}});
  Object.assign(globalThis,{React,window,document:window.document,HTMLElement:window.HTMLElement,HTMLTextAreaElement:window.HTMLTextAreaElement,HTMLInputElement:window.HTMLInputElement,Event:window.Event,Node:window.Node,IS_REACT_ACT_ENVIRONMENT:true});Object.defineProperty(globalThis,"navigator",{configurable:true,value:window.navigator});
  const host=document.createElement("div");document.body.append(host);const {createRoot}=await import("react-dom/client");const root=createRoot(host);
  try {
    await act(async()=>root.render(<ConversationModule bootstrap={{settings:{projectRoot:"/work"},projects:[]} as unknown as BootstrapState} selectedProjectId=""/>));
    await act(async()=>[...host.querySelectorAll<HTMLButtonElement>("button")].find(node=>node.textContent==="接续主控")!.click());
    await act(async()=>root.render(<ConversationModule bootstrap={{settings:{projectRoot:"/work"},projects:[]} as unknown as BootstrapState} selectedProjectId="" insertTextRequest={{requestId:"from-material",text:"请新建一个独立会话检查材料"}}/>));
    await act(async()=>host.querySelector<HTMLButtonElement>(".conversation__send")!.click());
    assert.deepEqual(sent,[{text:"请新建一个独立会话检查材料",composerSource:{text:"请新建一个独立会话检查材料",userRanges:[]}}]);
    await act(async()=>root.render(null));
    await act(async()=>root.render(<ConversationModule key="manual-source" bootstrap={{settings:{projectRoot:"/work"},projects:[]} as unknown as BootstrapState} selectedProjectId=""/>));
    await act(async()=>[...host.querySelectorAll<HTMLButtonElement>("button")].find(node=>node.textContent==="接续主控")!.click());
    await act(async()=>root.render(<ConversationModule key="manual-source" bootstrap={{settings:{projectRoot:"/work"},projects:[]} as unknown as BootstrapState} selectedProjectId="" insertTextRequest={{requestId:"from-material-2",text:"参考材料保持"}}/>));
    const textarea=host.querySelector<HTMLTextAreaElement>(".conversation__composer textarea")!;
    const full=textarea.value+"\n请新建一个独立会话只读核对";
    await act(async()=>{Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype,"value")!.set!.call(textarea,full);textarea.dispatchEvent(new window.Event("input",{bubbles:true}));});
    await act(async()=>host.querySelector<HTMLButtonElement>(".conversation__send")!.click());
    const second=(sent[1] as {text:string;composerSource:{text:string;userRanges:Array<{start:number;end:number}>}});assert.equal(second.text,full);assert.equal(second.composerSource.userRanges.length,1);assert.equal(second.composerSource.text.slice(second.composerSource.userRanges[0]!.start,second.composerSource.userRanges[0]!.end),"\n请新建一个独立会话只读核对");
  } finally {await act(async()=>root.unmount());Object.assign(conversationApi,original);}
});
test("draftHandoff预填点击发送不会升格成本人发起", async context => {
  context.mock.method(codexAccountApi, "subscribe", () => () => {});
  const original = { ...conversationApi }; const sent: unknown[] = []; let state: "active" | "retired" = "active";
  conversationApi.preferences = async () => ({ pinnedThreads: [], collapsedCwds: [] }); conversationApi.savePreferences = async value => value;
  conversationApi.skills = async cwd => ({ cwd, skills: [], errors: [] }); conversationApi.clientState = async () => ({ "next-controller": { draft: "", controls: { provider: "openai", model: "gpt-6.1-sol", effort: "medium", permissions: ":danger-full-access" } } }); conversationApi.saveClientState = async () => ({});
  conversationApi.list = async () => ({ threads: [{ id: "next-controller", name: "接续主控", cwd: "/work" }], nextCursor: null });
  conversationApi.readPage = async id => ({ thread: { id, cwd: "/work", name: "接续主控" }, link: { threadId: id, cwd: "/work", createdAt: "now", controllerContinuation: { previewId: "handoff", state, writable: false } }, turns: [], nextCursor: null, eventCursor: 0, eventEpoch: "test", historyMode: "native" });
  conversationApi.readCollaboration = async () => ({ tasks: [], messages: [], questions: [] }); conversationApi.listCollaborationOutcomes = async () => [];
  conversationApi.start=async()=>({thread:{id:"new-handoff",cwd:"/work",name:"新聊天"},link:{threadId:"new-handoff",cwd:"/work",createdAt:"now"}});
  conversationApi.events = () => () => {}; conversationApi.send = async (_id, input) => { sent.push(input); return { turnId: "next-turn" }; };
  const { window } = parseHTML("<html><body></body></html>"); window.document.oninput = null;
  Object.defineProperty(window,"location",{configurable:true,value:{protocol:"http:"}});
  Object.assign(globalThis,{React,window,document:window.document,HTMLElement:window.HTMLElement,HTMLTextAreaElement:window.HTMLTextAreaElement,HTMLInputElement:window.HTMLInputElement,Event:window.Event,Node:window.Node,IS_REACT_ACT_ENVIRONMENT:true});Object.defineProperty(globalThis,"navigator",{configurable:true,value:window.navigator});
  const host=document.createElement("div");document.body.append(host);const {createRoot}=await import("react-dom/client");const root=createRoot(host);
  try {
    await act(async()=>root.render(<ConversationModule bootstrap={{settings:{projectRoot:"/work"},projects:[]} as unknown as BootstrapState} selectedProjectId=""/>));
    await act(async()=>[...host.querySelectorAll<HTMLButtonElement>("button")].find(node=>node.textContent==="接续主控")!.click());
    await act(async()=>root.render(<ConversationModule bootstrap={{settings:{projectRoot:"/work"},projects:[]} as unknown as BootstrapState} selectedProjectId="" draftHandoff={{requestId:"from-material",cwd:"/work",text:"请新建一个独立会话检查材料",attachments:[]}}/>));
    await act(async()=>host.querySelector<HTMLButtonElement>(".conversation__send")!.click());
    assert.equal(sent.length,1);const input=sent[0] as {text:string;composerText?:string;composerSource:{text:string;userRanges:unknown[]}};assert.equal(input.text,"请新建一个独立会话检查材料");assert.equal(input.composerText,undefined);assert.deepEqual(input.composerSource,{text:input.text,userRanges:[]});
  } finally {await act(async()=>root.unmount());Object.assign(conversationApi,original);}
});
test("切到其它模块active=false后旧领取不打开确认，重新显示仍不重弹", async context => {
  context.mock.method(codexAccountApi, "subscribe", () => () => {});
  const original = { ...conversationApi }; const sent: unknown[] = []; let state: "active" | "retired" = "active";
  conversationApi.preferences = async () => ({ pinnedThreads: [], collapsedCwds: [] }); conversationApi.savePreferences = async value => value;
  conversationApi.skills = async cwd => ({ cwd, skills: [], errors: [] }); conversationApi.clientState = async () => ({ "next-controller": { draft: "", controls: { provider: "openai", model: "gpt-6.1-sol", effort: "medium", permissions: ":danger-full-access" } } }); conversationApi.saveClientState = async () => ({});
  conversationApi.list = async () => ({ threads: [{ id: "next-controller", name: "接续主控", cwd: "/work" }], nextCursor: null });
  conversationApi.readPage = async id => ({ thread: { id, cwd: "/work", name: "接续主控" }, link: { threadId: id, cwd: "/work", createdAt: "now", controllerContinuation: { previewId: "handoff", state, writable: false } }, turns: [], nextCursor: null, eventCursor: 0, eventEpoch: "test", historyMode: "native" });
  conversationApi.readCollaboration = async () => ({ tasks: [], messages: [], questions: [] }); conversationApi.listCollaborationOutcomes = async () => [];
  conversationApi.events = () => () => {}; conversationApi.send = async (_id, input) => { sent.push(input); return { turnId: "next-turn" }; };
  const { window } = parseHTML("<html><body></body></html>"); window.document.oninput = null;
  Object.defineProperty(window,"location",{configurable:true,value:{protocol:"http:"}});
  Object.assign(globalThis,{React,window,document:window.document,HTMLElement:window.HTMLElement,HTMLTextAreaElement:window.HTMLTextAreaElement,HTMLInputElement:window.HTMLInputElement,Event:window.Event,Node:window.Node,IS_REACT_ACT_ENVIRONMENT:true});Object.defineProperty(globalThis,"navigator",{configurable:true,value:window.navigator});
  const host=document.createElement("div");document.body.append(host);const {createRoot}=await import("react-dom/client");const root=createRoot(host);
  const storage=new Map<string,string>();Object.defineProperty(window,"localStorage",{configurable:true,value:{getItem:(key:string)=>storage.get(key)??null,setItem:(key:string,value:string)=>storage.set(key,value)}});
  let release!:(v:{claimed:true})=>void,claims=0,confirms=0;
  conversationApi.readCollaboration=async()=>({tasks:[],messages:[],questions:[],pendingPreviews:[{previewId:"active-hidden-preview",operationId:"active-hidden-prepare",controllerThreadId:"next-controller",intentId:"active-hidden-intent",contract:{name:"测试",goal:"只读",references:[],writableFiles:[],completionCriteria:["报告"],resultLocations:[]},contractHash:"hash",cwd:"/work",expiresAt:Date.now()+60000,source:{kind:"ui-confirmation" as const}}]});
  conversationApi.claimCollaborationPreview=async()=>{claims++;return new Promise(resolve=>{release=resolve;});};
  conversationApi.confirmCollaboration=async()=>{confirms++;throw Object.assign(new Error("已取消本次创建与派发"),{status:403});};
  conversationApi.cancelCollaborationPreview=async()=>({cancelled:true});
  try{
   await act(async()=>root.render(<ConversationModule bootstrap={{settings:{projectRoot:"/work"},projects:[]} as unknown as BootstrapState} selectedProjectId="" active={true}/>));
   await act(async()=>[...host.querySelectorAll<HTMLButtonElement>("button")].find(node=>node.textContent==="接续主控")!.click());assert.equal(claims,1);
   await act(async()=>root.render(<ConversationModule bootstrap={{settings:{projectRoot:"/work"},projects:[]} as unknown as BootstrapState} selectedProjectId="" active={false}/>));
   await act(async()=>release({claimed:true}));assert.equal(confirms,0);assert.doesNotMatch([...storage.values()].join(),/"state":"unknown"/);
   await act(async()=>root.render(<ConversationModule bootstrap={{settings:{projectRoot:"/work"},projects:[]} as unknown as BootstrapState} selectedProjectId="" active={true}/>));
   assert.equal(claims,1);assert.equal(confirms,0);console.log("HIDDEN_MODULE_GUARD="+JSON.stringify({active:false,claims,confirms,unmounted:false,shownAgainNoRepeat:true}));
  }finally{await act(async()=>root.unmount());Object.assign(conversationApi,original);}
});

test("雷达只在消息区显示具体确认，不提供输入框或菜单整轮授权",async()=>{
 const original={...conversationApi}; let receive: Parameters<typeof conversationApi.events>[1] | undefined;
 conversationApi.preferences=async()=>({pinnedThreads:[],collapsedCwds:[]});conversationApi.savePreferences=async value=>value;
 conversationApi.clientState=async()=>({});conversationApi.saveClientState=async()=>({});conversationApi.skills=async cwd=>({cwd,skills:[],errors:[]});
 conversationApi.list=async()=>({threads:[{id:"natural-display",cwd:"/work",name:"自然语言聊天"}],nextCursor:null});
 conversationApi.readPage=async id=>({thread:{id,cwd:"/work",name:"自然语言聊天"},link:{threadId:id,cwd:"/work",createdAt:"now"},turns:[{id:"natural-turn",status:"completed",items:[{id:"u",type:"userMessage",content:[{type:"text",text:"请新建独立会话\n工作台本轮范围整理 INTERNAL_HOST_ONLY"}]},{id:"a",type:"agentMessage",phase:"final_answer",text:'已整理只读范围\n<workbench-collaboration>{"intentId":"PRIVATE_INTENT_ID"}</workbench-collaboration>'}]}],nextCursor:null,eventCursor:0,eventEpoch:"test",historyMode:"native"});
 conversationApi.readCollaboration=async()=>({tasks:[],messages:[],questions:[],intents:[],display:[{turnId:"natural-turn",userText:"请新建独立会话"}]});conversationApi.listCollaborationOutcomes=async()=>[];conversationApi.events=(_id,callback)=>{receive=callback;return ()=>{};};
 const {window}=parseHTML("<html><body></body></html>");window.document.oninput=null;
 Object.defineProperty(window,"location",{configurable:true,value:{protocol:"http:"}});
 Object.assign(globalThis,{React,window,document:window.document,HTMLElement:window.HTMLElement,HTMLTextAreaElement:window.HTMLTextAreaElement,HTMLInputElement:window.HTMLInputElement,Event:window.Event,Node:window.Node,IS_REACT_ACT_ENVIRONMENT:true});Object.defineProperty(globalThis,"navigator",{configurable:true,value:window.navigator});
 const host=document.createElement("div");document.body.append(host);const {createRoot}=await import("react-dom/client");const root=createRoot(host);
 try {await act(async()=>root.render(<ConversationModule bootstrap={{settings:{projectRoot:"/work"},projects:[]} as unknown as BootstrapState} selectedProjectId=""/>));await act(async()=>[...host.querySelectorAll<HTMLButtonElement>("button")].find(node=>node.textContent?.includes("自然语言聊天"))!.click());
 assert.equal(host.querySelector('.conversation__research-approval'),null);
 assert.equal(host.querySelector('[aria-label="允许本轮内容雷达操作"]'),null);
 assert.doesNotMatch(host.textContent!,/允许本轮登记账号|本轮允许登记/);
 await act(async()=>receive?.({method:"conversation/researchAuthorization",params:{threadId:"natural-display",pending:true,message:"需要确认本次采集 https://example.com，影响：生成项目采集文件。请回复同意或取消。"}}));
 const messages=host.querySelector('.conversation__messages');
 assert.match(messages?.textContent ?? "",/需要确认本次采集 https:\/\/example.com/);
 assert.match(messages?.textContent ?? "",/同意或取消/);
 }finally{await act(async()=>root.unmount());Object.assign(conversationApi,original);}
});

test('结果链接展示大图片并在关闭时释放资源，错误使用服务端真实原因',async context=>{
 const original={...conversationApi};context.after(()=>Object.assign(conversationApi,original));
 conversationApi.preferences=async()=>({pinnedThreads:[],collapsedCwds:[]});conversationApi.savePreferences=async x=>x;conversationApi.skills=async cwd=>({cwd,skills:[],errors:[]});conversationApi.clientState=async()=>({});conversationApi.saveClientState=async()=>({});
 conversationApi.list=async()=>({threads:[{id:'image-preview',cwd:'/work',name:'图片预览验证'}],nextCursor:null});
 conversationApi.readPage=async id=>({thread:{id,cwd:'/work',name:'图片预览验证'},link:{threadId:id,cwd:'/work',createdAt:'now'},turns:[{id:'t',status:'completed',items:[{id:'a',type:'agentMessage',phase:'final_answer',text:'[示例图片](/work/example.png)'}]}],nextCursor:null,eventCursor:0,eventEpoch:'test',historyMode:'native'});
 conversationApi.readCollaboration=async()=>({tasks:[],messages:[],questions:[]});conversationApi.listCollaborationOutcomes=async()=>[];conversationApi.events=()=>()=>{};
 const {window}=parseHTML('<html><body></body></html>');window.document.oninput=null;Object.defineProperty(window,'location',{configurable:true,value:{protocol:'http:'}});
 Object.assign(globalThis,{React,window,document:window.document,HTMLElement:window.HTMLElement,HTMLTextAreaElement:window.HTMLTextAreaElement,HTMLInputElement:window.HTMLInputElement,Event:window.Event,Node:window.Node,IS_REACT_ACT_ENVIRONMENT:true});
 let fail=false,created=0,delay=false,unmounted=false;let resolveBlob:((value:Blob)=>void)|undefined;const revoked:string[]=[];
 context.mock.method(globalThis,'fetch',async()=>delay?({ok:true,headers:new Headers({'Content-Type':'image/png'}),blob:()=>new Promise<Blob>(resolve=>{resolveBlob=resolve;})} as Response):fail?new Response(JSON.stringify({error:'只能预览当前项目文件'}),{status:400,headers:{'Content-Type':'application/json'}}):new Response(new Uint8Array(700*1024),{headers:{'Content-Type':'image/png'}}));
 context.mock.method(URL,'createObjectURL',()=>{created++;return 'blob:fixture-image';});context.mock.method(URL,'revokeObjectURL',(url:string)=>{revoked.push(url);});
 const host=document.createElement('div');document.body.append(host);const {createRoot}=await import('react-dom/client');const root=createRoot(host);
 try{await act(async()=>root.render(<ConversationModule bootstrap={{settings:{projectRoot:'/work'},projects:[]} as unknown as BootstrapState} selectedProjectId=""/>));await act(async()=>[...host.querySelectorAll<HTMLButtonElement>('button')].find(x=>x.textContent?.includes('图片预览验证'))!.click());
 const click=async()=>act(async()=>host.querySelector<HTMLButtonElement>('button[data-file-path]')!.click());await click();assert.equal(host.querySelector('[aria-label="文件预览"] img')?.getAttribute('src'),'blob:fixture-image');assert.equal(created,1);
 fail=true;await click();assert.deepEqual(revoked,['blob:fixture-image']);assert.match(host.querySelector('[aria-label="文件预览"]')!.textContent!,/只能预览当前项目文件/);assert.doesNotMatch(host.textContent!,/512 KB/);
 fail=false;delay=true;await click();await act(async()=>root.unmount());unmounted=true;assert.ok(resolveBlob);await act(async()=>resolveBlob!(new Blob([new Uint8Array(700*1024)],{type:'image/png'})));assert.equal(created,1);
 }finally{if(!unmounted)await act(async()=>root.unmount());}
});
