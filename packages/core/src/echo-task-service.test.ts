import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import test from "node:test";
import { EchoTaskService } from "./echo-task-service.js";
import type { CodexConversationClient } from "./codex-conversation-client.js";
import type { ConversationLink, CodexThread } from "./conversation-types.js";

async function fixture(provider: 'openai' | 'deepseek' = 'openai') {
  const selectedModel = provider === 'deepseek' ? 'deepseek-flash' : 'gpt-6.1-sol', selectedEffort = provider === 'deepseek' ? 'high' : 'medium';
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-host-task-")));
  const home = path.join(root, "managed"); const cwd = path.join(root, "work");
  await fs.mkdir(path.join(home, "sessions"), { recursive: true }); await fs.mkdir(cwd);
  const links: ConversationLink[] = [{ threadId: "parent", provider, cwd, createdAt: "now" }];
  const threads = new Map<string, CodexThread>();
  const log = async (id: string, turn: string, policy = "workspace-write", model = selectedModel, effort = selectedEffort) => {
    const file = path.join(home, "sessions", `rollout-${id}.jsonl`);
    await fs.writeFile(file, [{ type: "session_meta", payload: { id, model_provider: provider } }, { type: "turn_context", payload: { turn_id: turn, cwd, sandbox_policy: { type: policy }, model, effort } }].map((row) => JSON.stringify(row)).join("\n") + "\n");
    threads.set(id, { id, cwd, modelProvider: provider, path: file, environments: [{ environmentId: "local", cwd, runtimeWorkspaceRoots: [cwd] }], turns: [] });
  };
  await log("parent", "parent-turn");
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  let broad = false; let wrongModel = false; let externalTool = false; let turnStatus = "completed";
  class Client extends EventEmitter {
    async request<T>(method: string, params: Record<string, unknown>): Promise<T> {
      calls.push({ method, params });
      if (method === "thread/read") return { thread: threads.get(String(params.threadId)) } as T;
      if (method === "mcpServerStatus/list") return { data: externalTool && params.threadId === "child" ? [{ tools: { forbidden: {} } }] : [], nextCursor: null } as T;
      if (method === "thread/start") {
        await log("child", "child-turn");
        const config = params.config as { permissions?: Record<string, { filesystem: Record<string, string> }> };
        const profile = config.permissions ? Object.values(config.permissions)[0] : undefined;
        return { thread: threads.get("child"), model: wrongModel ? "other" : selectedModel, reasoningEffort: selectedEffort, approvalPolicy: "never",
          activePermissionProfile: { id: params.permissions, extends: ":read-only" }, sandbox: profile ? { type: "workspaceWrite", writableRoots: broad ? [cwd] : Object.keys(profile.filesystem), networkAccess: false, excludeTmpdirEnvVar: true, excludeSlashTmp: true } : { type: "readOnly", networkAccess: false } } as T;
      }
      if (method === "turn/start") return { turn: { id: "child-turn" } } as T;
      if (method === "thread/turns/list") return { data: [{ id: "child-turn", status: turnStatus, items: [{ type: "agentMessage", phase: "commentary", text: "过程正文" }, { type: "agentMessage", phase: "final_answer", text: "真实结果" }, { type: "reasoning", text: "PRIVATE" }] }] } as T;
      if (method === "turn/interrupt") { turnStatus = "interrupted"; return {} as T; }
      throw new Error(method);
    }
  }
  const client = new Client();
  let parentValid = true;
  const service = new EchoTaskService({ home, client: client as unknown as CodexConversationClient,
    parent: async () => { if (!parentValid) throw new Error("父回合失效"); return links[0]!; },
    links: async () => structuredClone(links), save: async (link) => { const index = links.findIndex((entry) => entry.threadId === link.threadId); if (index < 0) links.push(structuredClone(link)); else links[index] = structuredClone(link); },
    instructions: async () => ({ instructions: "固定规则", config: {} }), execution: async () => ({ model: selectedModel, effort: selectedEffort, provider }), publish: () => {}
  });
  const spawn = (files: string[] = [], id = "call") => service.spawn("parent", "parent-turn", id, "nonce", { name: "测试", message: "只完成合同", writableFiles: files });
  return { root, home, cwd, links, log, calls, service, spawn, invalidate: () => { parentValid = false; }, broaden: () => { broad = true; }, wrongModel: () => { wrongModel = true; }, external: () => { externalTool = true; }, running: () => { turnStatus = "inProgress"; } };
}

