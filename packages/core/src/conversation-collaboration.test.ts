import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ConversationService, type ConversationServiceOptions } from "./conversation-service.js";
import { CODEX_ENGINE_VERSION } from "./codex-engine-version.js";
import { collaborationHash, collaborationConsentPayload, ConversationCollaborationStore } from "./conversation-collaboration-store.js";
import { CodexRpcError } from "./codex-conversation-client.js";
import type { CodexConversationClient } from "./codex-conversation-client.js";
import type { CodexThread, CodexTurn, CollaborationTask, CollaborationContract, CollaborationConfirmInput } from "./conversation-types.js";

async function fixture(projectRegistered = false, inheritedMcp = false) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(process.env.COLLAB_TEST_ROOT ?? os.tmpdir(), "collaboration-")));
  const home = path.join(root, "managed"), cwd = path.join(root, "project");
  await fs.mkdir(path.join(home, "sessions"), { recursive: true }); await fs.mkdir(cwd);
  const turns = new Map<string, CodexTurn[]>(), threads = new Map<string, CodexThread>(), sessions = new Map<string, Record<string, unknown>>();
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const responses: { requestId: string; result: Record<string, unknown> }[] = [];
  let sequence = 0, failCreate = false, failSteer = false, failSteerBefore = false, failStart = false, failStop = false, answerCount = 0;
  const mcpNames = ["inherited", 'server.with."quote"\\slash'];
  const mcpDisabled = new Map<string, boolean>();
  let forceMcpResidual: "start" | "resume" | undefined;
  const rememberMcp = (id: string, params: Record<string, unknown>, phase: "start" | "resume") => {
    const config = params.config as Record<string, unknown> | undefined;
    mcpDisabled.set(id, forceMcpResidual !== phase && mcpNames.every(name => config?.[`mcp_servers.${JSON.stringify(name)}.enabled`] === false));
  };
  let nativeGate: { entered: () => void; wait: Promise<void> } | undefined;
  const log = async (id: string, turn: string, readonly = true) => {
    const file = path.join(home, "sessions", `${id}.jsonl`);
    const session = sessions.get(id) as { sandbox?: { writableRoots?: string[] } } | undefined;
    const sandbox = session?.sandbox?.writableRoots?.length || !readonly ? { type: "workspace-write", network_access: false, writable_roots: session?.sandbox?.writableRoots ?? [cwd], exclude_tmpdir_env_var: true, exclude_slash_tmp: true } : { type: "read-only" };
    await fs.writeFile(file, [{ type: "session_meta", payload: { id } }, { type: "turn_context", payload: { turn_id: turn, cwd, model: "gpt-6.2-sol", effort: "medium", approval_policy: "never", sandbox_policy: sandbox } }].map(r => JSON.stringify(r)).join("\n"));
    const t = threads.get(id)!; t.path = file;
  };
  class Client extends EventEmitter {
    connectionNonce: string | undefined = "connection-one";
    runtime = { version: CODEX_ENGINE_VERSION };
    async request<T>(method: string, params: Record<string, unknown>): Promise<T> {
      calls.push({ method, params }); const id = String(params.threadId);
      if (method === "config/read") return { config: inheritedMcp ? { mcp_servers: Object.fromEntries(mcpNames.map(name => [name, { enabled: true }])) } : {} } as T;
      if (method === "thread/read") { const t = threads.get(id); if (!t) throw new Error("线程不存在"); return { thread: { ...t, turns: params.includeTurns ? turns.get(id) : undefined } } as T; }
      if (method === "thread/turns/list") return { data: [...(turns.get(id) ?? [])].reverse(), nextCursor: null } as T;
      if (method === "mcpServerStatus/list") return { data: inheritedMcp && id !== "parent" && !mcpDisabled.get(id) ? [{ tools: { inherited_tool: {} } }] : [], nextCursor: null } as T;
      if (nativeGate && (method === "thread/start" || method === "turn/start")) {
        const gate = nativeGate; nativeGate = undefined; gate.entered(); await gate.wait;
      }
      if (method === "thread/start") {
        const child = `child-${++sequence}`, thread: CodexThread = { id: child, cwd, status: { type: "idle" }, environments: params.environments, modelProvider: "openai" };
        threads.set(child, thread); turns.set(child, []);
        const config = params.config as { permissions?: Record<string, { filesystem: Record<string, unknown> }> };
        const files = config.permissions ? Object.keys(Object.values(config.permissions)[0]!.filesystem) : [];
        const session = { thread, model: "gpt-6.2-sol", reasoningEffort: "medium", approvalPolicy: "never", activePermissionProfile: { id: params.permissions, extends: ":read-only" },
          sandbox: files.length ? { type: "workspaceWrite", networkAccess: false, writableRoots: files, excludeTmpdirEnvVar: true, excludeSlashTmp: true } : { type: "readOnly", networkAccess: false } };
        rememberMcp(child, params, "start");
        sessions.set(child, session);
        if (failCreate) throw new Error("创建响应丢失"); return session as T;
      }
      if (method === "thread/resume") { rememberMcp(id, params, "resume"); return sessions.get(id) as T; }
      if (method === "turn/start") {
        const turnId = `turn-${++sequence}`; const input = params.input as { text: string }[];
        turns.get(id)!.push({ id: turnId, status: "inProgress", items: [{ id: `user-${sequence}`, type: "userMessage", content: input.map(i => ({ type: "text", text: i.text })) }] });
        threads.get(id)!.status = { type: "active" }; await log(id, turnId);
        if (failStart) throw new Error("续做响应丢失");
        return { turn: { id: turnId } } as T;
      }
      if (method === "turn/steer") {
        if (failSteerBefore) throw new Error("投递前失败");
        const turn = turns.get(id)!.at(-1)!;
        turn.items!.push({ id: `steer-${++sequence}`, type: "userMessage", content: params.input });
        if (failSteer) throw new Error("补充响应丢失"); return { turnId: turn.id } as T;
      }
      if (method === "turn/interrupt") {
        const t = turns.get(id)!.at(-1)!; assert.equal(t.id, params.turnId); t.status = "interrupted"; threads.get(id)!.status = { type: "idle" };
        if (failStop) throw new Error("停止响应丢失"); return {} as T;
      }
      throw new Error(`未实现 ${method}`);
    }
    respondApproval(threadId: string, requestId: string, _answer: unknown, nonce: string) { assert.equal(nonce, this.connectionNonce); answerCount++; }
    respond(_threadId: string, requestId: string, result: Record<string, unknown>) { responses.push({ requestId, result }); }
  }
  const client = new Client();
  threads.set("parent", { id: "parent", cwd, status: { type: "idle" }, environments: [{ environmentId: "local", cwd }] });
  turns.set("parent", [{ id: "parent-turn", status: "completed", items: [{ id: "parent-user", type: "userMessage", content: [{ type: "text", text: "交给新会话处理" }] }] }]);
  sessions.set("parent", { thread: threads.get("parent"), model: "gpt-6.2-sol", reasoningEffort: "medium", approvalPolicy: "never", sandbox: { type: "workspaceWrite", networkAccess: false, writableRoots: [cwd] } });
  await log("parent", "parent-turn", false);
  await fs.writeFile(path.join(root, "codex-managed-conversation-links.json"), JSON.stringify([{ threadId: "parent", cwd, ...(projectRegistered ? { projectId: "registered-project" } : {}), createdAt: "now", echo: { fake: true } }]));
  const keys = generateKeyPairSync("ed25519");
  const options: ConversationServiceOptions = { namespace: "codex-managed", managedCodexHome: home, ownsClient: false,
    collaborationPublicKey: keys.publicKey.export({ type: "spki", format: "pem" }).toString(),
    getExecutionConfig: async () => ({ model: "gpt-6.2-sol", effort: "medium" }),
    echoRulePackages: { instructionsForNew: async () => ({developerInstructions:"固定规则",binding:{fake:true}}), instructionsForBinding: async () => ({ developerInstructions: "固定规则" }) } as unknown as ConversationServiceOptions["echoRulePackages"] };
  const make = () => new ConversationService(root, client as unknown as CodexConversationClient, projectRegistered ? { getProject: async () => ({ id: "registered-project", path: cwd }) } as unknown as ConstructorParameters<typeof ConversationService>[2] : undefined, options);
  const service = make();
  const signInput = (threadId: string, input: CollaborationConfirmInput): CollaborationConfirmInput => {
    const expiresAt = Date.now() + 120000;
    return { ...input, consent: { expiresAt, signature: sign(null, collaborationConsentPayload(threadId, input, expiresAt), keys.privateKey).toString("base64") } };
  };
  const signedInputs = new Map<string, CollaborationConfirmInput>();
  const confirm = (threadId: string, input: CollaborationConfirmInput) => {
    const key = JSON.stringify([threadId, input]);
    if (!signedInputs.has(key)) signedInputs.set(key, signInput(threadId, input));
    return service.confirmCollaboration(threadId, signedInputs.get(key)!) as Promise<CollaborationTask>;
  };
  const contract: CollaborationContract = { name: "独立任务", goal: "读取并报告", references: [], writableFiles: [], completionCriteria: ["给出实际结果"], resultLocations: [] };
  const prepare = (operationId = "prepare-one") => service.prepareCollaboration("parent", { operationId, contract });
  const create = async () => { const p = await prepare(); return confirm("parent", { operationId: "confirm-one", previewId: p.previewId, expectedContractHash: p.contractHash, confirmed: true }); };
  const finish = (id: string) => { const t = turns.get(id)!.at(-1)!; t.status = "completed"; t.items!.push({ id: "final", type: "agentMessage", phase: "final_answer", text: "实际结果" }); threads.get(id)!.status = { type: "idle" }; };
  const question = (id: string) => client.emit("event", { method: "item/tool/requestUserInput", params: { threadId: id, turnId: turns.get(id)!.at(-1)!.id, questions: [{ id: "choice", options: [{ label: "继续" }] }] }, requestId: "question-native", connectionNonce: client.connectionNonce });
  const completeTurn = (id: string) => {
    const t = turns.get(id)!.at(-1)!; t.status = "completed"; threads.get(id)!.status = { type: "idle" };
    client.emit("event", { method: "turn/completed", connectionNonce: client.connectionNonce, params: { threadId: id, turn: { id: t.id, status: "completed" } } });
  };
  const callTool = async (threadId: string, turnId: string, tool: string, args: Record<string, unknown>) => {
    const requestId = `host-tool-${++sequence}`;
    client.emit("event", { method: "item/tool/call", requestId, connectionNonce: client.connectionNonce, params: { threadId, turnId, callId: requestId, tool, arguments: args } });
    for (let n = 0; n < 1000; n++) {
      const response = responses.find(item => item.requestId === requestId);
      if (response) return response.result;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.fail(`${tool} 未在 5 秒内返回`);
  };
  const toolResult = (result: Record<string, unknown>) => {
    assert.equal(result.success, true, JSON.stringify(result));
    return JSON.parse((result.contentItems as { text: string }[])[0]!.text);
  };
  const spawnHost = async (threadId = "parent") => {
    const started = await service.startTurn(threadId, { text: "派发宿主子任务" });
    const result = toolResult(await callTool(threadId, started.turnId, "tuyan_spawn_task", { name: "原任务", message: "只读核对原编号", writableFiles: [] }));
    completeTurn(threadId);
    return result as { id: string; parentThreadId: string; parentTurnId: string; requestId: string; turnId?: string; cwd: string };
  };
  return { root, cwd, service, client, calls, make, mcpNames, enableInheritedMcp: () => { inheritedMcp = true; for (const id of threads.keys()) mcpDisabled.set(id, true); }, forceMcpResidual: (phase: "start" | "resume") => { forceMcpResidual = phase; }, contract, prepare, create, confirm, signInput, finish, question, turns, threads, sessions, log, completeTurn, callTool, toolResult, spawnHost, responses,
    holdNative: () => {
      let entered!: () => void, release!: () => void;
      const started = new Promise<void>(resolve => { entered = resolve; });
      const wait = new Promise<void>(resolve => { release = resolve; });
      nativeGate = { entered, wait }; return { started, release };
    },
    failSteerBefore: () => { failSteerBefore = true; }, failStart: () => { failStart = true; },
    failStop: () => { failStop = true; }, failCreate: () => { failCreate = true; }, failSteer: () => { failSteer = true; }, answerCount: () => answerCount };
}

