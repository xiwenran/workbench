import assert from "node:assert/strict";
import test from "node:test";
import { applyTimelineEvent, emptyLiveTimeline, retainLiveChecks, timelineEntries, timelineItemText } from "./conversation-timeline.js";

test("同一回合的实时最终回复补齐旧历史，已保存的最终回复仍优先", () => {
  const message = { id: "reply", type: "agentMessage", phase: "final_answer", text: "本轮结果" };
  const live = applyTimelineEvent(emptyLiveTimeline(), {
    method: "item/completed", params: { threadId: "thread", turnId: "turn", item: message }
  });
  const commentary = { ...message, phase: "commentary", text: "正在核对" };
  const emptyFinal = { ...message, text: " " };
  for (const item of [commentary, emptyFinal]) {
    const entries = timelineEntries([{ id: "turn", status: "completed", items: [item] }], live);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].item.phase, "final_answer");
    assert.equal(entries[0].item.text, "本轮结果");
  }
  const stored = { ...message, text: "已保存的结果" };
  assert.equal(timelineEntries([{ id: "turn", status: "completed", items: [stored] }], live)[0].item.text, "已保存的结果");
  assert.equal(timelineEntries([{ id: "other", status: "completed", items: [commentary] }], live)[0].item.text, "正在核对");
});

test("没有协作快照时也隐藏附加规则和范围建议，保留本人输入及工具原文", () => {
  const rule = '本轮任务规则发现（流程约定，非机械权限拦截）：本人输入来源=composerText，内部查询参数';
  const scope = '工作台可选范围建议（只整理，不创建或移交）：本人输入原文="完成了吗"。nonce=fixture';
  const content = [{type:'text',text:'完成了吗'},{type:'localImage',path:'/synthetic/ref.png'},... [rule,scope].map(text=>({type:'text',text}))];
  assert.equal(timelineItemText({type:'userMessage',content}), '完成了吗');
  for (const text of [rule,scope]) {
    assert.equal(timelineItemText({type:'userMessage',content:[{type:'text',text}]}), text);
    assert.equal(timelineItemText({type:'commandExecution',command:text}), text);
  }
  assert.equal(content.length,4);
});

test("原生把内部提示与本人输入拼在同一段时只显示本人输入", () => {
  const userText = "怎么样了";
  const digest = "ea2fa7ec6244af46f8ba7a8eb62697c89815c6e82e30ec3620c0d0f624a751b3";
  const rule = `本轮任务规则发现（流程约定，非机械权限拦截）：本人输入来源=composerText，SHA-256=${digest}。内部命令`;
  const pipeline = `Echo 管线只读入口（当前回合，新旧聊天共用）：本人输入 SHA-256=${digest}。内部管线`;
  const scope = `工作台可选范围建议（只整理，不创建或移交）：本人输入原文=${JSON.stringify(userText)}。根据本人原文语义判断内部范围`;
  for (const suffix of [rule + pipeline, pipeline, scope]) {
    for (const separator of ["", "\n\n"]) {
      const text = userText + separator + suffix;
      assert.equal(timelineItemText({ type: "userMessage", text }), userText);
      assert.equal(timelineItemText({ type: "userMessage", content: [text] }), userText);
      assert.equal(timelineItemText({ type: "userMessage", content: [{ type: "text", text }] }), userText);
      assert.equal(timelineItemText({ type: "commandExecution", command: text }), text);
    }
    assert.equal(timelineItemText({ type: "userMessage", text: suffix }), suffix);
  }
  const question = "能解释一下本轮任务规则发现（流程约定，非机械权限拦截）：这段是做什么的吗？";
  assert.equal(timelineItemText({ type: "userMessage", text: question }), question);
});

test("助手协议隐藏独立于协作快照，流式分段保持原记录并隐藏未闭合参数", () => {
  const protocol = '<workbench-collaboration>{"nonce":"fixture-nonce"}</workbench-collaboration>';
  assert.equal(timelineItemText({type:'agentMessage',text:`已整理。${protocol}\n后续正文。`}), '已整理。\n后续正文。');
  assert.equal(timelineItemText({type:'agentMessage',content:[{type:'text',text:`已整理。${protocol}`}]}),'已整理。');
  assert.equal(timelineItemText({type:'agentMessage',text:'已整理。<workbench-lark>{"nonce":"private"}</workbench-lark>'}),'已整理。');
  let live = emptyLiveTimeline(), raw='';
  for (const delta of ['已整理。', '<workbench-collab', 'oration>', '{"nonce":"fixture-nonce"}', '</workbench-collaboration>']) {
    raw+=delta;
    live=applyTimelineEvent(live,{method:'item/agentMessage/delta',params:{itemId:'answer',turnId:'turn',delta}});
    const item=timelineEntries([],live,'turn')[0].item;
    assert.equal(timelineItemText(item),'已整理。');
    assert.equal(item.text,raw);
  }
});

