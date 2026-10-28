import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import { ConversationModule } from "./ConversationModule.js";
import { conversationApi } from "../../lib/conversation-api.js";
import { codexAccountApi } from "../../lib/codex-account-api.js";
import type { BootstrapState } from "../../shared/contracts.js";

test("微信分析身份答复、追加和排队均只发文字，普通控制权限不会混入", async context => {
  const original = { ...conversationApi };
  context.mock.method(codexAccountApi, "subscribe", () => () => {});
  const { window } = parseHTML("<html><body></body></html>");
  window.document.oninput = null;
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:" } });
  Object.defineProperties(window, { innerWidth: { configurable: true, value: 1280 }, innerHeight: { configurable: true, value: 800 } });
  Object.assign(globalThis, { React, window, document: window.document, HTMLElement: window.HTMLElement, HTMLTextAreaElement: window.HTMLTextAreaElement, HTMLInputElement: window.HTMLInputElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  const sent: Array<{ action: string; input: object }> = [];
  conversationApi.preferences = async () => ({ pinnedThreads: [], collapsedCwds: [] });
  conversationApi.savePreferences = async value => value;
  conversationApi.skills = async cwd => ({ cwd, skills: [], errors: [] });
  conversationApi.clientState = async () => ({ analysis: { draft: "", controls: { provider: "openai", mode: "plan", approvalMode: "full", permissions: ":danger-full-access" } } });
  conversationApi.saveClientState = async () => ({});
  conversationApi.list = async () => ({ threads: [{ id: "analysis", name: "微信聊天分析", cwd: "/work" }], nextCursor: null });
  conversationApi.events = () => () => {};
  conversationApi.queued = async () => ({ queued: null });
  conversationApi.send = async (_id, input) => { sent.push({ action: "send", input }); return { turnId: "answer-turn" }; };
  conversationApi.steer = async (_id, input) => { sent.push({ action: "steer", input }); return { turnId: "running-turn" }; };
  conversationApi.queue = async (_id, turnId, input) => { assert.equal(turnId, "running-turn"); sent.push({ action: "queue", input }); return { queued: true }; };
  const { createRoot } = await import("react-dom/client");
  try {
    for (const action of ["send", "steer", "queue"] as const) {
      conversationApi.readPage = async id => ({ thread: { id, cwd: "/work", name: "微信聊天分析" }, link: { threadId: id, cwd: "/work", createdAt: "now", chatAnalysis: { batchId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" } },
        turns: action === "send" ? [] : [{ id: "running-turn", status: "inProgress", items: [] }], nextCursor: null, eventCursor: 0, eventEpoch: "test", historyMode: "native" });
      const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
      try {
        await act(async () => root.render(<ConversationModule bootstrap={{ settings: { projectRoot: "/work" }, projects: [] } as unknown as BootstrapState} selectedProjectId="" />));
        await act(async () => [...host.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "微信聊天分析")!.click());
        const textarea = host.querySelector<HTMLTextAreaElement>(".conversation__composer textarea")!;
        assert.ok(textarea, "身份问题保留文字答复入口");
        assert.equal(host.querySelector<HTMLButtonElement>('[aria-label="计划模式"]')?.disabled, true);
        assert.equal(host.querySelector('[aria-label="文件和图片"]'), null);
        assert.equal(host.querySelector('[aria-label="选择技能"]'), null);
        assert.equal(host.querySelector<HTMLButtonElement>(".conversation__cwd-trigger")?.disabled, true);
        await act(async () => { Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "西里是我"); textarea.dispatchEvent(new window.Event("input", { bubbles: true })); });
        if (action === "queue") {
          await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="运行中输入方式"]')!.click());
          await act(async () => [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')].find(button => button.textContent?.includes("排队下一轮"))!.click());
        }
        await act(async () => host.querySelector<HTMLButtonElement>(".conversation__send")!.click());
        const latest = sent.at(-1)!;
        assert.equal(latest.action, action);
        assert.deepEqual(Object.keys(latest.input).sort(), action === "steer" ? ["composerSource", "expectedTurnId", "text"] : ["composerSource", "text"]);
        assert.equal((latest.input as { text: string }).text, "西里是我");
      } finally { await act(async () => root.unmount()); }
    }
  } finally { Object.assign(conversationApi, original); }
});