test("成果实际服务绑定主控、核对轮次和项目，重复保存只登记一份来源成品", async () => {
  const f = await fixture(true), t = await f.create(); f.finish(t.executorThreadId!);
  const ended = (await f.service.readCollaboration("parent")).tasks[0]!;
  const accepted = await f.service.verifyCollaboration("parent", t.taskId, { operationId: "outcome-review", expectedRevision: ended.revision, accepted: true, evidenceRefs: [path.join(f.cwd, "result.md")] });
  await fs.writeFile(path.join(f.cwd, "result.md"), "实际结果");
  const notes = { summary: "已制作并核对", solved: "", lessons: "", limitations: "未上传" };
  await assert.rejects(f.service.prepareCollaborationOutcome(t.executorThreadId!, t.taskId, { operationId: "not-controller", expectedRevision: accepted.revision, notes }), /独立协作入口/);
  const p = await f.service.prepareCollaborationOutcome("parent", t.taskId, { operationId: "prepare-outcome", expectedRevision: accepted.revision, notes });
  assert.equal(p.outcome.reviewTimeVerified, true); assert.equal(p.outcome.projectId, "registered-project");
  const input = { expectedRevision: accepted.revision, outcomeId: p.outcome.id, expectedHash: p.outcome.contentSha256, confirmed: true as const };
  await assert.rejects(f.service.saveCollaborationOutcome("parent", t.taskId, { ...input, expectedHash: "forged" }), /成果预览/);
  const [a, b] = await Promise.all([f.service.saveCollaborationOutcome("parent", t.taskId, input), f.service.saveCollaborationOutcome("parent", t.taskId, input)]);
  assert.equal(a.contentId, b.contentId); assert.equal((await f.service.listCollaborationOutcomes("parent")).length, 1);
  const links = JSON.parse(await fs.readFile(path.join(f.root, "codex-managed-conversation-links.json"), "utf8"));
  assert.deepEqual(links.find((link: { threadId: string }) => link.threadId === "parent").artifactPaths, [a.savedPath]);
  await f.service.dispose();
});

test("HTTP 批准与伪造、过期和跨范围凭证都不能创建", async () => {
  const f = await fixture(), p = await f.prepare();
  const input: CollaborationConfirmInput = { operationId: "unsigned", previewId: p.previewId, expectedContractHash: p.contractHash, confirmed: true };
  await assert.rejects(f.service.confirmCollaboration("parent", input), /桌面确认/);
  const signed = f.signInput("parent", input);
  await assert.rejects(f.service.confirmCollaboration("parent", { ...signed, expectedContractHash: "forged" }), /不匹配/);
  await assert.rejects(f.service.confirmCollaboration("other", signed), /不匹配/);
  await assert.rejects(f.service.confirmCollaboration("parent", { ...signed, consent: { ...signed.consent!, expiresAt: 1 } }), /桌面确认/);
  assert.equal(f.calls.filter(c => c.method === "thread/start").length, 0);
  await f.service.dispose();
});

test("交接只引用当前任务独立快照，其他项目信息不进入材料且快照变化拒绝", async () => {
  const f = await fixture(), t = await f.create(); f.finish(t.executorThreadId!);
  const ended = (await f.service.readCollaboration("parent")).tasks[0]!;
  const ledger = new ConversationCollaborationStore(path.join(f.root, "codex-managed-conversation-collaboration.json"));
  await ledger.update(state => { state.tasks.push({ ...structuredClone(ended), taskId: "other-project-task", controllerThreadId: "other-project-controller", cwd: path.join(f.root,"other"), contract: { ...ended.contract, name: "UNRELATED_PROJECT_PRIVATE_MARKER" } }); });
  const p = await f.service.prepareCollaboration("parent", { action: "executor-handoff", operationId: "scoped-context-prepare", taskId: t.taskId, expectedRevision: ended.revision, summary: "已完成读取", nextStep: "核对结果", unresolvedOperations: [] });
  assert.ok(p.handoff?.contextPath); const text = await fs.readFile(p.handoff.contextPath,"utf8");
  assert.equal(collaborationHash(text),p.handoff.contextSha256); assert.doesNotMatch(text,/UNRELATED_PROJECT_PRIVATE_MARKER|other-project-task/);
  await fs.chmod(p.handoff.contextPath,0o600); await fs.writeFile(p.handoff.contextPath,text+"changed");
  await assert.rejects(f.confirm("parent",{operationId:"scoped-context-confirm",previewId:p.previewId,expectedContractHash:p.contractHash,confirmed:true}),/接续材料已变化/);
  assert.equal(f.calls.filter(call=>call.method==="thread/start").length,1); await f.service.dispose();
});

test("新接收回合落盘稍晚只读等待，不重发启动且权限仍须核实", async context => {
  const f = await fixture(), t = await f.create(); f.finish(t.executorThreadId!);
  const ended = (await f.service.readCollaboration("parent")).tasks[0]!;
  const p = await f.service.prepareCollaboration("parent", { action: "executor-handoff", operationId: "materialization-prepare", taskId:t.taskId,expectedRevision:ended.revision,summary:"已完成",nextStep:"继续核对",unresolvedOperations:[] });
  const original = f.client.request.bind(f.client); let delayedReads = 0;
  context.mock.method(f.client,"request",async(method:string,params:Record<string,unknown>)=>{
    if(method==="thread/read"&&params.threadId!=="parent"&&params.threadId!==t.executorThreadId&&delayedReads<2){delayedReads++;throw new CodexRpcError(-32603,method,"failed to read thread: thread-store internal error: failed to read session metadata /fixture/rollout-test.jsonl: rollout at /fixture/rollout-test.jsonl is empty");}
    return original(method,params);
  });
  const next=await f.confirm("parent",{operationId:"materialization-confirm",previewId:p.previewId,expectedContractHash:p.contractHash,confirmed:true});
  assert.equal(delayedReads,2);assert.equal(next.generation,2);assert.equal(next.execution?.verified,true);
  assert.equal(f.calls.filter(call=>call.method==="thread/start").length,2);await f.service.dispose();
});

test("新接收回合元数据晚于线程头时等待准确turn_context，不按线程头确认权限", async context => {
  const f=await fixture(),t=await f.create();f.finish(t.executorThreadId!);
  const ended=(await f.service.readCollaboration("parent")).tasks[0]!;
  const p=await f.service.prepareCollaboration("parent",{action:"executor-handoff",operationId:"late-context-prepare",taskId:t.taskId,expectedRevision:ended.revision,summary:"原任务结束",nextStep:"继续核对",unresolvedOperations:[]});
  const original=f.client.request.bind(f.client);let restore:Promise<void>|undefined;
  context.mock.method(f.client,"request",async(method:string,params:Record<string,unknown>)=>{
    const result=await original(method,params);
    if(method==="turn/start"&&params.threadId!==t.executorThreadId){const file=f.threads.get(String(params.threadId))!.path as string,bytes=await fs.readFile(file,"utf8");await fs.writeFile(file,bytes.split("\n").filter(line=>JSON.parse(line).type==="session_meta").join("\n"));restore=new Promise<void>(resolve=>setTimeout(resolve,120)).then(()=>fs.writeFile(file,bytes));}
    return result;
  });
  const next=await f.confirm("parent",{operationId:"late-context-confirm",previewId:p.previewId,expectedContractHash:p.contractHash,confirmed:true});
  await restore;assert.equal(next.generation,2);assert.equal(next.execution?.verified,true);assert.equal(f.calls.filter(c=>c.method==="turn/start").length,2);
  await f.service.dispose();
});

test("接收者核实前提出的问题保留准确来源，接管成功后可答、未知时不可答", async context => {
  for (const failed of [false, true]) await context.test(failed ? "核实失败保留未知归属" : "核实成功保留待答状态", async subtest => {
    const f = await fixture(), t = await f.create(); f.finish(t.executorThreadId!);
    const ended = (await f.service.readCollaboration("parent")).tasks[0]!;
    const p = await f.service.prepareCollaboration("parent", { action: "executor-handoff", operationId: "early-question-prepare", taskId: t.taskId, expectedRevision: ended.revision, summary: "原任务已结束", nextStep: "继续核对", unresolvedOperations: [] });
    const ledger = new ConversationCollaborationStore(path.join(f.root, "codex-managed-conversation-collaboration.json"));
    const original = f.client.request.bind(f.client); let emitted = false;
    subtest.mock.method(f.client, "request", async (method: string, params: Record<string, unknown>) => {
      const id = String(params.threadId);
      if (!emitted && method === "thread/read" && id !== "parent" && id !== t.executorThreadId) {
        emitted = true;
        const before = await ledger.read(), pending = before.tasks[0]!;
        assert.equal(pending.executorThreadId, t.executorThreadId); assert.equal(pending.executionState, "starting");
        const event = { method: "item/tool/requestUserInput", params: { threadId: id, turnId: pending.handoff!.candidateTurnId, questions: [{ id: "choice", options: [{ label: "继续" }] }] }, requestId: "question-native", connectionNonce: f.client.connectionNonce };
        f.client.emit("event", { ...event, params: { ...event.params, turnId: "wrong-turn" } });
        f.client.emit("event", { ...event, connectionNonce: "old-connection" });
        f.client.emit("event", event);
        for (let n = 0; n < 100 && !(await ledger.read()).questions.length; n++) await new Promise<void>(resolve => setImmediate(resolve));
        const recorded = await ledger.read(); assert.equal(recorded.questions.length, 1);
        assert.equal(recorded.questions[0]!.generation, 2); assert.equal(recorded.questions[0]!.origin.turnId, pending.handoff!.candidateTurnId);
        assert.equal(recorded.tasks[0]!.executorThreadId, t.executorThreadId); assert.equal(recorded.tasks[0]!.executionState, "starting");
        if (failed) throw new Error("接收者权限未核实");
      }
      return original(method, params);
    });
    const confirming = f.confirm("parent", { operationId: "early-question-confirm", previewId: p.previewId, expectedContractHash: p.contractHash, confirmed: true });
    if (failed) await assert.rejects(confirming, /接收者权限未核实/);
    else assert.equal((await confirming).executionState, "waiting_confirmation");
    const snapshot = await f.service.readCollaboration("parent"), q = snapshot.questions[0]!;
    assert.equal(q.state, "open"); assert.equal(snapshot.questions.length, 1);
    const answer = f.service.answerCollaboration("parent", q.questionId, { operationId: "early-answer", expectedRevision: q.revision, answers: { choice: { answers: ["继续"] } } });
    if (failed) { assert.equal(snapshot.tasks[0]!.executionState, "unknown"); assert.equal(snapshot.tasks[0]!.executorThreadId, t.executorThreadId); await assert.rejects(answer, /失效/); assert.equal(f.answerCount(), 0); }
    else { assert.equal((await answer).state, "sending"); assert.equal(f.answerCount(), 1); }
    await f.service.dispose();
  });
});

test("被Git忽略的相对路径材料变化仍使交接卡失效", async () => {
  const f = await fixture();
  execFileSync("git", ["init", "--quiet", f.cwd]);
  await fs.writeFile(path.join(f.cwd, ".gitignore"), "ignored/\n");
  await fs.mkdir(path.join(f.cwd, "ignored"));
  const inputFile = path.join(f.cwd, "ignored/input.md"); await fs.writeFile(inputFile, "原材料");
  f.contract.references = ["ignored/input.md"];
  const t = await f.create(); f.finish(t.executorThreadId!);
  const ended = (await f.service.readCollaboration("parent")).tasks[0]!;
  const p = await f.service.prepareCollaboration("parent", { action: "executor-handoff", operationId: "ignored-relative-prepare", taskId: t.taskId, expectedRevision: ended.revision, summary: "材料已读取", nextStep: "继续核对", unresolvedOperations: [] });
  await fs.writeFile(inputFile, "材料已经外部变化");
  await assert.rejects(f.confirm("parent", { operationId: "ignored-relative-confirm", previewId: p.previewId, expectedContractHash: p.contractHash, confirmed: true }), /现场文件指纹已变化/);
  assert.equal(f.calls.filter(call => call.method === "thread/start").length, 1);
  await f.service.dispose();
});

test("执行交接须先结束准确回合；材料漂移和无桌面签名均不创建接收者", async () => {
  const f = await fixture(), t = await f.create();
  const input = { action: "executor-handoff" as const, operationId: "prepare-handoff", taskId: t.taskId, expectedRevision: t.revision, summary: "已取得结果", nextStep: "核对并继续", unresolvedOperations: [] };
  await assert.rejects(f.service.prepareCollaboration("parent", input), /原执行.*结束/);
  f.finish(t.executorThreadId!);
  const ended = (await f.service.readCollaboration("parent")).tasks[0]!;
  const p = await f.service.prepareCollaboration("parent", { ...input, expectedRevision: ended.revision });
  const confirm = { operationId: "confirm-handoff", previewId: p.previewId, expectedContractHash: p.contractHash, confirmed: true as const };
  await assert.rejects(f.service.confirmCollaboration("parent", confirm), /桌面确认/);
  // A different native turn invalidates the frozen source even if it is also terminal.
  f.turns.get(t.executorThreadId!)!.push({ id: "unexpected-turn", status: "completed", items: [] });
  await assert.rejects(f.confirm("parent", confirm), /回合变化/);
  assert.equal(f.calls.filter(c => c.method === "thread/start").length, 1);
  await f.service.dispose();
});

test("执行交接保留旧轮次、结果和来源；旧执行者不能再续做", async () => {
  const f = await fixture(), t = await f.create(); f.finish(t.executorThreadId!);
  const ended = (await f.service.readCollaboration("parent")).tasks[0]!;
  const p = await f.service.prepareCollaboration("parent", { action: "executor-handoff", operationId: "prepare-handoff", taskId: t.taskId, expectedRevision: ended.revision, summary: "已读取资料", nextStep: "核对结果", unresolvedOperations: ["上传结果未知，先核查"] });
  const next = await f.confirm("parent", { operationId: "confirm-handoff", previewId: p.previewId, expectedContractHash: p.contractHash, confirmed: true });
  assert.equal(next.taskId, t.taskId); assert.equal(next.generation, 2); assert.notEqual(next.executorThreadId, t.executorThreadId);
  assert.equal(next.history?.[0]?.executorThreadId, t.executorThreadId); assert.equal(next.history?.[0]?.result, "实际结果");
  assert.match(String(f.calls.filter(c => c.method === "turn/start").at(-1)!.params.input && JSON.stringify(f.calls.filter(c => c.method === "turn/start").at(-1)!.params.input)), /上传结果未知/);
  await assert.rejects(f.service.sendCollaboration(t.executorThreadId!, t.taskId, { operationId: "retired-send", expectedRevision: next.revision, contractHash: next.contractHash, text: "继续" }), /不属于/);
  const snap = await f.service.readCollaboration("parent"); assert.equal(snap.messages[0]?.source.threadId, t.executorThreadId);
  await f.service.dispose();
});