test("用户消息隐藏宿主追加的管线上下文，保留输入、附件和真实工具记录", () => {
  const context = `Echo 管线只读入口（当前回合，新旧聊天共用）：本人输入 SHA-256=${'a'.repeat(64)}。\npython bridge.py --bound-context '{"project":"/synthetic/project"}'`;
  const content = [{ type: 'text', text: '完成了吗' }, { type: 'localImage', path: '/synthetic/reference.png' }, { type: 'text', text: context }];
  const item = { type: 'userMessage', text: `完成了吗\n${context}`, content };
  assert.equal(timelineItemText(item), '完成了吗');
  assert.equal(content.length, 3, '保留原生记录');
  assert.equal(timelineItemText({ type: 'userMessage', content: [{ type: 'text', text: context }] }), context, '本人实际输入的同样文字保留');
  assert.equal(timelineItemText({ type: 'userMessage', content: [{ type: 'text', text: '原话' }, { type: 'text', text: 'Echo 管线只读入口的相关问题' }] }), '原话\nEcho 管线只读入口的相关问题');
  assert.equal(timelineItemText({ type: 'commandExecution', command: context }), context, '工具详情仍可核对');
  const turn = { id: 'turn', status: 'completed', items: [item, { id: 'steer', type: 'userMessage', content }] };
  assert.deepEqual(timelineEntries([turn], emptyLiveTimeline()).map(entry => timelineItemText(entry.item)), ['完成了吗', '完成了吗']);
  const live = applyTimelineEvent(emptyLiveTimeline(), { method: 'item/started', params: { turnId: 'turn', item: { id: 'live', type: 'userMessage', content } } });
  assert.equal(timelineItemText(timelineEntries([], live, 'turn')[0].item), '完成了吗');
});

test("宿主任务使用独立事件，刷新保留状态且更新已保存任务卡", () => {
  const item = { id: "tuyan-host:task", type: "hostTask", name: "核对", agentThreadId: "child", status: "running" };
  const stored = [{ id: "turn", status: "completed", items: [item] }];
  const live = applyTimelineEvent(emptyLiveTimeline(), { method: "conversation/hostTaskUpdated", params: { threadId: "parent", turnId: "turn", item: { ...item, status: "completed" } }, eventId: "host:1", sequence: 1 });
  assert.equal(timelineEntries(stored, live)[0]!.item.status, "completed");
  assert.equal(retainLiveChecks(live, "host", 1).items[item.id].status, "completed");
  assert.equal(timelineItemText(item), "核对\nchild");
});

test("native hook run frames merge terminal results, replay, thread identity and null turns", () => {
  // Native 0.160.0 synthetic notification shape; only fixture paths and ids normalized.
  const run = { id: "pre-tool-use:fixture:exec", eventName: "preToolUse", handlerType: "command", executionMode: "sync",
    scope: "turn", sourcePath: "/workspace/fixture/.codex/hooks.json", source: "project", displayOrder: 0,
    status: "running", statusMessage: null, startedAt: 1791338923, completedAt: null, durationMs: null, entries: [] };
  const started = { method: "hook/started", params: { threadId: "thread-a", turnId: "turn-a", run }, eventId: "service:1", sequence: 1 };
  const completed = { method: "hook/completed", params: { ...started.params, run: { ...run, status: "blocked",
    completedAt: 1791338923, durationMs: 258, entries: [{ kind: "feedback", text: "原始原因：脱敏扫描未通过" }] } }, eventId: "service:2", sequence: 2 };
  let state = applyTimelineEvent(emptyLiveTimeline(), started);
  assert.equal(state.items[state.order[0]].status, "running");
  state = applyTimelineEvent(state, completed);
  assert.equal(state.items[state.order[0]].status, "blocked");
  assert.match(timelineItemText(state.items[state.order[0]]), /原始原因：脱敏扫描未通过/);
  assert.match(timelineItemText(state.items[state.order[0]]), /反馈\n原始原因：脱敏扫描未通过/);
  assert.match(timelineItemText(state.items[state.order[0]]), /来源：项目/);
  assert.match(timelineItemText(state.items[state.order[0]]), /范围：本轮/);
  assert.equal(timelineItemText({ type: "hookRun", source: "unknownSource", scope: "unknownScope", entries: [{ kind: "unknownKind", text: "原文feedback project turn" }] }),
    "unknownKind\n原文feedback project turn\n\n来源：unknownSource\n\n范围：unknownScope");
  assert.equal(applyTimelineEvent(state, completed), state);
  state = applyTimelineEvent(state, { ...started, eventId: "service:3", sequence: 3 });
  assert.equal(state.items[state.order[0]].status, "blocked");
  assert.equal(state.order.length, 2);
  assert.equal(state.items[state.order[1]].hookAssociation, "unmatchedStart");
  state = applyTimelineEvent(state, { ...completed, eventId: "service:4", sequence: 4,
    params: { threadId: "thread-b", turnId: null, run: { ...completed.params.run, scope: "thread", status: "failed" } } });
  assert.equal(state.order.length, 3);
  const threadCheck = timelineEntries([], state, "historical-turn")[2];
  assert.equal(threadCheck.turnId, "");
  assert.equal(threadCheck.item.turnId, null);
  assert.equal(threadCheck.item.status, "failed");
  const retained = retainLiveChecks(state, "service", 4);
  assert.deepEqual(retained.order, state.order);
  assert.equal(applyTimelineEvent(retained, completed), retained);
  const outOfOrder = applyTimelineEvent(applyTimelineEvent(emptyLiveTimeline(), completed), { ...started, eventId: "service:3", sequence: 3 });
  assert.equal(outOfOrder.items[outOfOrder.order[0]].status, "blocked");
  const safe = applyTimelineEvent(emptyLiveTimeline(), { ...completed, params: { ...started.params,
    run: { ...run, status: "completed", entries: [], completedAt: 1791338923, durationMs: 171 } } });
  assert.equal(safe.items[safe.order[0]].status, "completed");
  const newEpoch = applyTimelineEvent(state, { ...started, eventId: "restart:1", sequence: 1 });
  assert.equal(newEpoch.items[newEpoch.order[0]].status, "blocked");
  assert.equal(newEpoch.order.length, 4);
  assert.equal(timelineItemText({ type: "hookPrompt", fragments: [{ hookRunId: "source-run", text: "原生历史提示" }] }), "原生历史提示");
});

