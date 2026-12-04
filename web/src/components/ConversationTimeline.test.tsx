import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import { renderToStaticMarkup } from "react-dom/server";
import { ConversationTimeline, copyConversationText } from "./ConversationTimeline.js";
import type { TimelineEntry } from "../lib/conversation-timeline.js";

test("已发送消息在回读后显示所选商品参考模板", () => {
  const typedLine = '本轮商品参考模板：["正文"]';
  const doc = render([entry("user", "userMessage", {
    content: [{ type: "text", text: `请按参考制作\n${typedLine}` }],
    productTemplateNames: ["蓝白＋亮橙"]
  })]);
  const bubble = doc.querySelector(".conversation__timeline-row--user")!;
  assert.match(bubble.textContent ?? "", /请按参考制作/);
  assert.equal(bubble.querySelector(".conversation__message-template")?.textContent, "参考模板 「蓝白＋亮橙」");
  assert.ok(bubble.textContent?.includes(typedLine));
});

test("回合结束时区分过程更新和最终回复", () => {
  const status = "本轮已结束，未生成最终回复";
  const progress = entry("progress", "agentMessage", { phase: "commentary", text: "已生成一张详情图" });
  const renderedStatus = (entries: TimelineEntry[], props = {}) => render(entries, props).querySelector(".conversation__timeline-segment")?.textContent ?? "";
  assert.match(renderedStatus([{ ...progress, turnStatus: "interrupted" }]), new RegExp(status));
  assert.doesNotMatch(renderedStatus([progress], { running: true }), new RegExp(status));
  assert.doesNotMatch(renderedStatus([{ ...progress, turnStatus: "completed", item: { ...progress.item, phase: "final_answer" } }]), new RegExp(status));
});

test("长回合超过分页窗口时最终回复不被截断且不误报未生成最终回复", async () => {
  const { timelineEntries } = await import("../lib/conversation-timeline.js");
  const liveItems: Record<string, any> = {};
  const liveOrder: string[] = [];
  for (let i = 0; i < 120; i += 1) {
    const id = `live-tool-${i}`;
    liveOrder.push(id);
    liveItems[id] = { id, turnId: "t1", type: "dynamicToolCall", tool: "tuyan_product", status: "completed" };
  }
  const merged = timelineEntries(
    [{
      id: "t1",
      status: "completed",
      items: [
        { id: "u1", type: "userMessage", content: [{ type: "text", text: "继续处理" }] },
        { id: "a1", type: "agentMessage", phase: "final_answer", text: "全部 67 套已核对完成。" }
      ]
    }] as any,
    { order: liveOrder, items: liveItems, completed: {}, seenEvents: {}, lastSequence: 120, epoch: "e1", nextHookInstance: 0 }
  );
  const doc = render(merged, { initialCount: 80 });
  assert.match(doc.querySelector(".conversation__answer")?.textContent ?? "", /全部 67 套已核对完成/);
  assert.doesNotMatch(doc.body.textContent ?? "", /未生成最终回复/);
});

test("原生代码审查正文直接显示在最终回复区", () => {
  const doc = render([
    entry("review-start", "enteredReviewMode", { review: "当前未提交改动" }),
    { ...entry("review-end", "exitedReviewMode", { review: "发现一处可能导致丢失数据的问题。" }), turnStatus: "completed" },
  ]);
  assert.match(doc.querySelector(".conversation__answer")?.textContent ?? "", /代码审查结果.*发现一处/);
  assert.doesNotMatch(doc.body.textContent ?? "", /未生成最终回复/);
});

test("子任务保持逐线程卡片，完成动作与线程状态分离", () => {
  const doc = render([
    entry("spawn", "collabAgentToolCall", { status: "completed", receiverThreadIds: ["child-a", "child-b"], agentsStates: { "child-a": { status: "running" } } }),
    entry("wait", "collabAgentToolCall", { status: "completed", agentsStates: { "child-a": { status: "completed" } } })
    ,entry("no-receiver", "collabAgentToolCall", { status: "completed" })
  ], { onSubtask: () => {} });
  assert.deepEqual([...doc.querySelectorAll(".conversation__subtask-card")].map(n => n.getAttribute("data-child-id")), ["child-a", "child-b"]);
  assert.match(doc.querySelector('[data-child-id="child-a"]')!.textContent!, /已完成/);
  assert.match(doc.querySelector('[data-child-id="child-b"]')!.textContent!, /状态未取得/);
  assert.equal(doc.querySelector('[data-entry-key="no-receiver"] .conversation__subtask-card'), null);
});