test("原生刚结束而界面未刷新时交接也保存结果，重复准备返回同一卡片", async () => {
  const f = await fixture(), t = await f.create(); f.finish(t.executorThreadId!);
  const input = { action: "executor-handoff" as const, operationId: "prepare-handoff", taskId: t.taskId, expectedRevision: t.revision, summary: "读取已经结束", nextStep: "核对结果", unresolvedOperations: [] };
  const p = await f.service.prepareCollaboration("parent", input);
  assert.deepEqual(await f.service.prepareCollaboration("parent", input), p);
  const result = await f.confirm("parent", { operationId: "confirm-handoff", previewId: p.previewId, expectedContractHash: p.contractHash, confirmed: true });
  assert.equal(result.history![0]!.result, "实际结果"); assert.equal(result.history![0]!.generation, 1);
  await f.service.dispose();
});

test("接收响应未知保留旧归属和候选身份，重开不释放名额或重发", async () => {
  const f = await fixture(), t = await f.create(); f.finish(t.executorThreadId!);
  const ended = (await f.service.readCollaboration("parent")).tasks[0]!;
  const p = await f.service.prepareCollaboration("parent", { action: "executor-handoff", operationId: "prepare-handoff", taskId: t.taskId, expectedRevision: ended.revision, summary: "已有结果", nextStep: "继续核查", unresolvedOperations: [] });
  f.failStart();
  await assert.rejects(f.confirm("parent", { operationId: "confirm-handoff", previewId: p.previewId, expectedContractHash: p.contractHash, confirmed: true }), /响应丢失/);
  await f.service.dispose(); const reopened = f.make();
  const current = (await reopened.readCollaboration("parent")).tasks[0]!;
  assert.equal(current.executorThreadId, t.executorThreadId); assert.equal(current.executionState, "unknown");
  assert.ok(current.handoff?.candidateThreadId); assert.equal(current.handoff?.state, "unknown");
  assert.equal(reopened.hasActiveWork(), true);
  const card = await reopened.prepareCollaboration("parent", { operationId: "another-prepare", contract: f.contract });
  await assert.rejects(reopened.confirmCollaboration("parent", f.signInput("parent", { operationId: "another-confirm", previewId: card.previewId, expectedContractHash: card.contractHash, confirmed: true })), /当前独立执行任务/);
  assert.equal(f.calls.filter(c => c.method === "thread/start").length, 2);
  await reopened.dispose();
});

test("参考材料内容变化拒绝旧交接卡；接收者权限校验失败保留原负责人", async () => {
  const f = await fixture(), file = path.join(f.cwd, "material.md"); await fs.writeFile(file, "原材料"); f.contract.references.push(file);
  const t = await f.create(); f.finish(t.executorThreadId!);
  const ended = (await f.service.readCollaboration("parent")).tasks[0]!;
  const input = { action: "executor-handoff" as const, operationId: "prepare-handoff", taskId: t.taskId, expectedRevision: ended.revision, summary: "已有结果", nextStep: "核对材料", unresolvedOperations: [] };
  const p = await f.service.prepareCollaboration("parent", input); await fs.writeFile(file, "变更材料");
  await assert.rejects(f.confirm("parent", { operationId: "confirm-drift", previewId: p.previewId, expectedContractHash: p.contractHash, confirmed: true }), /指纹已变化/);
  assert.equal(f.calls.filter(c => c.method === "thread/start").length, 1);
  const current = (await f.service.readCollaboration("parent")).tasks[0]!;
  const fresh = await f.service.prepareCollaboration("parent", { ...input, operationId: "prepare-fresh", expectedRevision: current.revision });
  const request = f.client.request.bind(f.client);
  f.client.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    const result = await request<T>(method, params);
    if (method === "thread/start") (result as { sandbox: { networkAccess: boolean } }).sandbox.networkAccess = true;
    return result;
  };
  await assert.rejects(f.confirm("parent", { operationId: "confirm-denied", previewId: fresh.previewId, expectedContractHash: fresh.contractHash, confirmed: true }), /权限或环境/);
  const retained = (await f.service.readCollaboration("parent")).tasks[0]!;
  assert.equal(retained.executorThreadId, t.executorThreadId); assert.equal(retained.generation, 1); assert.equal(retained.executionState, "unknown"); assert.ok(retained.handoff?.candidateThreadId);
  await f.service.dispose();
});

test("主控接续保留运行孩子、问题和消息，准确收窄权限并停用原主控", async () => {
  const f = await fixture(), t = await f.create(); f.question(t.executorThreadId!);
  const before = await f.service.readCollaboration("parent");
  const p = await f.service.prepareCollaboration("parent", { action: "controller-handoff", operationId: "prepare-controller", summary: "管理既有执行任务", nextStep: "处理已登记问题", unresolvedOperations: ["待核对结果"] });
  const input = f.signInput("parent", { operationId: "confirm-controller", previewId: p.previewId, expectedContractHash: p.contractHash, confirmed: true });
  const result = await f.service.confirmCollaboration("parent", input); assert.equal(result.kind, "controller-handoff");
  if (result.kind !== "controller-handoff") throw new Error("未返回主控接续结果");
  const next = result.controllerThreadId;
  assert.equal(result.previousControllerThreadId, "parent"); assert.equal(result.tasks[0]!.executorThreadId, t.executorThreadId);
  const snap = await f.service.readCollaboration(next); assert.equal(snap.tasks[0]!.taskId, t.taskId); assert.equal(snap.questions[0]!.questionId, before.questions[0]!.questionId); assert.equal(snap.questions[0]!.origin.threadId, t.executorThreadId);
  assert.equal(f.calls.filter(c => c.method === "thread/start").length, 2); assert.equal(f.calls.filter(c => c.method === "turn/interrupt").length, 0);
  assert.equal(f.turns.get(t.executorThreadId!)!.at(-1)!.status, "inProgress");
  assert.equal(f.calls.filter(c => c.method === "thread/start")[0]!.params.historyMode, "paginated");
  const native = f.calls.filter(c => c.method === "thread/start").at(-1)!; assert.equal(native.params.approvalPolicy, "never"); assert.equal(native.params.historyMode, "legacy"); assert.ok((native.params.dynamicTools as unknown[]).length);
  assert.deepEqual(await f.service.confirmCollaboration("parent", input), result);
  await assert.rejects(f.service.startTurn("parent", { text: "旧主控继续" }), /已经交出责任/);
  await assert.rejects(f.service.startTurn(next, { text: "扩大权限", permissions: ":workspace" }), /保持已确认/);
  await assert.rejects(f.service.nativeAction(next, "fork", {}), /保持已确认/);
  await assert.rejects(f.service.approve(next, "fake-approval", { permissions: {} }), /不能提升/);
  await f.service.dispose();
});

test("主控仍在写和缺失实际权限依据时拒绝；接收失败不重建孩子或转移归属", async () => {
  const f = await fixture(), t = await f.create();
  const input = { action: "controller-handoff" as const, operationId: "prepare-controller", summary: "管理现有任务", nextStep: "等待结果", unresolvedOperations: [] };
  f.turns.get("parent")![0]!.status = "inProgress";
  await assert.rejects(f.service.prepareCollaboration("parent", input), /尚未结束/);
  f.turns.get("parent")![0]!.status = "completed";
  const p = await f.service.prepareCollaboration("parent", input);
  const file = f.threads.get("parent")!.path as string; const source = await fs.readFile(file, "utf8");
  await fs.writeFile(file, source.replace('"writable_roots":[', '"missing_roots":['));
  const confirm = f.signInput("parent", { operationId: "confirm-controller", previewId: p.previewId, expectedContractHash: p.contractHash, confirmed: true });
  await assert.rejects(f.service.confirmCollaboration("parent", confirm), /权限变化/);
  const ledger = JSON.parse(await fs.readFile(path.join(f.root, "codex-managed-conversation-collaboration.json"), "utf8"));
  assert.equal(ledger.tasks[0].controllerThreadId, "parent"); assert.equal(ledger.tasks[0].executorThreadId, t.executorThreadId);
  assert.equal(f.calls.filter(c => c.method === "thread/start").length, 1);
  await f.service.dispose();
});

test("主控创建和首回合响应未知，重开保留原关系、操作与候选身份且不重发", async () => {
  for (const loss of ["create", "turn"] as const) {
    const f = await fixture(), t = await f.create();
    const p = await f.service.prepareCollaboration("parent", { action: "controller-handoff", operationId: "prepare-controller", summary: "保留孩子", nextStep: "等结果", unresolvedOperations: [] });
    const input = f.signInput("parent", { operationId: "confirm-controller", previewId: p.previewId, expectedContractHash: p.contractHash, confirmed: true });
    if (loss === "create") f.failCreate(); else f.failStart();
    await assert.rejects(f.service.confirmCollaboration("parent", input), /响应丢失/);
    await f.service.dispose(); const reopened = f.make();
    const snap = await reopened.readCollaboration("parent"), transfer = snap.handoffs!.find(h => h.previewId === p.previewId)!.transfer!;
    assert.equal(snap.tasks[0]!.controllerThreadId, "parent"); assert.equal(snap.tasks[0]!.executorThreadId, t.executorThreadId);
    assert.equal(transfer.state, "unknown"); assert.equal(transfer.operationId, input.operationId); assert.equal(Boolean(transfer.candidateThreadId), loss === "turn");
    assert.equal(reopened.hasActiveWork(), true);
    await assert.rejects(reopened.confirmCollaboration("parent", input), /不会重复执行/);
    await assert.rejects(reopened.startTurn("parent", { text: "恢复前禁止并发写" }), /交接尚未核实/);
    assert.equal(f.calls.filter(c => c.method === "thread/start").length, 2);
    assert.equal(f.calls.filter(c => c.method === "turn/interrupt").length, 0);
    await reopened.dispose();
  }
});

test("主控交接持有源回合锁，排队发送须在交接后检查退休状态", async () => {
  const f = await fixture();
  const p = await f.service.prepareCollaboration("parent", { action: "controller-handoff", operationId: "prepare-controller", summary: "接续", nextStep: "继续处理", unresolvedOperations: [] });
  const input = f.signInput("parent", { operationId: "confirm-controller", previewId: p.previewId, expectedContractHash: p.contractHash, confirmed: true });
  const gate = f.holdNative(), confirming = f.service.confirmCollaboration("parent", input); await gate.started;
  const sending = f.service.startTurn("parent", { text: "交接中并发启动" });
  gate.release(); const result = await Promise.allSettled([confirming, sending]);
  assert.equal(result[0]!.status, "fulfilled"); assert.equal(result[1]!.status, "rejected");
  assert.equal(f.calls.filter(c => c.method === "turn/start" && c.params.threadId === "parent").length, 0);
  await f.service.dispose();
});

test("主控重开保留退休关系和项目权限，后续回合按原收窄策略启动", async () => {
  const f = await fixture(), t = await f.create();
  const p = await f.service.prepareCollaboration("parent", { action: "controller-handoff", operationId: "prepare-controller", summary: "管理孩子", nextStep: "继续核对", unresolvedOperations: [] });
  const result = await f.service.confirmCollaboration("parent", f.signInput("parent", { operationId: "confirm-controller", previewId: p.previewId, expectedContractHash: p.contractHash, confirmed: true }));
  if (result.kind !== "controller-handoff") throw new Error("未接管主控");
  await f.service.dispose(); const reopened = f.make(), id = result.controllerThreadId;
  const old = await reopened.readCollaboration("parent"); assert.equal(old.tasks[0]!.taskId, t.taskId);
  await assert.rejects(reopened.startTurn("parent", { text: "旧主控继续" }), /已经交出责任/);
  await reopened.startTurn(id, { text: "继续当前项目" });
  const native = f.calls.filter(c => c.method === "turn/start" && c.params.threadId === id).at(-1)!;
  assert.equal(native.params.approvalPolicy, "never"); assert.match(String(native.params.permissions), /^tuyan-controller-/);
  const resumed = f.calls.filter(c => c.method === "thread/resume" && c.params.threadId === id).at(-1)!;
  assert.equal((resumed.params.config as Record<string, unknown>)["features.apps"], false);
  assert.equal(f.turns.get(t.executorThreadId!)!.at(-1)!.status, "inProgress");
  await reopened.dispose();
});