test("宿主默认只读，准确回读子回合与真实模型；不输出过程或隐藏推理", async () => {
  const f = await fixture(); const task = await f.spawn();
  const result = await f.service.read("parent", task.id);
  assert.equal(result.task.status, "completed"); assert.equal(result.result, "真实结果");
  assert.deepEqual(result.task.execution, { model: "gpt-6.1-sol", effort: "medium", evidence: "turn_context" });
  const start = f.calls.find((call) => call.method === "thread/start")!.params;
  assert.equal(start.permissions, ":read-only"); assert.equal(start.approvalPolicy, "never"); assert.deepEqual(start.dynamicTools, []);
  assert.equal((start.config as Record<string, unknown>)["features.multi_agent"], false);
  await assert.rejects(f.service.read("other-parent", task.id), /不属于/);
});
test('DeepSeek 子任务继承服务和实际模型并保留只读、禁再次派发权限', async () => {
  const f = await fixture('deepseek'), task = await f.spawn();
  const result = await f.service.read('parent', task.id);
  assert.equal(result.task.provider, 'deepseek'); assert.equal(result.task.status, 'completed');
  assert.deepEqual(result.task.execution, { model: 'deepseek-flash', effort: 'high', evidence: 'turn_context' });
  const start = f.calls.find(call => call.method === 'thread/start')!.params;
  assert.equal(start.modelProvider, 'deepseek'); assert.equal(start.allowProviderModelFallback, false);
  assert.equal(start.permissions, ':read-only'); assert.equal(start.approvalPolicy, 'never'); assert.deepEqual(start.dynamicTools, []);
  assert.match(String(start.developerInstructions), /deepseek-flash/); assert.doesNotMatch(String(start.developerInstructions), /目标档位：Sol/);
});

test("写入收窄到指定文件，父只读及保护路径拒绝，目录权限扩大拒绝实际启动", async () => {
  const f = await fixture(); const file = path.join(f.cwd, "allowed.txt"); await fs.writeFile(file, "old");
  await f.spawn([file]); const start = f.calls.find((call) => call.method === "thread/start")!.params;
  assert.deepEqual(Object.values((start.config as { permissions: Record<string, { filesystem: unknown }> }).permissions)[0]!.filesystem, { [file]: "write" });
  const readonly = await fixture(); await readonly.log("parent", "parent-turn", "read-only");
  await assert.rejects(readonly.spawn([path.join(readonly.cwd, "file.txt")]), /父会话没有/); assert.equal(readonly.calls.some((call) => call.method === "thread/start"), false);
  const protectedCase = await fixture(); await assert.rejects(protectedCase.spawn([path.join(protectedCase.cwd, ".env")]), /保护路径/);
  const broad = await fixture(); broad.broaden(); await assert.rejects(broad.spawn([path.join(broad.cwd, "new.txt")]), /单文件权限/);
  assert.equal(broad.calls.some((call) => call.method === "turn/start"), false); assert.equal(broad.links[1]!.hostTask!.status, "errored");
});

test("同调用只建一次，父回合失效、执行末端、外部工具和模型变化均拒绝", async () => {
  const f = await fixture(); const [a, b] = await Promise.all([f.spawn(), f.spawn()]); assert.equal(a.id, b.id);
  assert.equal(f.calls.filter((call) => call.method === "thread/start").length, 1);
  const invalid = await fixture(); invalid.invalidate(); await assert.rejects(invalid.spawn(), /父回合失效/);
  const endpoint = await fixture(); endpoint.links[0]!.hostTask = a; await assert.rejects(endpoint.spawn(), /执行末端/);
  const external = await fixture(); external.external(); await assert.rejects(external.spawn(), /外部工具/); assert.equal(external.calls.some((call) => call.method === "turn/start"), false);
  const model = await fixture(); model.wrongModel(); await assert.rejects(model.spawn(), /实际模型/); assert.equal(model.calls.some((call) => call.method === "turn/start"), false);
});

test("真实执行身份变化不算成功，停止只中断准确回合，失败结果保留原状态", async () => {
  const f = await fixture(); const task = await f.spawn();
  await f.log("child", "child-turn", "read-only", "different");
  await assert.rejects(f.service.read("parent", task.id), /真实 turn_context/);
  const stop = await fixture(); stop.running(); const active = await stop.spawn();
  const result = await stop.service.stop("parent", active.id); assert.equal(result.task.status, "interrupted");
  assert.deepEqual(stop.calls.find((call) => call.method === "turn/interrupt")!.params, { threadId: "child", turnId: "child-turn" });
});