test("截断正文分段验证完整身份后才允许保存", async () => {
  const { window } = parseHTML("<html><body></body></html>");
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:" } });
  window.document.oninput = null;
  Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement, Event: window.Event, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { userAgent: "node" } });
  const host = document.createElement("div");
  document.body.append(host);
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(host);
  const saved: TimelineEntry[] = [];
  const partial = { ...entry("partial", "agentMessage", { text: "摘要", truncated: true }), turnStatus: "completed" };
  const complete = JSON.stringify({ id: "partial", type: "agentMessage", text: "完整正文".repeat(1000) });
  try {
    await act(async () => root.render(<ConversationTimeline entries={[partial]} onArtifact={() => {}} onSaveAgent={value => saved.push(value)}
      onLoadDetail={async (_entry, offset) => ({ text: complete.slice(offset, offset + 2000), nextOffset: offset + 2000 < complete.length ? offset + 2000 : null })} />));
    assert.equal([...host.querySelectorAll("button")].some(n => n.textContent === "保存这段文字"), false);
    let button: HTMLButtonElement | undefined;
    while ((button = [...host.querySelectorAll("button")].find(n => /读取完整详情|继续读取详情/.test(n.textContent ?? "")))) await act(async () => button!.click());
    const save = [...host.querySelectorAll("button")].find(n => n.textContent === "保存这段文字");
    assert.ok(save);
    await act(async () => save.click());
    assert.equal(saved[0].item.text, "完整正文".repeat(1000));
    for (const payload of ["invalid json", JSON.stringify({ id: "different", type: "agentMessage", text: "不可保存" })]) {
      await act(async () => root.render(<ConversationTimeline key={payload} entries={[partial]} onArtifact={() => {}} onSaveAgent={value => saved.push(value)} onLoadDetail={async () => ({ text: payload, nextOffset: null })} />));
      const load = [...host.querySelectorAll("button")].find(n => n.textContent === "读取完整详情")!;
      await act(async () => load.click());
      assert.match(host.textContent ?? "", /完整内容暂不可用/);
      assert.equal([...host.querySelectorAll("button")].some(n => n.textContent === "保存这段文字"), false);
    }
    await act(async () => root.render(<ConversationTimeline key="running" entries={[{ ...partial, live: true, turnStatus: "running" }]} onArtifact={() => {}} onSaveAgent={value => saved.push(value)} />));
    assert.equal([...host.querySelectorAll("button")].some(n => /保存这段文字|读取完整详情/.test(n.textContent ?? "")), false);
  } finally { await act(async () => root.unmount()); }
});

Object.assign(globalThis, { React });

test("读取完整详情后规则和助手协议保持隐藏，恢复的正文与附件可见", async () => {
  const {window}=parseHTML('<html><body><div id="root"></div></body></html>');
  Object.assign(globalThis,{window,document:window.document,HTMLElement:window.HTMLElement,Node:window.Node,IS_REACT_ACT_ENVIRONMENT:true});
  const {createRoot}=await import('react-dom/client');
  const root=createRoot(document.getElementById('root')!);
  const rule=`本轮任务规则发现（流程约定，非机械权限拦截）：本人输入来源=composerText，SHA-256=${'a'.repeat(64)}。内部参数`;
  const scope='工作台可选范围建议（只整理，不创建或移交）：nonce=private-scope';
  const user={id:'user',type:'userMessage',content:[{type:'text',text:'完成了吗'+rule},{type:'image',mediaUrl:'/api/conversations/own/media/image'},{type:'text',text:scope}]};
  const answer={id:'answer',type:'agentMessage',text:'已完成核对。<workbench-collaboration>{"nonce":"private-answer"}</workbench-collaboration>'};
  const entries=[user,answer].map(item=>({key:item.id,turnId:'turn',turnStatus:'completed',item:{...item,...(item.type==='userMessage'?{content:[{type:'text',text:'完成了吗'}]}:{text:'已完成核对。'}),truncated:true}}));
  try {
    await act(async()=>root.render(<ConversationTimeline entries={entries} onArtifact={()=>{}} onLoadDetail={async entry=>({text:JSON.stringify(entry.item.id==='user'?user:answer),nextOffset:null})}/>));
    for (const button of [...document.querySelectorAll('button')].filter(button=>button.textContent==='读取完整详情')) await act(async()=>button.click());
    assert.match(document.body.textContent!,/完成了吗/);
    assert.match(document.body.textContent!,/已完成核对/);
    assert.doesNotMatch(document.body.textContent!,/本人输入来源|private-scope|private-answer|workbench-collaboration/);
    assert.equal(document.querySelectorAll('.image-thumbnails img').length,1);
    assert.match(user.content[0].text!,/本轮任务规则发现/);
  } finally {await act(async()=>root.unmount());}
});
const entry = (key: string, type: string, extra = {}, turnId = "turn"): TimelineEntry => ({ key, turnId, item: { id: key, type, ...extra } });
const render = (entries: TimelineEntry[], props = {}) => parseHTML(renderToStaticMarkup(<ConversationTimeline entries={entries} onArtifact={() => {}} {...props} />)).document;