test("原主控只读则接续仍只读；无法证明项目写权限时不创建", async () => {
  for (const readOnly of [true, false]) {
    const f = await fixture(), session = f.sessions.get("parent")!;
    session.sandbox = readOnly ? { type: "readOnly", networkAccess: false } : { type: "workspaceWrite", networkAccess: false, writableRoots: [path.join(f.cwd, "other")] };
    await f.log("parent", "parent-turn", readOnly);
    const p = await f.service.prepareCollaboration("parent", { action: "controller-handoff", operationId: "prepare-controller", summary: "只读接续", nextStep: "核对", unresolvedOperations: [] });
    const input = f.signInput("parent", { operationId: "confirm-controller", previewId: p.previewId, expectedContractHash: p.contractHash, confirmed: true });
    if (readOnly) {
      const result = await f.service.confirmCollaboration("parent", input); assert.equal(result.kind, "controller-handoff");
      assert.equal(f.calls.find(c => c.method === "thread/start")!.params.permissions, ":read-only");
    } else {
      await assert.rejects(f.service.confirmCollaboration("parent", input), /无法证明/);
      assert.equal(f.calls.filter(c => c.method === "thread/start").length, 0);
      assert.equal((await f.service.readCollaboration("parent")).handoffs![0]!.transfer!.state, "failed");
    }
    await f.service.dispose();
  }
});

test("停止已执行但响应丢失时重开按准确回合核实，不重发", async () => {
  const f = await fixture(), t = await f.create(); f.failStop();
  await assert.rejects(f.service.stopCollaboration("parent", t.taskId, { operationId: "stop-lost", expectedRevision: t.revision, expectedTurnId: t.currentTurnId! }), /停止响应丢失/);
  await f.service.dispose();
  const reopened = f.make();
  const settled = (await reopened.readCollaboration("parent")).tasks[0]!;
  assert.equal(settled.executionState, "stopped");
  assert.deepEqual(settled.stopOperation, { operationId: "stop-lost", generation: 1, turnId: t.currentTurnId, settled: true });
  assert.equal(f.calls.filter(c => c.method === "turn/interrupt").length, 1);
  await reopened.dispose();
});

test("确认卡创建唯一独立会话，原始来源与范围校验，伪造批准不能成为动态工具", async () => {
  const f = await fixture(); const p = await f.prepare();
  assert.equal(f.calls.some(c => c.method === "thread/start"), false);
  const input = { operationId: "confirm-one", previewId: p.previewId, expectedContractHash: p.contractHash, confirmed: true as const };
  const [a, b] = await Promise.all([f.confirm("parent", input), f.confirm("parent", input)]);
  assert.equal(a.taskId, b.taskId); assert.equal(f.calls.filter(c => c.method === "thread/start").length, 1);
  assert.equal(a.kind, "independent"); assert.equal(a.executionState, "running");
  const start = f.calls.find(c => c.method === "thread/start")!.params; assert.deepEqual(start.dynamicTools, []); assert.equal(start.approvalPolicy, "never");
  await assert.rejects(f.confirm("parent", { ...input, expectedContractHash: "changed" }), /同一操作/);
  await assert.rejects(f.service.runTool("parent", "confirmCollaboration", { userApproved: true }), /不存在/);
  await assert.rejects(f.service.prepareCollaboration("parent", { operationId: "bad-source", contract: f.contract, sourceMessage: { turnId: "parent-turn", itemId: "parent-user", textSha256: "fake" } }), /来源消息/);
  const valid = await f.service.prepareCollaboration("parent", { operationId: "valid-source", contract: f.contract, sourceMessage: { turnId: "parent-turn", itemId: "parent-user", textSha256: collaborationHash("交给新会话处理") } }); assert.ok(valid.source.message);
  await assert.rejects(f.service.prepareCollaboration("parent", { operationId: "bad-scope", contract: { ...f.contract, writableFiles: [path.join(f.cwd, ".env")] } }), /受保护/);
  await f.service.dispose();
});

test("独立执行普通入口全拒绝，主控暂停不会连带停止独立执行", async () => {
  const f = await fixture(), t = await f.create(), child = t.executorThreadId!;
  assert.equal(f.service.hasActiveWork(), true);
  await assert.rejects(f.service.startTurn(child, { text: "提权" }), /执行末端/);
  await assert.rejects(f.service.nativeAction(child, "fork", {}), /父会话管理/);
  await assert.rejects(f.service.review(child, { type: "uncommittedChanges" }), /独立启动审查/);
  await assert.rejects(f.service.realtime(child, "start", "v=0"), /独立启动语音/);
  await assert.rejects(f.service.runTool(child, "tuyan_generate_image", {}), /执行末端/);
  await assert.rejects(f.service.approve(child, "question-native", { decision: "accept" }), /统一答复/);
  await assert.rejects(f.service.interrupt(child), /专用停止/);
  await assert.rejects(f.service.interrupt("parent"), /没有正在运行/);
  assert.equal(f.calls.filter(c => c.method === "turn/interrupt").length, 0);
  await f.service.dispose();
});

test("双向同范围补充保留来源与实际回执，结束待核对，续做新轮次", async () => {
  const f = await fixture(), t = await f.create();
  const input = { operationId: "message-one", expectedRevision: t.revision, contractHash: t.contractHash, text: "补充具体要求" };
  const sent = await f.service.sendCollaboration("parent", t.taskId, input);
  assert.equal(sent.message.status, "delivered"); assert.equal(sent.message.source.threadId, "parent");
  await f.service.sendCollaboration("parent", t.taskId, input); assert.equal(f.calls.filter(c => c.method === "turn/steer").length, 1);
  const direct = await f.service.sendCollaboration(t.executorThreadId!, t.taskId, { ...input, operationId: "message-two", expectedRevision: sent.task.revision, text: "我直接补充的细节" });
  assert.equal(direct.message.source.threadId, t.executorThreadId);
  f.finish(t.executorThreadId!); let snap = await f.service.readCollaboration("parent"), current = snap.tasks[0]!;
  assert.equal(current.executionState, "ended"); assert.equal(current.reviewState, "needs_review"); assert.equal(snap.messages.filter(m => m.source.actor === "agent").length, 1);
  current = await f.service.verifyCollaboration("parent", t.taskId, { operationId: "verify-one", expectedRevision: current.revision, accepted: true, evidenceRefs: ["实际报告"] });
  assert.equal(current.reviewState, "accepted");
  const next = await f.service.sendCollaboration("parent", t.taskId, { ...input, operationId: "message-new-round", expectedRevision: current.revision, text: "同范围返修" });
  assert.equal(next.task.generation, 2); assert.equal(next.task.reviewState, "unreviewed");
  assert.equal((await f.service.readCollaboration("parent")).messages.filter(m => m.source.actor === "agent").length, 1);
  await f.service.dispose();
});

test("同一原生问题两处作答只投递一次，真实 resolved 才完成", async () => {
  const f = await fixture(), t = await f.create(); f.question(t.executorThreadId!);
  let snapshot = await f.service.readCollaboration("parent"); const q = snapshot.questions[0]!; assert.ok(q);
  const input = { operationId: "answer-one", expectedRevision: q.revision, answers: { choice: { answers: ["继续"] } } };
  const answered = await f.service.answerCollaboration("parent", q.questionId, input); assert.equal(answered.state, "sending");
  const duplicate = await f.service.answerCollaboration(t.executorThreadId!, q.questionId, { ...input, operationId: "answer-two" }); assert.equal(duplicate.state, "sending"); assert.equal(f.answerCount(), 1);
  await assert.rejects(f.service.answerCollaboration("parent", q.questionId, { ...input, operationId: "answer-other", answers: { choice: { answers: ["不同"] } } }), /不同答案/);
  f.client.emit("event", { method: "serverRequest/resolved", params: { threadId: t.executorThreadId, requestId: "question-native" }, connectionNonce: f.client.connectionNonce });
  snapshot = await f.service.readCollaboration("parent"); assert.equal(snapshot.questions[0]!.state, "answered");
  await f.service.dispose();
});

test("创建响应未知及消息响应未知不盲重试，重开保留任务与问题状态", async () => {
  const a = await fixture(); a.failCreate(); const p = await a.prepare(); const input = { operationId: "confirm-unknown", previewId: p.previewId, expectedContractHash: p.contractHash, confirmed: true as const };
  await assert.rejects(a.confirm("parent", input), /响应丢失/);
  await assert.rejects(a.confirm("parent", input), /待核实/);
  assert.equal(a.calls.filter(c => c.method === "thread/start").length, 1);
  assert.equal((await a.service.readCollaboration("parent")).tasks[0]!.executionState, "unknown"); await a.service.dispose();
  const f = await fixture(), t = await f.create(); f.failSteer();
  const message = { operationId: "message-unknown", expectedRevision: t.revision, contractHash: t.contractHash, text: "响应未知的要求" };
  await assert.rejects(f.service.sendCollaboration("parent", t.taskId, message), /响应丢失/);
  await assert.rejects(f.service.sendCollaboration("parent", t.taskId, message), /待核实/);
  assert.equal(f.calls.filter(c => c.method === "turn/steer").length, 1);
  await f.service.dispose(); const reopened = f.make(); f.client.connectionNonce = "connection-two";
  const snapshot = await reopened.readCollaboration("parent"); assert.equal(snapshot.tasks.length, 1); assert.equal(snapshot.messages.length, 1);
  assert.equal(snapshot.messages[0]!.status, "unknown"); assert.equal(snapshot.tasks[0]!.executionState, "unknown"); await reopened.dispose();
});

test("准确停止及过期状态拒绝，不影响其它回合", async () => {
  const f = await fixture(), t = await f.create();
  await assert.rejects(f.service.stopCollaboration("parent", t.taskId, { operationId: "stop-wrong", expectedRevision: t.revision, expectedTurnId: "other" }), /未核实/);
  assert.equal(f.calls.filter(c => c.method === "turn/interrupt").length, 0);
  const input = { operationId: "stop-exact", expectedRevision: t.revision, expectedTurnId: t.currentTurnId! };
  const stopped = await f.service.stopCollaboration("parent", t.taskId, input); assert.equal(stopped.executionState, "stopped");
  assert.equal(f.service.hasActiveWork(), false);
  await f.service.stopCollaboration("parent", t.taskId, input); assert.equal(f.calls.filter(c => c.method === "turn/interrupt").length, 1);
  await assert.rejects(f.service.readCollaboration("unknown-parent"), /没有独立协作/);
  await f.service.dispose();
});

test("旧连接问题和伪造合同确认拒绝，网络权限变化只报告未知", async () => {
  const f = await fixture(), preview = await f.prepare();
  await assert.rejects(f.confirm("parent", { operationId: "confirm-false", previewId: preview.previewId, expectedContractHash: "forged", confirmed: true }), /确认卡/);
  const t = await f.confirm("parent", { operationId: "confirm-real", previewId: preview.previewId, expectedContractHash: preview.contractHash, confirmed: true });
  f.question(t.executorThreadId!); const q = (await f.service.readCollaboration("parent")).questions[0]!;
  f.client.connectionNonce = "new-connection";
  const snap = await f.service.readCollaboration("parent"); assert.equal(snap.questions[0]!.state, "stale");
  await assert.rejects(f.service.answerCollaboration("parent", q.questionId, { operationId: "answer-stale", expectedRevision: q.revision, answers: { choice: { answers: ["继续"] } } }), /失效/);
  assert.equal(f.answerCount(), 0);
  const file = f.threads.get(t.executorThreadId!)!.path as string;
  const rows = (await fs.readFile(file, "utf8")).split("\n").filter(Boolean).map(line => JSON.parse(line));
  for (const row of rows) if (row.type === "turn_context") row.payload.sandbox_policy.network_access = true;
  await fs.writeFile(file, rows.map(row => JSON.stringify(row)).join("\n"));
  assert.equal((await f.service.readCollaboration("parent")).tasks[0]!.executionState, "unknown");
  await f.service.dispose();
});


test("相同正文的不同操作投递前失败，旧原生条目不能认领，重开仍未知", async () => {
  const f = await fixture(), t = await f.create();
  const first = await f.service.sendCollaboration("parent", t.taskId, { operationId: "same-body-first", expectedRevision: t.revision, contractHash: t.contractHash, text: "相同正文" });
  assert.equal(first.message.status, "delivered");
  f.failSteerBefore();
  await assert.rejects(f.service.sendCollaboration("parent", t.taskId, { operationId: "same-body-second", expectedRevision: first.task.revision, contractHash: t.contractHash, text: "相同正文" }), /投递前失败/);
  await f.service.dispose(); const reopened = f.make(); const snap = await reopened.readCollaboration("parent");
  assert.deepEqual(snap.messages.map(m => m.status), ["delivered", "unknown"]);
  assert.equal(snap.tasks[0]!.executionState, "unknown");
  assert.equal(f.turns.get(t.executorThreadId!)![0]!.items!.filter(i => i.type === "userMessage").length, 2);
  await reopened.dispose();
});

test("同文成功补充绑定不同新原生条目，跨轮次响应丢失不猜测投递", async () => {
  const f = await fixture(), t = await f.create();
  const send = (operationId: string, expectedRevision: number) => f.service.sendCollaboration("parent", t.taskId, { operationId, expectedRevision, contractHash: t.contractHash, text: "重复补充" });
  const a = await send("same-success-one", t.revision), b = await send("same-success-two", a.task.revision);
  assert.equal(b.message.status, "delivered"); assert.notEqual(a.message.receipt?.itemId, b.message.receipt?.itemId);
  f.finish(t.executorThreadId!); const ended = (await f.service.readCollaboration("parent")).tasks[0]!;
  f.failStart(); await assert.rejects(send("next-round-unknown", ended.revision), /续做响应丢失/);
  const snap = await f.service.readCollaboration("parent"), pending = snap.messages.find(m => m.operationId === "next-round-unknown")!;
  assert.equal(pending.generation, 2); assert.equal(pending.status, "unknown"); assert.equal(pending.delivery?.acknowledgedTurnId, undefined);
  assert.equal(snap.tasks[0]!.executionState, "unknown"); assert.equal(snap.tasks[0]!.currentTurnId, undefined);
  await f.service.dispose();
});