test("reused handler ids preserve every sequential same-second instance and different turns", () => {
  let state = emptyLiveTimeline();
  let sequence = 0;
  const run = { id: "handler", startedAt: 123, status: "running", entries: [] };
  for (const turnId of ["turn-1", "turn-2"]) {
    for (let instance = 0; instance < 3; instance += 1) {
      for (const method of ["hook/started", "hook/completed"]) {
        sequence += 1;
        state = applyTimelineEvent(state, { method, eventId: `service:${sequence}`, sequence,
          params: { threadId: "thread", turnId, run: { ...run, status: method === "hook/completed" ? "completed" : "running" } } });
      }
    }
  }
  assert.equal(state.order.length, 6);
  assert.ok(state.order.every((id) => state.completed[id] && state.items[id].hookAssociation === "matched"));
  assert.equal(state.order.filter((id) => state.items[id].turnId === "turn-1").length, 3);
  const oldId = state.order[0];
  const late = applyTimelineEvent(state, { method: "hook/started", params: { threadId: "thread", turnId: "turn-1", run } });
  assert.equal(late.items[oldId].status, "completed");
  assert.equal(late.order.length, 7);
  assert.match(timelineItemText(late.items[late.order[6]]), /未关联/);
});

test("ambiguous concurrent starts and missing starts retain standalone terminal frames", () => {
  const params = { threadId: "thread", turnId: null, run: { id: "handler", startedAt: 123, status: "running" } };
  let state = applyTimelineEvent(emptyLiveTimeline(), { method: "hook/started", params });
  state = applyTimelineEvent(state, { method: "hook/started", params });
  const done = { method: "hook/completed", params: { ...params, run: { ...params.run, status: "blocked", entries: [{ text: "原始阻断" }] } } };
  state = applyTimelineEvent(state, done);
  assert.equal(state.order.length, 3);
  assert.ok(state.order.slice(0, 2).every((id) => !state.completed[id]));
  assert.match(timelineItemText(state.items[state.order[2]]), /未关联[\s\S]*原始阻断/);
  const missing = applyTimelineEvent(emptyLiveTimeline(), done);
  assert.equal(missing.items[missing.order[0]].hookAssociation, "unmatchedCompletion");
});