test("消息图片显示预览入口，保留本地路径及只读媒体归属边界", () => {
  const entries = [entry("pics", "userMessage", { content: [
    { type: "localImage", path: "/project/截图.png" },
    { type: "image", mediaUrl: "/api/conversations/own/media/item" },
    { type: "image", mediaUrl: "https://example.test/private.png" },
    { type: "localImage", path: "/project/.env.png" }
  ] })];
  const doc = render(entries);
  assert.equal(doc.querySelectorAll(".image-thumbnails img").length, 2);
  assert.match(doc.querySelector(".image-thumbnails img")!.getAttribute("src")!, /^\/api\/system\/image\?path=/);
  assert.equal(render(entries, { readOnly: true, mediaThreadId: "own" }).querySelectorAll(".image-thumbnails img").length, 1);
  assert.equal(render(entries, { readOnly: true, mediaThreadId: "other" }).querySelectorAll(".image-thumbnails img").length, 0);
});

test("消息内的本机图片使用会话预览地址，只读视图不请求本机附件", () => {
  const path = "/fixture/conversation-clipboard/00000000-0000-4000-8000-000000000001.png";
  const entries = [entry("picture", "userMessage", { content: [{ type: "localImage", path }] })];
  const paths: string[] = [];
  const url = "/api/conversations/clipboard-preview?name=00000000-0000-4000-8000-000000000001.png";
  const localImageUrl = (file: string) => { paths.push(file); return url; };
  assert.equal(render(entries, { localImageUrl }).querySelector(".image-thumbnails img")?.getAttribute("src"), url);
  assert.equal(render(entries, { localImageUrl, readOnly: true }).querySelector(".image-thumbnails img"), null);
  assert.deepEqual(paths, [path]);
});

test("用户气泡隐藏随消息传入的技能路径，保留用户自己输入的路径", () => {
  const skillPath = "/synthetic/workbench/codex/skills/mobile-douyin/SKILL.md";
  const doc = render([
    entry("pinned-skill", "userMessage", { content: [{ type: "text", text: "怎么样了" }, { type: "skill", name: "mobile-douyin", path: skillPath }] }),
    entry("typed-path", "userMessage", { content: [{ type: "text", text: `我输入的路径：${skillPath}` }] })
  ]);
  assert.match(doc.querySelector('[data-entry-key="pinned-skill"]')!.textContent!, /怎么样了/);
  assert.doesNotMatch(doc.querySelector('[data-entry-key="pinned-skill"]')!.textContent!, /SKILL\.md/);
  assert.match(doc.querySelector('[data-entry-key="typed-path"]')!.textContent!, /SKILL\.md/);
});

test("首条与追加用户气泡仅显示原话，管线参数不进入正文", () => {
  const context = `Echo 管线只读入口（当前回合，新旧聊天共用）：本人输入 SHA-256=${'b'.repeat(64)}。\npython bridge.py --bound-context '{"vault":"/synthetic/vault"}'`;
  const doc = render([
    entry('initial', 'userMessage', { content: [{ type: 'text', text: '继续处理' }, { type: 'text', text: context }] }),
    entry('steer', 'userMessage', { content: [{ type: 'text', text: '完成了吗' }, { type: 'text', text: context }] }),
    entry('reply', 'agentMessage', { text: '还在处理。' })
  ]);
  assert.match(doc.querySelector('[data-entry-key="initial"]')!.textContent!, /继续处理/);
  assert.match(doc.querySelector('[data-entry-key="steer"]')!.textContent!, /完成了吗/);
  assert.match(doc.querySelector('[data-entry-key="reply"]')!.textContent!, /还在处理/);
  assert.doesNotMatch(doc.toString(), /Echo 管线只读入口|bound-context|synthetic\/vault/);
});