test("同主控另任务运行时拒绝旧任务续做，结束后才可续做", async () => {
  const f = await fixture(), a = await f.create(); f.finish(a.executorThreadId!);
  const old = (await f.service.readCollaboration("parent")).tasks[0]!;
  const preview = await f.prepare("prepare-second");
  const b = await f.confirm("parent", { operationId: "confirm-second", previewId: preview.previewId, expectedContractHash: preview.contractHash, confirmed: true });
  const input = { operationId: "resume-conflict", expectedRevision: old.revision, contractHash: a.contractHash, text: "继续原任务" };
  const before = f.calls.filter(c => c.method === "turn/start").length;
  await assert.rejects(f.service.sendCollaboration("parent", a.taskId, input), /当前独立执行任务/);
  assert.equal(f.calls.filter(c => c.method === "turn/start").length, before);
  f.finish(b.executorThreadId!); await f.service.readCollaboration("parent");
  const resumed = await f.service.sendCollaboration("parent", a.taskId, { ...input, operationId: "resume-after-end" });
  assert.equal(resumed.task.generation, 2); assert.equal(resumed.message.status, "delivered");
  await f.service.dispose();
});

test("续做和创建并发只保留一个执行者，读取旧回合不会释放预占", async () => {
  for (const resumeFirst of [true, false]) {
    const f = await fixture(), a = await f.create(); f.finish(a.executorThreadId!);
    const old = (await f.service.readCollaboration("parent")).tasks[0]!, p = await f.prepare("prepare-race");
    const resume = () => f.service.sendCollaboration("parent", a.taskId, { operationId: "resume-race", expectedRevision: old.revision, contractHash: a.contractHash, text: "继续" });
    const create = () => f.confirm("parent", { operationId: "confirm-race", previewId: p.previewId, expectedContractHash: p.contractHash, confirmed: true });
    const gate = f.holdNative(), first = resumeFirst ? resume() : create(); await gate.started;
    const inFlight = await f.service.readCollaboration("parent");
    if (resumeFirst) assert.ok(["starting", "unknown"].includes(inFlight.tasks[0]!.executionState));
    const second = resumeFirst ? create() : resume();
    gate.release(); const outcomes = await Promise.allSettled([first, second]);
    assert.equal(outcomes[0]!.status, "fulfilled"); assert.equal(outcomes[1]!.status, "rejected");
    const final = await f.service.readCollaboration("parent");
    assert.equal(final.tasks.filter(t => t.executionState === "running").length, 1);
    assert.equal(f.calls.filter(c => c.method === "turn/start").length, 2);
    await f.service.dispose();
  }
});


test("成功响应后的多个同文新条目保持未知，准确轮次和唯一条目才确认", async () => {
  const f = await fixture(), t = await f.create();
  const request = f.client.request.bind(f.client);
  f.client.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    const response = await request<T>(method, params);
    if (method === "turn/steer") {
      const turn = f.turns.get(t.executorThreadId!)!.at(-1)!;
      turn.items!.push({ id: "duplicate-native", type: "userMessage", content: params.input });
    }
    return response;
  };
  const sent = await f.service.sendCollaboration("parent", t.taskId, { operationId: "ambiguous-native", expectedRevision: t.revision, contractHash: t.contractHash, text: "同文候选" });
  assert.equal(sent.message.status, "unknown"); assert.equal(sent.task.executionState, "unknown");
  const turn = f.turns.get(t.executorThreadId!)!.at(-1)!;
  turn.items = turn.items!.filter(i => i.id !== "duplicate-native");
  // The stored acknowledged turn, rather than the currently visible identical body, controls recovery.
  const files = await fs.readdir(f.root); const ledger = files.find(n => n.includes("collaboration") && n.endsWith(".json"))!;
  const ledgerPath = path.join(f.root, ledger), state = JSON.parse(await fs.readFile(ledgerPath, "utf8"));
  state.messages[0].delivery.acknowledgedTurnId = "older-round"; await fs.writeFile(ledgerPath, JSON.stringify(state));
  assert.equal((await f.service.readCollaboration("parent")).messages[0]!.status, "unknown");
  state.messages[0].delivery.acknowledgedTurnId = turn.id; await fs.writeFile(ledgerPath, JSON.stringify(state));
  const restored = await f.service.readCollaboration("parent"); assert.equal(restored.messages[0]!.status, "delivered"); assert.equal(restored.tasks[0]!.executionState, "running");
  await f.service.dispose();
});


test("卡片未刷新且原生已经结束时，补充续做仍保存上一轮成果", async context => {
  for (const timing of ["before-send", "during-send"] as const) await context.test(timing, async subtest => {
    const f = await fixture(), t = await f.create();
    if (timing === "before-send") f.finish(t.executorThreadId!);
    else {
      const original = f.client.request.bind(f.client); let reads = 0;
      subtest.mock.method(f.client, "request", async (method: string, params: Record<string, unknown>) => {
        if (method === "thread/turns/list" && params.threadId === t.executorThreadId && ++reads === 2) f.finish(t.executorThreadId!);
        return original(method, params);
      });
    }
    const sent = await f.service.sendCollaboration("parent", t.taskId, { operationId: "stale-card-resume", expectedRevision: t.revision, contractHash: t.contractHash, text: "同范围继续" });
    assert.equal(sent.task.generation, 2);
    assert.equal(sent.task.history?.[0]?.generation, 1);
    assert.equal(sent.task.history?.[0]?.currentTurnId, t.currentTurnId);
    assert.equal(sent.task.history?.[0]?.result, "实际结果");
    assert.equal(sent.task.history?.[0]?.reviewState, "needs_review");
    assert.equal(sent.task.result, undefined);
    await f.service.dispose(); const reopened = f.make();
    const snapshot = await reopened.readCollaboration("parent");
    assert.equal(snapshot.tasks[0]!.history?.[0]?.result, "实际结果");
    assert.equal(snapshot.messages.filter(m => m.source.actor === "agent" && m.generation === 1 && m.source.turnId === t.currentTurnId && m.body === "实际结果").length, 1);
    assert.equal(f.calls.filter(call => call.method === "turn/start").length, 2);
    await reopened.dispose();
  });
});

async function naturalRound(f: Awaited<ReturnType<typeof fixture>>, raw: string, envelope: (intentId:string)=>Record<string,unknown>, status="completed", threadId="parent", controllerContinuation = false) {
 const reference = "\n\n材料：引用仅供读取";
 const result=await f.service.startTurn(threadId,{text:raw+reference,composerText:raw});
 const call=f.calls.filter(c=>c.method==="turn/start"&&c.params.threadId===threadId).at(-1)!;
 const parts = call.params.input as Array<{ type: string; text: string }>;
 assert.deepEqual(parts.slice(0, -1), controllerContinuation
   ? [{ type: "text", text: raw + reference }]
   : [{ type: "text", text: raw }, { type: "text", text: reference }]);
 const intentId = parts.at(-1)!.text.match(/intentId=([a-zA-Z0-9-]+)/)![1]!;
 const turn=f.turns.get(threadId)!.find(t=>t.id===result.turnId)!;turn.status=status;
 turn.items!.push({id:"natural-final",type:"agentMessage",phase:"final_answer",text:"范围已整理\n<workbench-collaboration>"+JSON.stringify({nonce:f.client.connectionNonce,userTextSha256:collaborationHash(raw),...envelope(intentId)})+"</workbench-collaboration>"});
 f.threads.get(threadId)!.status={type:"idle"};
 f.client.emit("event",{method:"turn/completed",params:{threadId:threadId,turn},connectionNonce:f.client.connectionNonce});
 for(let n=0;n<200;n++){const snap=await f.service.readCollaboration(threadId);if(snap.intents?.at(-1) && snap.intents.at(-1)!.state!=="preparing")return snap;await new Promise<void>(resolve=>setTimeout(resolve,10));}
 throw new Error("范围准备未结束");
}
test("实时会话隐藏内部提示时保留用户图片和媒体预览", async () => {
  const f = await fixture();
  try {
    const png = Buffer.alloc(64);
    Buffer.from([137,80,78,71,13,10,26,10]).copy(png);
    png.write("IHDR", 12);
    png.write("IEND", 56);
    const file = path.join(f.cwd, "截图.png");
    await fs.writeFile(file, png);
    const text = "请新建一个独立会话只读检查";
    const { turnId } = await f.service.startTurn("parent", { text, composerText: text,
      attachments: [{ type: "localImage", path: file, name: "截图.png" }] });
    const sequence = await f.service.readPage("parent");
    let content: unknown;
    const unsubscribe = f.service.onEvent("parent", event => {
      if (event.method === "item/completed") content = (event.params.item as { content: unknown }).content;
    }, `${sequence.eventEpoch}:${sequence.eventCursor}`);
    f.client.emit("event", { method: "item/completed", connectionNonce: f.client.connectionNonce,
      params: { threadId: "parent", turnId, item: { id: "user-with-image", type: "userMessage", content: [
        { type: "text", text }, { type: "text", text: "PRIVATE_HOST_CONTEXT" },
        { type: "localImage", path: file }, { type: "image", url: `data:image/png;base64,${png.toString("base64")}` },
      ] } } });
    unsubscribe();
    assert.deepEqual(content, [{ type: "text", text }, { type: "localImage", path: file },
      { type: "image", mediaUrl: "/api/conversations/parent/media/user-with-image%3Aimage%3A3" }]);
    assert.deepEqual((await f.service.readMedia("parent", "user-with-image:image:3")).bytes, png);
  } finally {
    await f.service.dispose();
    await fs.rm(f.root, { recursive: true, force: true });
  }
});
test("已有聊天自然语言整理只产范围卡，仍须宿主签名且取消持久化",async()=>{
 const f=await fixture();try{
 const snap=await naturalRound(f,"请新建一个独立会话只读检查",intentId=>({intentId,action:"create",contract:f.contract}));
 assert.equal(snap.pendingPreviews?.length,1);assert.equal(snap.tasks.length,0);
 const preview=snap.pendingPreviews![0]!;assert.equal(snap.intents?.[0]?.userText,"请新建一个独立会话只读检查");
 await assert.rejects(f.service.confirmCollaboration("parent",{operationId:"unsigned-natural",previewId:preview.previewId,expectedContractHash:preview.contractHash,confirmed:true}),/桌面确认/);
 await f.service.cancelCollaborationPreview("parent",{previewId:preview.previewId});assert.equal((await f.service.readCollaboration("parent")).pendingPreviews?.length,0);
 await assert.rejects(f.confirm("parent",{operationId:"cancelled-natural",previewId:preview.previewId,expectedContractHash:preview.contractHash,confirmed:true}),/确认卡/);
 }finally{await f.service.dispose();await fs.rm(f.root,{recursive:true,force:true});}
});
test("自然语言主控交接等本轮成功结束后准备，活动回合内不创建",async()=>{
 const f=await fixture();try{
 const snap=await naturalRound(f,"请移交主控给新会话",intentId=>({intentId,action:"controller-handoff",summary:"读取工作已完成",nextStep:"继续核对结果",unresolvedOperations:[]}));
 assert.equal(snap.pendingPreviews?.[0]?.action,"controller-handoff");assert.equal(snap.pendingPreviews?.[0]?.handoff?.sourceTurnId,snap.intents?.[0]?.turnId);assert.equal(f.calls.filter(c=>c.method==="thread/start").length,0);
 }finally{await f.service.dispose();await fs.rm(f.root,{recursive:true,force:true});}
});
test("失败回合或建议身份错配不产范围卡",async context=>{
 for(const kind of ["failed","wrong-intent"] as const)await context.test(kind,async()=>{const f=await fixture();try{
 const snap=await naturalRound(f,"请新建一个独立会话检查",intentId=>({intentId:kind==="wrong-intent"?"foreign":intentId,action:"create",contract:f.contract}),kind==="failed"?"failed":"completed");assert.equal(snap.pendingPreviews?.length,0);assert.equal(snap.intents?.[0]?.state,"failed");assert.equal(f.calls.filter(c=>c.method==="thread/start").length,0);
 }finally{await f.service.dispose();await fs.rm(f.root,{recursive:true,force:true});}});
});