test("replayed deltas are ignored and a completed item cannot be overwritten", () => {
  const started = { method: "item/started", params: { item: { id: "a", type: "agentMessage" } }, eventId: "1", sequence: 1 };
  const delta = { method: "item/agentMessage/delta", params: { itemId: "a", delta: "你好" }, eventId: "2", sequence: 2 };
  const completed = { method: "item/completed", params: { item: { id: "a", type: "agentMessage", text: "你好，完成" } }, eventId: "3", sequence: 3 };
  let state = applyTimelineEvent(emptyLiveTimeline(), started);
  state = applyTimelineEvent(state, delta);
  state = applyTimelineEvent(state, delta);
  assert.equal(state.items.a.text, "你好");
  state = applyTimelineEvent(state, completed);
  state = applyTimelineEvent(state, { method: "item/agentMessage/delta", params: { itemId: "a", delta: "旧片段" }, eventId: "4", sequence: 4 } as Parameters<typeof applyTimelineEvent>[1]);
  assert.equal(state.items.a.text, "你好，完成");
  assert.equal(state.order.length, 1);
});

test("retained hook window stays bounded without evicting normal timeline items", () => {
  let state = applyTimelineEvent(emptyLiveTimeline(), { method: "item/started", params: { item: { id: "message", type: "agentMessage", text: "保留正文" } } });
  for (let i = 0; i < 102; i += 1) state = applyTimelineEvent(state, { method: "hook/completed",
    params: { threadId: "thread", turnId: null, run: { id: `run-${i}`, status: "completed", scope: "thread" } } });
  assert.equal(state.order.length, 101);
  assert.equal(state.items.message.text, "保留正文");
  assert.equal(state.order.some((id) => state.items[id].hookRunId === "run-0"), false);
  assert.equal(state.order.some((id) => state.items[id].hookRunId === "run-101"), true);
  assert.equal(Object.keys(state.completed).length, 100);
  const retained = retainLiveChecks(state, "service", 102);
  assert.equal(retained.order.length, 100);
  assert.equal(retained.items.message, undefined);
});

test("stored item replaces its live copy in timeline", () => {
  const live = applyTimelineEvent(emptyLiveTimeline(), { method: "item/started", params: { item: { id: "a", type: "commandExecution", command: "pwd" } } });
  const entries = timelineEntries([{ id: "turn-1", status: "completed", items: [{ id: "a", type: "commandExecution", command: "pwd", status: "completed" }] }], live);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].live, undefined);
});

test("turn plan and diff updates remain separate visible entries", () => {
  let state = applyTimelineEvent(emptyLiveTimeline(), { method: "turn/plan/updated", params: {
    turnId: "turn-2", plan: [{ step: "检查文件", status: "inProgress" }]
  } });
  state = applyTimelineEvent(state, { method: "turn/diff/updated", params: { turnId: "turn-2", diff: "+内容" } });
  const entries = timelineEntries([], state);
  assert.deepEqual(entries.map((entry) => entry.item.type), ["turnPlan", "turnDiff"]);
  assert.ok(entries.every((entry) => entry.turnId === "turn-2"));
});

test("new service epoch accepts a restarted lower sequence", () => {
  const old = applyTimelineEvent(emptyLiveTimeline(), { method: "item/agentMessage/delta", params: { itemId: "a", delta: "旧" }, eventId: "old:9", sequence: 9 });
  const next = applyTimelineEvent(old, { method: "item/agentMessage/delta", params: { itemId: "b", delta: "新" }, eventId: "new:1", sequence: 1 });
  assert.equal(next.items.b.text, "新");
  assert.equal(next.items.a, undefined);
});

test("live command output retains a bounded tail and records omission", () => {
  const state = applyTimelineEvent(emptyLiveTimeline(), { method: "item/commandExecution/outputDelta", params: {
    itemId: "cmd", delta: "x".repeat(70_000)
  } });
  assert.equal((state.items.cmd.aggregatedOutput as string).length, 65_536);
  assert.equal(state.items.cmd.outputOmittedChars, 4_464);
});

test("MCP public result and collaboration states are readable; reasoning stays summary only", () => {
  const mcp = { type: "mcpToolCall", result: { content: [{ type: "text", text: "已返回" }], structuredContent: { count: 2 } } };
  assert.match(timelineItemText(mcp), /已返回/);
  assert.match(timelineItemText(mcp), /"count": 2/);
  assert.match(timelineItemText({ type: "collabAgentToolCall", agentsStates: { worker: { status: "running" } } }), /running/);
  assert.equal(timelineItemText({ type: "reasoning", text: "隐藏原始思考", summaryText: "公开摘要" }), "公开摘要");
  assert.equal(timelineItemText({ type: "reasoning", text: "隐藏原始思考" }), "");
  assert.match(timelineItemText({ type: "imageGeneration", failure: { message: "生成失败" } }), /生成失败/);
});
test("原生回放的压缩记录保留已完成状态，即使后续会话中断", () => {
  const turns = [{ id: "old", status: "interrupted", items: [{ id: "item-84", type: "contextCompaction" }] }];
  const [saved] = timelineEntries(turns, emptyLiveTimeline());
  assert.equal(saved?.item.status, "completed");
});