test("空思考摘要不显示，真实摘要保留Markdown", () => {
  const doc = render([entry("empty", "reasoning", { status: "inProgress", summary: [] }), entry("space", "reasoningSummary", { summaryText: "  " }), entry("real", "reasoning", { status: "running", summary: [{ text: "核对 **来源**" }], rawContent: "内部正文" })]);
  assert.equal(doc.querySelector('[data-entry-key="empty"]'), null);
  assert.equal(doc.querySelector('[data-entry-key="space"]'), null);
  assert.match(doc.querySelector('[data-entry-key="real"]')!.textContent!, /核对 来源/);
  assert.equal(doc.querySelectorAll(".conversation__thinking").length, 1, "连续思考合并为一行");
  assert.equal(doc.querySelector(".conversation__thinking-label")?.textContent, "思考");
  assert.equal(doc.querySelector(".conversation__thinking-preview")?.textContent, "核对 来源");
  assert.doesNotMatch(doc.textContent ?? "", /内部正文|正在整理思路/);
});

test("每轮过程与最终回答同卡，过程默认折叠而结果可见", () => {
  const doc = render([
    entry("before", "agentMessage", { text: "准备读取" }),
    entry("cmd", "commandExecution", { command: "pwd", status: "completed" }),
    entry("middle", "agentMessage", { text: "读取完成，继续检查" }),
    entry("tool", "dynamicToolCall", { tool: "inspect", status: "completed" }),
    entry("last", "agentMessage", { text: "最终结果" }),
    entry("second", "commandExecution", { command: "ls", status: "completed" }, "turn-2"),
    entry("unknown", "futureEvent", { text: "未知事件正文" }, "turn-2")
  ]);
  const cards = doc.querySelectorAll(".conversation__process");
  assert.equal(cards.length, 2);
  assert.deepEqual([...cards[0].querySelectorAll(".conversation__process-body [data-entry-key]")].map(n => n.getAttribute("data-entry-key")), ["before", "cmd", "middle", "tool"]);
  const answer = cards[0].querySelector('.conversation__answer [data-entry-key="last"]')!;
  assert.equal(answer.textContent?.includes("最终结果"), true);
  assert.equal(answer.closest("[hidden]"), null);
  assert.equal(cards[1].querySelector('[data-entry-key="last"]'), null);
  assert.equal(cards[0].querySelector(".conversation__process-body")!.hasAttribute("hidden"), true, "结束回合默认折叠");
  assert.match(cards[0].querySelector(".conversation__process-head")!.textContent!, /已处理\s*· 2 段文字 · 2 个工具/);
  assert.match(doc.querySelector('[data-entry-key="unknown"]')!.textContent!, /futureEvent/);
});

test("结束回合标题统计思考、文字、工具与耗时，连续工具按类型成组", () => {
  const done = (key: string, type: string, extra = {}) => ({ ...entry(key, type, extra), turnStatus: "completed", turnDurationMs: 48_500 });
  const doc = render([
    done("ask", "userMessage", { content: [{ type: "text", text: "查一下" }] }),
    done("r1", "reasoning", { summary: ["**Verifying** sources"] }), done("r2", "reasoning", { summary: ["Waiting for opening"] }),
    done("say", "agentMessage", { text: "可以通过接口处理" }),
    done("c1", "commandExecution", { command: "ls", status: "completed", durationMs: 1300 }), done("c2", "commandExecution", { command: "pwd", status: "completed" }),
    done("web", "webSearch", { query: "API 文档" }), done("r3", "reasoning", { summary: ["Handling config"] }),
    done("final", "agentMessage", { text: "已查到 10 个档案" })
  ]);
  assert.match(doc.querySelector(".conversation__process-head")!.textContent!, /已处理\s*· 2 段思考 · 1 段文字 · 3 个工具 · 48\.5s/);
  assert.deepEqual([...doc.querySelectorAll(".conversation__tool-batch-title")].map(n => n.textContent), ["调用了 3 个工具"]);
  assert.equal(doc.querySelectorAll(".conversation__thinking").length, 2);
  assert.doesNotMatch(doc.textContent ?? "", /任务进度|思考摘要/);
  assert.match(doc.querySelector('[data-entry-key="c1"]')!.textContent!, /1\.3s/);
  assert.equal(doc.querySelector('[data-entry-key="ask"]')!.closest(".conversation__process"), null);
  assert.ok(doc.querySelector(".conversation__answer .workbench-mark--idle"), "最新一轮回复的小球保持可互动（跟随指针、眨眼）");
});