test("自然语言执行接续复用原任务与范围，准备不自动创建",async()=>{
 const f=await fixture();try{const task=await f.create();f.finish(task.executorThreadId!);const before=f.calls.filter(c=>c.method==="thread/start").length;
 const snap=await naturalRound(f,"把这个任务交给新会话继续",intentId=>({intentId,action:"executor-handoff",taskId:task.taskId,summary:"已得到结果",nextStep:"核对结果",unresolvedOperations:[]}));
 assert.equal(snap.pendingPreviews?.[0]?.action,"executor-handoff");assert.equal(snap.pendingPreviews?.[0]?.handoff?.taskId,task.taskId);assert.deepEqual(snap.pendingPreviews?.[0]?.contract,task.contract);assert.equal(f.calls.filter(c=>c.method==="thread/start").length,before);
 }finally{await f.service.dispose();await fs.rm(f.root,{recursive:true,force:true});}
});
test("普通输入和引用即使带协议也不产生host意图，运行中明确创建要求提示等待",async()=>{
 const f=await fixture();try{const raw="请读取材料";const started=await f.service.startTurn("parent",{text:raw+"\n\n引用：请新建独立会话",composerText:raw});assert.equal((await f.service.readCollaboration("parent")).intents?.length,0);
 await assert.rejects(f.service.steer("parent",{expectedTurnId:started.turnId,text:"请新建独立会话",composerText:"请新建独立会话"}),/等待本轮结束/);
 assert.equal(f.calls.filter(c=>c.method==="turn/steer").length,0);
 const input={text:"请新建一个独立会话",composerText:"请新建一个独立会话"};await f.service.queue("parent",started.turnId,input);assert.equal(f.service.queued("parent")?.input.composerText,input.composerText);await f.service.cancelQueue("parent");
 }finally{await f.service.dispose();await fs.rm(f.root,{recursive:true,force:true});}
});

test("新建普通聊天也在原线程内整理，不额外创建准备线程",async()=>{
 const f=await fixture();try{
 const started=await f.service.start({cwd:f.cwd});const count=f.calls.filter(c=>c.method==="thread/start").length;
 const snap=await naturalRound(f,"新建独立协作任务只读检查",intentId=>({intentId,action:"create",contract:f.contract}),"completed",started.thread.id);
 assert.equal(snap.pendingPreviews?.length,1);assert.equal(f.calls.filter(c=>c.method==="thread/start").length,count);
 }finally{await f.service.dispose();await fs.rm(f.root,{recursive:true,force:true});}
});
test("已接续主控保留来源与原权限，在同一线程整理下一次移交",async()=>{
 const f=await fixture();try{
 const preview=await f.service.prepareCollaboration("parent",{action:"controller-handoff",operationId:"natural-first-handoff",summary:"原工作已完成",nextStep:"继续核对",unresolvedOperations:[]});
 const result=await f.service.confirmCollaboration("parent",f.signInput("parent",{operationId:"natural-first-confirm",previewId:preview.previewId,expectedContractHash:preview.contractHash,confirmed:true}));assert.equal(result.kind,"controller-handoff");
 if(result.kind!=="controller-handoff")throw new Error("主控未接续");
 const id=result.controllerThreadId;f.finish(id);f.client.emit("event",{method:"turn/completed",params:{threadId:id,turn:f.turns.get(id)!.at(-1)},connectionNonce:f.client.connectionNonce});
 const count=f.calls.filter(c=>c.method==="thread/start").length;
 const snap=await naturalRound(f,"请移交主控给新会话",intentId=>({intentId,action:"controller-handoff",summary:"接续进度",nextStep:"继续核对",unresolvedOperations:[]}),"completed",id,true);
 assert.equal(snap.pendingPreviews?.[0]?.action,"controller-handoff");assert.equal(f.calls.filter(c=>c.method==="thread/start").length,count);
 const call=f.calls.filter(c=>c.method==="turn/start"&&c.params.threadId===id).at(-1)!;assert.equal(call.params.approvalPolicy,"never");assert.equal((call.params.input as unknown[]).length,2);
 }finally{await f.service.dispose();await fs.rm(f.root,{recursive:true,force:true});}
});

test("运行中排队的明确创建原文保留，前轮结束后在原线程整理",async()=>{
 const f=await fixture();try{
 const first=await f.service.startTurn("parent",{text:"先读取目录",composerText:"先读取目录"});
 await f.service.queue("parent",first.turnId,{text:"请新建一个独立会话\n\n引用：仅供读取",composerText:"请新建一个独立会话"});
 f.finish("parent");f.client.emit("event",{method:"turn/completed",params:{threadId:"parent",turn:f.turns.get("parent")!.at(-1)},connectionNonce:f.client.connectionNonce});
 let snapshot=await f.service.readCollaboration("parent");for(let n=0;n<100&&!snapshot.intents?.length;n++){await new Promise<void>(resolve=>setTimeout(resolve,10));snapshot=await f.service.readCollaboration("parent");}
 assert.equal(snapshot.intents?.[0]?.userText,"请新建一个独立会话");
 assert.equal(f.calls.filter(c=>c.method==="thread/start").length,0);assert.equal(f.service.queued("parent"),null);
 }finally{await f.service.dispose();await fs.rm(f.root,{recursive:true,force:true});}
});

test("历史展示身份独立持久保留，第21次后仍能净化第一轮",async()=>{
 const f=await fixture();try{let firstTurn="";
 for(let n=0;n<21;n++){const snap=await naturalRound(f,"请新建一个独立会话检查文件",intentId=>({intentId,action:"create",contract:f.contract}));if(n===0)firstTurn=snap.display![0]!.turnId;await f.service.cancelCollaborationPreview("parent",{previewId:snap.pendingPreviews!.at(-1)!.previewId});}
 const snapshot=await f.service.readCollaboration("parent");assert.equal(snapshot.intents?.length,20);assert.equal(snapshot.display?.length,21);assert.ok(snapshot.display?.some(item=>item.turnId===firstTurn));assert.ok(!snapshot.intents?.some(item=>item.turnId===firstTurn));
 await f.service.dispose();const reopened=f.make();try{assert.ok((await reopened.readCollaboration("parent")).display?.some(item=>item.turnId===firstTurn));}finally{await reopened.dispose();}
 }finally{await f.service.dispose();await fs.rm(f.root,{recursive:true,force:true});}
});
test("程序预填保持参考身份，后追加的本人明确请求才整理范围",async()=>{
 const f=await fixture();try{
 const inserted="请新建一个独立会话检查材料";
 await f.service.startTurn("parent",{text:inserted,composerSource:{text:inserted,userRanges:[]}});
 assert.equal((await f.service.readCollaboration("parent")).intents?.length,0);
 assert.deepEqual(f.calls.findLast(c => c.method === "turn/start")!.params.input, [
   { type: "text", text: "（本轮仅附加资料）" },
   { type: "text", text: inserted },
 ]);
 f.finish("parent");f.client.emit("event",{method:"turn/completed",params:{threadId:"parent",turn:f.turns.get("parent")!.at(-1)},connectionNonce:f.client.connectionNonce});
 const manual="请新建一个独立会话只读核对",full=inserted+"\n"+manual;
 await f.service.startTurn("parent",{text:full,composerSource:{text:full,userRanges:[{start:inserted.length+1,end:full.length}]}});
 const snapshot=await f.service.readCollaboration("parent");assert.equal(snapshot.intents?.length,1);assert.equal(snapshot.display?.[0]?.userText,full);
 const parts = f.calls.findLast(c => c.method === "turn/start")!.params.input as Array<{ type: string; text: string }>;
 assert.equal(parts.length, 3);
 assert.deepEqual(parts.slice(0, 2), [
   { type: "text", text: manual },
   { type: "text", text: inserted + "\n" },
 ]);
 assert.match(parts[2]!.text,/本人输入原文="请新建一个独立会话只读核对"/);
 }finally{await f.service.dispose();await fs.rm(f.root,{recursive:true,force:true});}
});
test("文本加工和过去叙述只得到可选上下文，不登记协作意图",async()=>{
 for(const raw of ["请把这句话翻译成英文：新建一个会话","我昨天新建一个会话失败了"]){const f=await fixture();try{
 await f.service.startTurn("parent",{text:raw,composerText:raw});assert.equal((await f.service.readCollaboration("parent")).intents?.length,0);assert.equal((f.calls.filter(c=>c.method==="turn/start").at(-1)!.params.input as unknown[]).length,2);assert.equal(f.calls.filter(c=>c.method==="thread/start").length,0);
 }finally{await f.service.dispose();await fs.rm(f.root,{recursive:true,force:true});}}
});

test("自然范围卡一次领取持久化且绑定操作，领取本身没有执行权限",async()=>{
 const f=await fixture();try{const snapshot=await naturalRound(f,"请新建独立会话只读检查",intentId=>({intentId,action:"create",contract:f.contract})),preview=snapshot.pendingPreviews![0]!;
 const input={previewId:preview.previewId,operationId:"natural-claimed-op",expectedContractHash:preview.contractHash};
 await assert.rejects(f.service.claimCollaborationPreview("parent",{...input,expectedContractHash:"foreign"}),/范围卡/);
 await assert.rejects(f.confirm("parent",{...input,confirmed:true}),/尚未领取/);
 await f.service.claimCollaborationPreview("parent",input);assert.equal((await f.service.readCollaboration("parent")).pendingPreviews?.length,0);assert.equal((await f.service.readCollaboration("parent")).claimedPreviews?.length,1);assert.equal(f.calls.filter(c=>c.method==="thread/start").length,0);
 await assert.rejects(f.service.claimCollaborationPreview("parent",input),/已领取/);await assert.rejects(f.service.claimCollaborationPreview("parent",{...input,operationId:"other-op"}),/已领取/);
 await assert.rejects(f.confirm("parent",{...input,operationId:"other-op",confirmed:true}),/操作身份不匹配/);
 await assert.rejects(f.service.confirmCollaboration("parent",{...input,confirmed:true}),/桌面确认/);
 const result=await f.confirm("parent",{...input,confirmed:true});assert.equal(result.executorThreadId?.startsWith("child-"),true);
 }finally{await f.service.dispose();await fs.rm(f.root,{recursive:true,force:true});}
});

async function claimTestHttp(service:ConversationService){
 const {createServer}=await import("node:http");
 const {createConversationsRouter}=await import("../../../server/src/routes/conversations.js");
 let app!:ReturnType<typeof createConversationsRouter>,origin="";
 const server=createServer(async(req,res)=>{
  try{
   const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));
   const headers=new Headers();for(const [key,value]of Object.entries(req.headers))if(value)headers.set(key,Array.isArray(value)?value.join(","):value);
   const response=await app.fetch(new Request(origin+req.url,{method:req.method,headers,...(req.method!=="GET"&&req.method!=="HEAD"?{body:Buffer.concat(chunks).toString()}: {})}));
   res.writeHead(response.status,Object.fromEntries(response.headers.entries()));res.end(Buffer.from(await response.arrayBuffer()));
  }catch(error){res.writeHead(500);res.end(JSON.stringify({error:String(error)}));}
 });
 await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));const port=(server.address() as {port:number}).port;origin=`http://127.0.0.1:${port}`;
 app=createConversationsRouter(service,{} as import("./workbench-service.js").WorkbenchService,{port,sessionToken:"claim-fixture-token"});
 return {origin,close:()=>new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()))};
}
async function freshClaimRenderer(origin:string,mode:string){
 const {execFile}=await import("node:child_process"),{promisify}=await import("node:util");
 const child=await promisify(execFile)(process.execPath,["--import","tsx",new URL("./conversation-claim-renderer.fixture.ts",import.meta.url).pathname],{cwd:new URL("../../../",import.meta.url).pathname,env:Object.fromEntries(Object.entries({...process.env,CLAIM_TEST_ORIGIN:origin,CLAIM_TEST_MODE:mode}).filter(([key])=>key!=="NODE_TEST_CONTEXT")),timeout:10000});
 const result=JSON.parse(child.stdout.split("\n").find(line=>line.startsWith("CLAIM_RENDERER="))!.slice("CLAIM_RENDERER=".length));console.log("FRESH_CLAIM_PROCESS="+JSON.stringify(result));return result as {claims:number;confirms:number;cancels:number;pending:number;claimed:number;initialStorageEntries:number};
}
test("不同origin的两个独立renderer与新服务不重复确认同一已领取预览",async context=>{
 for(const mode of ["cancel-ack-lost","claim-ack-lost"] as const)await context.test(mode,async()=>{
  const f=await fixture();let reopened:ConversationService|undefined,first:Awaited<ReturnType<typeof claimTestHttp>>|undefined,second:Awaited<ReturnType<typeof claimTestHttp>>|undefined;
  try{
   const initial=await naturalRound(f,"请新建独立会话只读检查",intentId=>({intentId,action:"create",contract:f.contract}));const previewId=initial.pendingPreviews![0]!.previewId;
   first=await claimTestHttp(f.service);const before=await freshClaimRenderer(first.origin,mode);assert.equal(before.initialStorageEntries,0);assert.equal(before.claims,1);assert.equal(before.confirms,mode==="cancel-ack-lost"?1:0);
   await f.service.dispose();reopened=f.make();second=await claimTestHttp(reopened);assert.notEqual(first.origin,second.origin);await first.close();first=undefined;
   const after=await freshClaimRenderer(second.origin,mode);assert.equal(after.initialStorageEntries,0);assert.equal(after.pending,0);assert.equal(after.claimed,1);assert.equal(after.claims,0);assert.equal(after.confirms,0);
   assert.equal((await reopened.readCollaborationPreview("parent",previewId)).claim?.operationId!==undefined,true);
   const next=await naturalRound({...f,service:reopened},"请新建独立会话只读检查其他文件",intentId=>({intentId,action:"create",contract:f.contract}));assert.equal(next.pendingPreviews?.length,1);assert.notEqual(next.pendingPreviews![0]!.previewId,previewId);
  }finally{await second?.close();await first?.close();await reopened?.dispose();await f.service.dispose();await fs.rm(f.root,{recursive:true,force:true});}
 });
});