test("只有最新一轮回复的小球跟随指针，较早回复保持静止", () => {
  const done = (key: string, type: string, extra = {}, turnId = "turn") => ({ ...entry(key, type, extra, turnId), turnStatus: "completed" });
  const doc = render([
    done("ask1", "userMessage", { content: [{ type: "text", text: "第一问" }] }, "t1"), done("final1", "agentMessage", { text: "第一答" }, "t1"),
    done("ask2", "userMessage", { content: [{ type: "text", text: "第二问" }] }, "t2"), done("final2", "agentMessage", { text: "第二答" }, "t2")
  ]);
  const moods = [...doc.querySelectorAll(".conversation__answer .workbench-mark")].map((mark) => mark.getAttribute("data-mood"));
  assert.deepEqual(moods, ["still", "idle"]);
});

test("运行中正文与失败提示在同卡，且独立于折叠的执行过程", () => {
  const doc = render([
    entry("ask", "userMessage", { content: [{ type: "text", text: "开始" }] }),
    entry("think", "reasoning", { status: "inProgress", summary: ["Checking"] }),
    entry("fail", "commandExecution", { command: "run", status: "failed", exitCode: 2 }),
    { ...entry("draft", "agentMessage", { text: "正在写" }), live: true }
  ], { running: true, runningStatus: "正在处理" });
  const card = doc.querySelector(".conversation__process")!;
  assert.equal(card.querySelector(".conversation__process-body")!.hasAttribute("hidden"), false);
  assert.match(card.querySelector(".conversation__process-head")!.textContent!, /正在处理/);
  assert.ok(card.querySelector(".conversation__process-head .workbench-mark--busy"));
  assert.equal(card.querySelector(".conversation__thinking-label")!.textContent, "思考中");
  assert.ok(card.querySelector('.conversation__answer [data-entry-key="draft"]'));
  assert.equal(card.querySelector('.conversation__process-body [data-entry-key="draft"]'), null);
  assert.ok(card.querySelector(".conversation__answer .workbench-mark--busy"));
  const attention = card.querySelector(".conversation__process-attention")!;
  assert.equal(attention.closest(".conversation__process-body"), null);
  assert.equal(attention.hasAttribute("open"), false);
  assert.equal(attention.querySelector("summary [role='status']")!.textContent, "有 1 项操作需要留意");
  assert.doesNotMatch(attention.querySelector("summary")!.textContent!, /run|退出码/);
  assert.match(attention.textContent!, /退出码 2/);
});

test("公开思考摘要与进度同一顺序显示，当前摘要结束后仍展开", () => {
  const doc = render([
    entry("ask", "userMessage", { text: "检查附件" }),
    entry("update", "agentMessage", { text: "先核对随消息保存的图片" }),
    entry("think", "reasoning", { status: "completed", summary: ["定位图片路径", "核对预览入口"], content: ["内部正文"] }),
    entry("tool", "commandExecution", { command: "读取图片元数据", status: "inProgress" }),
  ], { running: true });
  const process = doc.querySelector(".conversation__process-body")!;
  const summary = process.querySelector(".conversation__thinking-body")!;
  assert.equal(summary.closest("[hidden]"), null);
  assert.match(process.textContent ?? "", /先核对随消息保存的图片.*定位图片路径.*核对预览入口.*运行了 1 个命令/s);
  assert.doesNotMatch(process.textContent ?? "", /内部正文/);
});

test("多条失败只在摘要显示数量，完整原因和定位入口保留在展开列表", () => {
  const doc = render(Array.from({ length: 8 }, (_, index) => entry(`failed-${index}`, "commandExecution", {
    command: `export PATH=...\n读取资料 ${index}`, status: "failed", exitCode: index + 1, error: { message: `原始失败原因 ${index}` }
  })));
  const attention = doc.querySelector(".conversation__process-attention")!;
  assert.match(attention.querySelector("summary")!.textContent!, /有 8 项操作需要留意/);
  assert.doesNotMatch(attention.querySelector("summary")!.textContent!, /PATH|退出码|原始失败原因/);
  assert.equal(attention.querySelectorAll("li button").length, 8);
  assert.match(attention.querySelector("ul")!.textContent!, /原始失败原因 7/);
});

test("运行中尚无事件时只显示等待状态", () => {
  const doc = render([entry("ask", "userMessage", { content: [{ type: "text", text: "开始" }] })], { running: true, runningStatus: "正在处理" });
  assert.match(doc.querySelector(".conversation__process-head")!.textContent!, /正在处理/);
  assert.match(doc.querySelector(".conversation__process")!.textContent!, /等待第一个事件/);
});