test("先给背景和换说法经同轮语义建议生成创建或主控交接卡", async () => {
 for (const action of ["create", "controller-handoff"] as const) {
  const f = await fixture(); try {
   const raw = action === "create" ? "当前聊天太长了，另找一个独立聊天负责只读检查，帮我整理它的任务范围。" : "工作已到下一阶段，让新的聊天承接当前主控责任，整理交接范围。";
   const snapshot = await naturalRound(f, raw, intentId => action === "create" ? {intentId, action, contract:f.contract} : {intentId, action, summary:"已完成读取",nextStep:"继续核对",unresolvedOperations:[]});
   assert.equal(snapshot.pendingPreviews?.[0]?.action ?? "create", action, JSON.stringify(snapshot.intents));
   assert.equal(snapshot.intents?.[0]?.state, "ready");
   assert.equal(f.calls.filter(c=>c.method==="thread/start").length,0);
   await assert.rejects(f.service.confirmCollaboration("parent", {operationId:"semantic-no-consent",previewId:snapshot.pendingPreviews![0]!.previewId,expectedContractHash:snapshot.pendingPreviews![0]!.contractHash,confirmed:true}), /桌面确认/);
  } finally { await f.service.dispose(); await fs.rm(f.root,{recursive:true,force:true}); }
 }
});

test("可选语义整理没有协议时普通回复正常结束，不伪造失败任务", async () => {
 for (const raw of ["你好", "文档提到另开聊天，请翻译这段话", "请新建一个会话，但范围还需要讨论"]) {
  const f=await fixture(); try {
   await f.service.startTurn("parent",{text:raw,composerSource:{text:raw,userRanges:[{start:0,end:raw.length}]}});
   let armed=false;
   let release!:()=>void;
   const updated=new Promise<void>(resolve=>{release=resolve;});
   const off=f.service.onEvent("parent",event=>{if(armed&&event.method==="conversation/collaborationUpdated")release();});
   armed=true;f.finish("parent");
   f.client.emit("event",{method:"turn/completed",params:{threadId:"parent",turn:f.turns.get("parent")!.at(-1)},connectionNonce:f.client.connectionNonce});
   await updated;off();
   const snapshot=await f.service.readCollaboration("parent");
   assert.equal(snapshot.intents?.length,0);assert.equal(snapshot.pendingPreviews?.length,0);assert.equal(snapshot.tasks.length,0);
   assert.equal(f.calls.filter(c=>c.method==="thread/start").length,0);
  } finally {await f.service.dispose();await fs.rm(f.root,{recursive:true,force:true});}
 }
});


test("evidence service: real verification binds files and refresh invalidates only changed facts", async () => {
  const f = await fixture();
  try {
    const result = path.join(f.cwd, "result.md");
    f.contract.resultLocations = [result];
    const t = await f.create(); await fs.writeFile(result, "real output"); f.finish(t.executorThreadId!);
    const ended = (await f.service.readCollaboration("parent")).tasks[0]!;
    const accepted = await f.service.verifyCollaboration("parent", t.taskId, { operationId: "evidence-verify", expectedRevision: ended.revision, accepted: true, evidenceRefs: [result] });
    assert.equal(accepted.evidenceAudit?.reuse.state, "applicable");
    assert.equal(accepted.evidenceAudit?.results[0]?.state, "verified");
    f.client.connectionNonce = "connection-two";
    let reread = (await f.service.readCollaboration("parent")).tasks[0]!;
    assert.equal(reread.evidenceAudit?.reuse.state, "applicable");
    await fs.writeFile(result, "changed output");
    reread = (await f.service.readCollaboration("parent")).tasks[0]!;
    assert.equal(reread.evidenceAudit?.reuse.state, "invalidated"); assert.equal(reread.reviewState, "accepted");
    assert.equal(f.calls.filter(call => call.method === "thread/start").length, 1);
  } finally { await f.service.dispose(); }
});
test("evidence service: text review and legacy acceptance preserve the human layer", async () => {
  const f = await fixture();
  try {
    const t = await f.create(); f.finish(t.executorThreadId!);
    const ended = (await f.service.readCollaboration("parent")).tasks[0]!;
    const accepted = await f.service.verifyCollaboration("parent", t.taskId, { operationId: "evidence-manual", expectedRevision: ended.revision, accepted: true, evidenceRefs: ["人工阅读原生回复"] });
    assert.equal(accepted.evidenceAudit?.reuse.state, "unverified");
    assert.equal((await f.service.readCollaboration("parent")).tasks[0]!.evidenceAudit?.reuse.state, "unverified");
    const store = new ConversationCollaborationStore(path.join(f.root, "codex-managed-conversation-collaboration.json"));
    // The existing ledger's optional fields are compatible with old accepted rows.
    const history = await store.read();
    if (history.tasks.length) { await store.update(state => { delete state.tasks[0]!.evidenceAudit; }); assert.equal((await f.service.readCollaboration("parent")).tasks[0]!.reviewState, "accepted"); }
  } finally { await f.service.dispose(); }
});


test("evidence service: native completed event audits the real host parent and child report", async () => {
  const f = await fixture(); const t = await f.create(); f.finish(t.executorThreadId!);
  const options = f.service.options; await f.service.dispose();
  const { EchoSyncAuditService } = await import("./echo-sync-audit.js");
  const audit = new EchoSyncAuditService(f.root);
  const linksFile = path.join(f.root, "codex-managed-conversation-links.json");
  const links = JSON.parse(await fs.readFile(linksFile, "utf8"));
  const child = links.find((link: any) => link.threadId === t.executorThreadId);
  delete child.collaboration;
  const host = { kind: "tuyan-host", id: "host-task-one", requestId: "spawn-item", parentThreadId: "parent", parentTurnId: "parent-turn", name: "host", cwd: f.cwd, writableFiles: [], model: "gpt-6.2-sol", effort: "medium", turnId: t.currentTurnId, status: "completed" };
  child.hostTask = host;
  await fs.writeFile(linksFile, JSON.stringify(links));
  const parent = f.turns.get("parent")![0]!;
  parent.items!.push({ id: "native-report", type: "dynamicToolCall", tool: "tuyan_read_task", arguments: { taskId: host.id }, success: true, contentItems: [{ type: "inputText", text: JSON.stringify({ task: host, childThreadId: child.threadId, result: "实际结果" }) }] });
  const service = new ConversationService(f.root, f.client as unknown as CodexConversationClient, undefined, { ...options, syncAudit: audit });
  try {
    f.client.emit("event", { method: "turn/completed", params: { threadId: "parent", turn: { id: "parent-turn", status: "completed" } } });
    let result = await audit.read("parent");
    for (let n = 0; n < 100 && !result; n++) { await new Promise(resolve => setTimeout(resolve, 5)); result = await audit.read("parent"); }
    assert.equal(result?.checks.find(check => check.id === "host-execution")?.state, "passed");
    assert.equal(result?.hostTasks?.[0]?.context?.model, "gpt-6.2-sol");
    assert.deepEqual(result?.hostTasks?.[0]?.reportItemIds, ["native-report"]);
    assert.equal(result?.hostTasks?.[0]?.turnId, t.currentTurnId);
  } finally { await service.dispose(); }
});

async function handoffController(f: Awaited<ReturnType<typeof fixture>>, from: string, op: string) {
  const p = await f.service.prepareCollaboration(from, { action: "controller-handoff", operationId: `prepare-${op}`, summary: "管理既有宿主任务", nextStep: "按原编号接续", unresolvedOperations: [] });
  const result = await f.service.confirmCollaboration(from, f.signInput(from, { operationId: `confirm-${op}`, previewId: p.previewId, expectedContractHash: p.contractHash, confirmed: true }));
  assert.equal(result.kind, "controller-handoff");
  if (result.kind !== "controller-handoff") throw new Error("未接管主控");
  return { preview: p, result, next: result.controllerThreadId };
}

test("宿主接续修复：登记项目及可信旧孩子纳入，外项目和缺父身份拒绝", async () => {
  for (const mode of ["new", "legacy", "foreign", "missing-parent"] as const) {
    const f = await fixture(true);
    let service = f.service;
    try {
      const host = await f.spawnHost();
      const file = path.join(f.root, "codex-managed-conversation-links.json");
      const links = JSON.parse(await fs.readFile(file, "utf8"));
      const child = links.find((link: any) => link.hostTask?.id === host.id);
      if (mode === "new") assert.equal(child.projectId, "registered-project");
      else {
        delete child.projectId;
        if (mode === "foreign") child.projectId = "foreign";
        if (mode === "missing-parent") child.hostTask.parentThreadId = "missing";
        await fs.writeFile(file, JSON.stringify(links));
        await service.dispose(); service = f.make();
      }
      const p = await service.prepareCollaboration("parent", { action: "controller-handoff", operationId: `project-${mode}`, summary: "核对项目", nextStep: "接续", unresolvedOperations: [] });
      assert.equal(p.handoff?.hostTasks?.some(item => item.taskId === host.id) ?? false, mode === "new" || mode === "legacy");
      if (mode === "new" || mode === "legacy") {
        assert.equal(p.handoff!.hostTasks![0]!.projectId, "registered-project");
        const result = await service.confirmCollaboration("parent", f.signInput("parent", { operationId: `confirm-${mode}`, previewId: p.previewId, expectedContractHash: p.contractHash, confirmed: true }));
        assert.equal(result.kind, "controller-handoff");
        if (result.kind !== "controller-handoff") throw new Error("未接管主控");
        const read = f.toolResult(await f.callTool(result.controllerThreadId, f.turns.get(result.controllerThreadId)!.at(-1)!.id, "tuyan_read_task", { taskId: host.id, wait: false }));
        assert.equal(read.task.id, host.id); assert.equal(read.childThreadId, child.threadId); assert.equal(read.task.turnId, host.turnId);
        // Runtime authorization must also reject a project changed after confirmation.
        const current = JSON.parse(await fs.readFile(file, "utf8"));
        current.find((link: any) => link.hostTask?.id === host.id).projectId = "foreign";
        await fs.writeFile(file, JSON.stringify(current)); await service.dispose(); service = f.make();
        const started = await service.startTurn(result.controllerThreadId, { text: "读取原任务" });
        const denied = await f.callTool(result.controllerThreadId, started.turnId, "tuyan_read_task", { taskId: host.id, wait: false });
        assert.equal(denied.success, false);
      }
    } finally { await service.dispose(); }
  }
});

test("宿主接续修复：主控空闲和服务恢复后的晚到结果使用目标回合", async () => {
  for (const reopen of [false, true]) {
    const f = await fixture(); let service = f.service;
    try {
      const host = await f.spawnHost();
      const { next } = await handoffController(f, "parent", `late-${reopen}`);
      const targetTurn = f.turns.get(next)!.at(-1)!.id;
      f.completeTurn(next);
      if (reopen) { await service.dispose(); service = f.make(); await service.readCollaboration(next); }
      const child = JSON.parse(await fs.readFile(path.join(f.root, "codex-managed-conversation-links.json"), "utf8")).find((link: any) => link.hostTask?.id === host.id);
      const seen: any[] = [];
      service.onEvent(next, event => { if (event.method === "conversation/hostTaskUpdated") seen.push(event.params); });
      f.finish(child.threadId); f.completeTurn(child.threadId);
      for (let n = 0; n < 200 && !seen.length; n++) await new Promise(resolve => setTimeout(resolve, 5));
      assert.equal(seen.length, 1); assert.equal(seen[0].threadId, next); assert.equal(seen[0].turnId, targetTurn); assert.equal(seen[0].childTurnId, host.turnId);
    } finally { await service.dispose(); }
  }
});

test("宿主接续修复：刷新读取及身份失败送当前主控并保留孩子来源", async () => {
  for (const failure of ["read", "identity"] as const) {
    const f = await fixture();
    try {
      const host = await f.spawnHost(); const { next } = await handoffController(f, "parent", `error-${failure}`);
      const child = JSON.parse(await fs.readFile(path.join(f.root, "codex-managed-conversation-links.json"), "utf8")).find((link: any) => link.hostTask?.id === host.id);
      const seen: any[] = [], old: any[] = [];
      f.service.onEvent(next, event => { if (event.method === "conversation/hostTaskUpdated") seen.push(event.params); });
      f.service.onEvent("parent", event => { if (event.method === "conversation/hostTaskUpdated") old.push(event.params); });
      seen.length = 0; old.length = 0; // Subscribing replays earlier buffered events.
      if (failure === "read") f.threads.delete(child.threadId);
      else f.threads.get(child.threadId)!.cwd = path.join(f.cwd, "wrong");
      f.client.emit("event", { method: "turn/completed", connectionNonce: f.client.connectionNonce, params: { threadId: child.threadId, turn: { id: host.turnId, status: "completed" } } });
      for (let n = 0; n < 200 && !seen.length; n++) await new Promise(resolve => setTimeout(resolve, 5));
      assert.equal(seen.length, 1); assert.equal(old.length, 0); assert.equal(seen[0].childTurnId, host.turnId);
      assert.equal(seen[0].parentThreadId, "parent"); assert.equal(seen[0].parentTurnId, host.parentTurnId);
      assert.equal(seen[0].item.status, "errored"); assert.ok(seen[0].item.error);
    } finally { await f.service.dispose(); }
  }
});