test("同轮追加消息按发送位置显示，过程保留真实运行状态", () => {
  const entries = [
    entry("ask", "userMessage", { content: [{ type: "text", text: "开始制作" }] }),
    entry("before", "commandExecution", { command: "读取资料", status: "completed" }),
    entry("follow-up", "userMessage", { content: [{ type: "text", text: "用刚提供的课件" }] }),
    entry("after", "commandExecution", { command: "生成图片", status: "inProgress" }),
    entry("answer", "agentMessage", { text: "正在按新要求处理" })
  ];
  for (const running of [true, false]) {
    const doc = render(entries, { running, afterTurn: () => <p data-after-turn>本轮成品</p> });
    assert.deepEqual([...doc.querySelectorAll("[data-entry-key]")].map(n => n.getAttribute("data-entry-key")), ["ask", "before", "follow-up", "after", "answer"]);
    assert.equal(doc.querySelector('[data-entry-key="follow-up"]')!.closest(".conversation__process"), null);
    const cards = doc.querySelectorAll(".conversation__process");
    assert.equal(cards.length, 2);
    assert.equal(cards[0].classList.contains("is-live"), false);
    assert.equal(cards[1].classList.contains("is-live"), running);
    assert.equal(cards[0].querySelector(".conversation__answer"), null);
    assert.ok(cards[1].querySelector('.conversation__answer [data-entry-key="answer"]'));
    assert.equal(doc.querySelectorAll("[data-after-turn]").length, 1);
  }
  const pending = render(entries.map(value => value.key === "before" ? { ...value, item: { ...value.item, status: "inProgress" } } : value), { running: true });
  assert.equal(pending.querySelectorAll('.conversation__process.is-live').length, 2, "追加时尚未结束的前一条工具仍显示运行状态");
});

test("检查只显示异常和显式定位的记录，保留完整时间与阻止原因", () => {
  const doc = render([
    entry("check-a", "hookRun", { status: "completed", startedAt: "2026-10-15T01:02:03Z", entries: [{ text: "重复正文" }] }),
    entry("reply", "agentMessage", { text: "结果" }),
    entry("check-other", "hookRun", { status: "failed" }, "turn-2"),
    entry("check-b", "hookRun", { status: "completed", entries: [{ text: "重复正文" }] }),
    entry("blocked", "hookRun", { status: "blocked", error: { message: "目标未授权" } })
  ], { focusedEntryKey: "check-a" });
  const groups = doc.querySelectorAll(".conversation__check-group");
  assert.equal(groups.length, 2);
  assert.match(groups[0].querySelector("summary")!.textContent!, /2 次.*已阻止 1 次/);
  assert.equal(groups[0].querySelector("details")!.hasAttribute("open"), false);
  assert.match(groups[0].querySelector(".conversation__check-reason")!.textContent!, /目标未授权/);
  assert.equal(groups[0].querySelectorAll("article").length, 2);
  assert.match(doc.querySelector('[data-entry-key="check-a"]')!.textContent!, /2026-10-15T01:02:03Z/);
  assert.equal(doc.querySelector('[data-turn-id="turn"]')!.lastElementChild, groups[0]);
});

test("多条通过检查不占正文或分页，原始输入记录保持",()=>{
  const checks=Array.from({length:34},(_,index)=>entry(`passed-${index}`,"hookRun",{status:"completed",entries:[{text:"已通过"}]}));
  const entries=[entry("answer","agentMessage",{text:"最终正文"}),...checks];
  const doc=render(entries,{initialCount:2});
  assert.equal(doc.querySelector(".conversation__check-group,.conversation__timeline-more"),null);
  assert.match(doc.querySelector('[data-entry-key="answer"]')!.textContent!,/最终正文/);assert.equal(doc.querySelector('[data-entry-key="passed-0"]'),null);
  assert.equal(entries.length,35);assert.equal(checks[0].item.status,"completed");
});

test("长回合分页仍显示本轮全部用户输入，早期过程按需加载", () => {
  const entries = [
    entry("older-user", "userMessage", { content: [{ type: "text", text: "上一轮输入" }] }, "older"),
    entry("ask", "userMessage", { content: [{ type: "text", text: "本轮制作要求" }] }),
    entry("early-command", "commandExecution", { command: "早期命令" }),
    entry("follow-up", "userMessage", { content: [{ type: "text", text: "补充要求" }] }),
    entry("last-command", "commandExecution", { command: "末尾命令" }),
    entry("answer", "agentMessage", { text: "最终正文" })
  ];
  const doc = render(entries, { initialCount: 2 });
  for (const key of ["ask", "follow-up"]) {
    const user = doc.querySelector(`[data-entry-key="${key}"]`)!;
    assert.ok(user, "已显示回合的用户输入不能被过程分页截掉");
    assert.equal(user.closest(".conversation__process"), null);
  }
  assert.equal(doc.querySelector('[data-entry-key="older-user"]'), null);
  assert.equal(doc.querySelector('[data-entry-key="early-command"]'), null);
  assert.match(doc.querySelector(".conversation__timeline-more")!.textContent!, /还有 2 条已加载/);
  assert.equal(entries.length, 6);
});

test("Markdown表格、任务、代码语言与复制按钮，HTML和协议边界保持", () => {
  const body = '# 标题\n\n> 引用\n\n- [x] 完成\n- [ ] 待办\n\n| 左 | 右 |\n| :--- | ---: |\n| 内容 | 10 |\n\n~~~ts\nconst value = "<script>";\n~~~\n\n<script>bad()</script>\n\n[危险](javascript:bad()) [文件](file:///tmp/a) [邮件](mailto:a@b.c) [来源](https://example.com)\n\n![远程](https://example.com/a.png)';
  const doc = render([entry("md", "agentMessage", { text: body })]);
  assert.equal(doc.querySelector("h1")?.textContent, "标题");
  assert.equal(doc.querySelectorAll('input[type="checkbox"]').length, 2);
  assert.equal(doc.querySelectorAll("th").length, 2);
  assert.equal(doc.querySelector("th:last-child")?.getAttribute("style"), "text-align:right");
  assert.equal(doc.querySelector(".conversation__code-toolbar span")?.textContent, "ts");
  assert.equal(doc.querySelector("[data-copy-code]")?.textContent, "复制代码");
  assert.equal(doc.querySelector("code")?.textContent, 'const value = "<script>";\n');
  assert.equal(doc.querySelector("script, img"), null);
  assert.deepEqual([...doc.querySelectorAll("a")].map(n => n.getAttribute("href")), ["https://example.com", "https://example.com/a.png"]);
  assert.equal(doc.querySelector("a")?.getAttribute("rel"), "noopener noreferrer");
});

test("本地文件链接仅显式回调可点击，路径与协议边界保留", () => {
  const body = '[本地](/workspace/My%20File.md) [Windows](C:/docs/report.md) [相对](docs/a.md) [上层](/workspace/%2e%2e/secret) [协议](file:///tmp/a) [网络](//example.com/a) [危险](javascript:alert) <button data-file-path="/tmp/evil" onclick="bad()">HTML</button>';
  const doc = render([entry("links", "agentMessage", { text: body })], { onFileLink: () => {} });
  assert.deepEqual([...doc.querySelectorAll("[data-file-path]")].map(n => n.getAttribute("data-file-path")), ["/workspace/My File.md", "C:/docs/report.md"]);
  assert.equal(doc.querySelector("[onclick], script, a[href^='file:']"), null);
  assert.equal(render([entry("links", "agentMessage", { text: body })]).querySelector("[data-file-path]"), null);
  assert.equal(render([entry("links", "agentMessage", { text: body })], { onFileLink: () => {}, readOnly: true }).querySelector("[data-file-path]"), null);
});

test("工具失败保留原因、退出码和原始命令输出；受控图片校验", () => {
  const doc = render([
    entry("fail", "commandExecution", { command: "run original", aggregatedOutput: "原始输出".repeat(300), status: "failed", exitCode: 7, error: { message: "无法读取文件" } }),
    entry("unsafe", "imageView", { mediaUrl: "javascript:bad()" }),
    entry("image", "imageView", { mediaUrl: "/api/conversations/thread/media/image-1" })
  ], { focusedEntryKey: "fail" });
  assert.match(doc.textContent ?? doc.querySelector("body")?.textContent ?? doc.toString(), /退出码 7/);
  assert.match(doc.toString(), /无法读取文件/);
  assert.equal(doc.querySelector('[data-entry-key="fail"] pre')?.textContent, "run original");
  const preview = render([entry("image", "imageView", { mediaUrl: "/api/conversations/thread/media/image-1" })], { focusedEntryKey: "image", readOnly: true, mediaThreadId: "other" });
  assert.equal(preview.querySelector("img"), null);
});