test("宿主任务随完成主控接续保留原编号，晚到结果送给新主控，旧主控不能变更", async () => {
  const f = await fixture();
  try {
    const host = await f.spawnHost();
    const child = [...JSON.parse(await fs.readFile(path.join(f.root, "codex-managed-conversation-links.json"), "utf8")) as Array<{ threadId: string; hostTask?: { id: string } }>].find(link => link.hostTask?.id === host.id)!;
    const { preview, next } = await handoffController(f, "parent", "host-one");
    assert.ok(preview.handoff?.hostTasks?.some(item => item.taskId === host.id && item.childThreadId === child.threadId && item.parentThreadId === "parent" && item.parentTurnId === host.parentTurnId && item.turnId === host.turnId));
    assert.match(preview.contract.goal, new RegExp(host.id));
    assert.equal(preview.handoff?.summary, "管理既有宿主任务");
    const snap = await f.service.readCollaboration(next);
    assert.ok(snap.hostTasks?.some(item => item.taskId === host.id && item.parentThreadId === "parent"));
    const starts = f.calls.filter(c => c.method === "thread/start").length;
    const read = f.toolResult(await f.callTool(next, f.turns.get(next)!.at(-1)!.id, "tuyan_read_task", { taskId: host.id, wait: false }));
    assert.equal(read.task.id, host.id); assert.equal(read.task.parentThreadId, "parent"); assert.equal(read.task.parentTurnId, host.parentTurnId);
    assert.equal(read.childThreadId, child.threadId); assert.equal(read.task.turnId, host.turnId);
    assert.equal(f.calls.filter(c => c.method === "thread/start").length, starts);
    const seen: Array<{ threadId: unknown; turnId: unknown; childTurnId: unknown }> = [];
    f.service.onEvent(next, event => { if (event.method === "conversation/hostTaskUpdated") seen.push({ threadId: event.params.threadId, turnId: event.params.turnId, childTurnId: event.params.childTurnId }); });
    f.finish(child.threadId);
    f.client.emit("event", { method: "turn/completed", connectionNonce: f.client.connectionNonce, params: { threadId: child.threadId, turn: { id: host.turnId, status: "completed" } } });
    for (let n = 0; n < 200 && !seen.length; n++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.deepEqual(seen, [{ threadId: next, turnId: f.turns.get(next)!.at(-1)!.id, childTurnId: host.turnId }]);
    await assert.rejects(f.service.startTurn("parent", { text: "旧主控继续派发" }), /已经交出责任/);
    const denied = await f.callTool("parent", f.turns.get("parent")!.at(-1)!.id, "tuyan_spawn_task", { name: "伪造", message: "不应创建", writableFiles: [] });
    assert.equal(denied.success, false); assert.match(String((denied.contentItems as { text: string }[])[0]?.text ?? denied), /失效|交出|核实|有效父/);
    assert.equal(f.calls.filter(c => c.method === "thread/start").length, starts);
  } finally { await f.service.dispose(); }
});

test("连续移交逐边授权；缺快照、伪造、跨项目、身份变化、未知移交与 stop 竞态均拒绝", async () => {
  const f = await fixture();
  try {
    const host = await f.spawnHost();
    const { next: b } = await handoffController(f, "parent", "b");
    f.completeTurn(b);
    const { next: c } = await handoffController(f, b, "c");
    const readC = f.toolResult(await f.callTool(c, f.turns.get(c)!.at(-1)!.id, "tuyan_read_task", { taskId: host.id, wait: false }));
    assert.equal(readC.task.id, host.id); assert.equal(readC.task.parentThreadId, "parent");
    f.completeTurn(c);
    const bTurn = await f.service.startTurn(b, { text: "已退休主控变更" }).then(r => r.turnId).catch(() => "");
    if (bTurn) {
      const stopB = await f.callTool(b, bTurn, "tuyan_stop_task", { taskId: host.id });
      assert.equal(stopB.success, false);
    } else {
      await assert.rejects(f.service.startTurn(b, { text: "已退休主控变更" }), /已经交出责任|尚未核实/);
    }
    const forged = await f.callTool(c, f.turns.get(c)!.at(-1)!.id, "tuyan_read_task", { taskId: "missing-task", wait: false });
    assert.equal(forged.success, false);
  } finally { await f.service.dispose(); }

  const cross = await fixture();
  try {
    const host = await cross.spawnHost();
    const linksFile = path.join(cross.root, "codex-managed-conversation-links.json");
    const links = JSON.parse(await fs.readFile(linksFile, "utf8")) as Array<{ hostTask?: { id: string; cwd?: string }; cwd?: string; projectId?: string }>;
    const child = links.find(link => link.hostTask?.id === host.id)!;
    child.cwd = path.join(os.tmpdir(), "host-task-foreign-project");
    child.hostTask!.cwd = child.cwd;
    child.projectId = "foreign-project";
    await fs.writeFile(linksFile, JSON.stringify(links));
    await cross.service.dispose();
    const reopened = cross.make();
    const p = await reopened.prepareCollaboration("parent", { action: "controller-handoff", operationId: "prepare-cross", summary: "跨项目", nextStep: "核对", unresolvedOperations: [] });
    assert.match(p.contract.goal, /未纳管/);
    assert.equal(p.handoff?.hostTasks?.some(item => item.taskId === host.id) ?? false, false);
    const result = await reopened.confirmCollaboration("parent", cross.signInput("parent", { operationId: "confirm-cross", previewId: p.previewId, expectedContractHash: p.contractHash, confirmed: true }));
    if (result.kind !== "controller-handoff") throw new Error("未接管主控");
    const next = result.controllerThreadId;
    const denied = await cross.callTool(next, cross.turns.get(next)!.at(-1)!.id, "tuyan_read_task", { taskId: host.id, wait: false });
    assert.equal(denied.success, false);
    await reopened.dispose();
  } catch (error) {
    await cross.service.dispose().catch(() => {});
    throw error;
  }

  const missing = await fixture();
  try {
    const host = await missing.spawnHost();
    const p = await missing.service.prepareCollaboration("parent", { action: "controller-handoff", operationId: "prepare-old", summary: "旧快照", nextStep: "核对", unresolvedOperations: [] });
    const store = new ConversationCollaborationStore(path.join(missing.root, "codex-managed-conversation-collaboration.json"));
    let hash = p.contractHash;
    await store.update(state => {
      const preview = state.previews.find(item => item.previewId === p.previewId)!;
      delete preview.handoff!.hostTasks;
      hash = collaborationHash({ action: preview.action, contract: preview.contract, handoff: preview.handoff });
      preview.contractHash = hash;
    });
    const result = await missing.service.confirmCollaboration("parent", missing.signInput("parent", { operationId: "confirm-old", previewId: p.previewId, expectedContractHash: hash, confirmed: true }));
    if (result.kind !== "controller-handoff") throw new Error("未接管主控");
    const next = result.controllerThreadId;
    const denied = await missing.callTool(next, missing.turns.get(next)!.at(-1)!.id, "tuyan_read_task", { taskId: host.id, wait: false });
    assert.equal(denied.success, false); assert.match(String((denied.contentItems as { text: string }[])[0]?.text ?? denied), /确认范围|不属于|快照|未列入/);
  } finally { await missing.service.dispose(); }

  const identity = await fixture();
  try {
    const host = await identity.spawnHost();
    const p = await identity.service.prepareCollaboration("parent", { action: "controller-handoff", operationId: "prepare-identity", summary: "身份变化", nextStep: "核对", unresolvedOperations: [] });
    const linksFile = path.join(identity.root, "codex-managed-conversation-links.json");
    const links = JSON.parse(await fs.readFile(linksFile, "utf8")) as Array<{ hostTask?: { id: string; turnId?: string } }>;
    const child = links.find(link => link.hostTask?.id === host.id)!;
    child.hostTask!.turnId = "mutated-turn";
    await fs.writeFile(linksFile, JSON.stringify(links));
    await identity.service.dispose();
    const reopened = identity.make();
    await assert.rejects(reopened.confirmCollaboration("parent", identity.signInput("parent", { operationId: "confirm-identity", previewId: p.previewId, expectedContractHash: p.contractHash, confirmed: true })), /稳定身份|请重新准备|交接状态/);
    await reopened.dispose();
  } catch (error) {
    await identity.service.dispose().catch(() => {});
    throw error;
  }

  const failed = await fixture();
  try {
    const host = await failed.spawnHost();
    const p = await failed.service.prepareCollaboration("parent", { action: "controller-handoff", operationId: "prepare-fail", summary: "失败移交", nextStep: "核对", unresolvedOperations: [] });
    failed.failCreate();
    await assert.rejects(failed.service.confirmCollaboration("parent", failed.signInput("parent", { operationId: "confirm-fail", previewId: p.previewId, expectedContractHash: p.contractHash, confirmed: true })), /响应丢失/);
    const snap = await failed.service.readCollaboration("parent");
    assert.equal(snap.handoffs!.find(item => item.previewId === p.previewId)!.transfer!.state, "unknown");
    assert.ok(snap.hostTasks?.some(item => item.taskId === host.id && item.parentThreadId === "parent"));
    await assert.rejects(failed.service.startTurn("parent", { text: "失败后原主控仍在" }), /交接尚未核实|已经交出/);
  } finally { await failed.service.dispose(); }

  const race = await fixture();
  try {
    const host = await race.spawnHost();
    const { next: b } = await handoffController(race, "parent", "race-b");
    race.completeTurn(b);
    const p = await race.service.prepareCollaboration(b, { action: "controller-handoff", operationId: "prepare-race", summary: "竞态", nextStep: "继续", unresolvedOperations: [] });
    const input = race.signInput(b, { operationId: "confirm-race", previewId: p.previewId, expectedContractHash: p.contractHash, confirmed: true });
    const interrupts = race.calls.filter(c => c.method === "turn/interrupt").length;
    const gate = race.holdNative(), confirming = race.service.confirmCollaboration(b, input); await gate.started;
    const stopping = race.service.interrupt(b);
    gate.release();
    const settled = await Promise.allSettled([confirming, stopping]);
    assert.equal(settled[0]!.status, "fulfilled");
    assert.equal(race.calls.filter(c => c.method === "turn/interrupt").length, interrupts);
  } finally { await race.service.dispose(); }
});


test("主控 MCP 隔离：新主控创建关闭全部声明并保留原收窄权限", async () => {
  const f = await fixture(false, true);
  try {
    const { next } = await handoffController(f, "parent", "mcp-create");
    const started = f.calls.find(c => c.method === "thread/start")!.params;
    const config = started.config as Record<string, unknown>;
    for (const name of f.mcpNames) assert.equal(config[`mcp_servers.${JSON.stringify(name)}.enabled`], false);
    assert.equal(started.approvalPolicy, "never");
    assert.match(String(started.permissions), /^tuyan-controller-/);
    assert.equal(f.calls.filter(c => c.method === "turn/start" && c.params.threadId === next).length, 1);
    await assert.rejects(f.service.startTurn("parent", { text: "旧主控继续" }), /已经交出责任/);
  } finally { await f.service.dispose(); }
});

test("主控 MCP 隔离：服务重开后 resume 独立关闭全部声明再启动回合", async () => {
  const f = await fixture();
  let reopened: ConversationService | undefined;
  try {
    const { next } = await handoffController(f, "parent", "mcp-resume");
    f.completeTurn(next);
    // Existing C has no exposed tools; newly inherited declarations must be disabled again on resume.
    f.enableInheritedMcp();
    await f.service.dispose(); reopened = f.make();
    const before = f.calls.filter(c => c.method === "turn/start" && c.params.threadId === next).length;
    await reopened.startTurn(next, { text: "继续当前项目" });
    const resumed = f.calls.filter(c => c.method === "thread/resume" && c.params.threadId === next).at(-1)!.params;
    for (const name of f.mcpNames) assert.equal((resumed.config as Record<string, unknown>)[`mcp_servers.${JSON.stringify(name)}.enabled`], false);
    assert.equal(resumed.approvalPolicy, "never"); assert.match(String(resumed.permissions), /^tuyan-controller-/);
    assert.equal(f.calls.filter(c => c.method === "turn/start" && c.params.threadId === next).length, before + 1);
  } finally { await (reopened ?? f.service).dispose(); }
});

test("主控 MCP 隔离：创建或 resume 关闭后仍暴露真实工具就拒绝启动目标回合", async () => {
  for (const phase of ["start", "resume"] as const) {
    const f = await fixture(false, true);
    try {
      let target: string | undefined;
      if (phase === "resume") {
        target = (await handoffController(f, "parent", "mcp-residual-resume")).next;
        f.completeTurn(target);
      }
      f.forceMcpResidual(phase);
      const before = f.calls.filter(c => c.method === "turn/start" && (target ? c.params.threadId === target : c.params.threadId !== "parent")).length;
      if (target) await assert.rejects(f.service.startTurn(target, { text: "不能启动" }), /外部工具/);
      else await assert.rejects(handoffController(f, "parent", "mcp-residual-start"), /外部工具/);
      assert.equal(f.calls.filter(c => c.method === "turn/start" && (target ? c.params.threadId === target : c.params.threadId !== "parent")).length, before);
      const native = f.calls.filter(c => c.method === `thread/${phase}` && (target ? c.params.threadId === target : true)).at(-1)!.params;
      for (const name of f.mcpNames) assert.equal((native.config as Record<string, unknown>)[`mcp_servers.${JSON.stringify(name)}.enabled`], false);
    } finally { await f.service.dispose(); }
  }
});