test("流式增量保留行身份和展开状态，复制完整输出与代码", async () => {
  const { window } = parseHTML("<html><body></body></html>");
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:" } });
  window.document.oninput = null;
  Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement, Event: window.Event, IS_REACT_ACT_ENVIRONMENT: true });
  const copied: string[] = [];
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { userAgent: "node", clipboard: { writeText: async (value: string) => { copied.push(value); } } } });
  const host = document.createElement("div");
  document.body.append(host);
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(host);
  const command = entry("live-cmd", "commandExecution", { command: "pwd", status: "running", aggregatedOutput: "开始" });
  const reply = entry("live-reply", "agentMessage", { text: "正在读取" });
  try {
    await act(async () => root.render(<ConversationTimeline entries={[reply, command]} onArtifact={() => {}} />));
    const row = host.querySelector('[data-entry-key="live-cmd"]');
    const toggle = row!.querySelector("button") as HTMLButtonElement;
    await act(async () => toggle.click());
    const fullOutput = "完整输出".repeat(500);
    await act(async () => root.render(<ConversationTimeline entries={[{ ...reply, item: { ...reply.item, text: "正在读取 **资料**" } }, { ...command, item: { ...command.item, status: "completed", aggregatedOutput: fullOutput } }]} onArtifact={() => {}} />));
    assert.equal(host.querySelector('[data-entry-key="live-cmd"]'), row);
    assert.equal(toggle.getAttribute("aria-expanded"), "true");
    const copy = row!.querySelectorAll<HTMLButtonElement>(".conversation__code-toolbar button")[1];
    await act(async () => copy.click());
    assert.equal(copied[0], fullOutput);
    assert.equal(host.querySelector(".conversation__prose strong")?.textContent, "资料");
    await act(async () => root.render(<ConversationTimeline entries={[entry("code", "agentMessage", { text: "~~~js\nhello();\n~~~" })]} onArtifact={() => {}} />));
    await act(async () => (host.querySelector("[data-copy-code]") as HTMLButtonElement).click());
    assert.equal(copied[1], "hello();\n");
    const json = JSON.stringify({ summary: "摘要", actual: "完整工具正文".repeat(300) });
    await act(async () => root.render(<ConversationTimeline entries={[entry("dynamic", "dynamicToolCall", { status: "completed", contentItems: [{ text: json }] })]} focusedEntryKey="dynamic" onArtifact={() => {}} />));
    await act(async () => (host.querySelector(".conversation__code-toolbar button") as HTMLButtonElement).click());
    assert.equal(copied[2], json);
    const opened: string[] = [];
    await act(async () => root.render(<ConversationTimeline entries={[entry("file", "agentMessage", { text: "[文稿](/workspace/report.md)" })]} onArtifact={() => {}} onFileLink={path => opened.push(path)} />));
    assert.deepEqual(opened, []);
    await act(async () => (host.querySelector("[data-file-path]") as HTMLButtonElement).click());
    assert.deepEqual(opened, ["/workspace/report.md"]);
    await act(async () => root.render(<ConversationTimeline entries={[entry("focused-check", "hookRun", { status: "completed", entries: [{ text: "定位检查原文" }] })]} focusedEntryKey="focused-check" onArtifact={() => {}} />));
    assert.equal((host.querySelector(".conversation__checks") as HTMLDetailsElement).open, true);
    assert.equal(host.querySelector('[data-entry-key="focused-check"] button')?.getAttribute("aria-expanded"), "true");
  } finally { await act(async () => root.unmount()); }
});

test('会话复制优先原生写入，拒绝时不上报成功或借网页绕过；浏览器独立复制',async context=>{
 const beforeWindow=Object.getOwnPropertyDescriptor(globalThis,'window'),beforeNavigator=Object.getOwnPropertyDescriptor(globalThis,'navigator');
 context.after(()=>{if(beforeWindow)Object.defineProperty(globalThis,'window',beforeWindow);else delete (globalThis as any).window;if(beforeNavigator)Object.defineProperty(globalThis,'navigator',beforeNavigator);else delete (globalThis as any).navigator;});
 const writes:string[]=[];let browser=0;const native={copyText:async(value:string)=>{writes.push(value);}};
 const win:any={location:new URL('http://127.0.0.1:48231'),tuyanDesktop:native};win.top=win;
 Object.defineProperty(globalThis,'window',{value:win,configurable:true});Object.defineProperty(globalThis,'navigator',{value:{clipboard:{writeText:async()=>{browser++;}}},configurable:true});
 await copyConversationText('完整路径与中文内容');assert.deepEqual(writes,['完整路径与中文内容']);assert.equal(browser,0);
 native.copyText=async()=>{throw Error('来源被拒绝');};await assert.rejects(copyConversationText('不可复制'),/来源被拒绝/);assert.equal(browser,0);
 delete win.tuyanDesktop;await copyConversationText('浏览器复制');assert.equal(browser,1);
});
