import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { CodexConversationClient } from "./codex-conversation-client.js";
import { ConversationRecoveryStore, recoveryText } from "./conversation-recovery.js";
import { ConversationService } from "./conversation-service.js";
import { CODEX_ENGINE_VERSION } from "./codex-engine-version.js";
import { PREPARATION_DISABLED_FEATURES } from "./knowledge-preparation.js";
import type { CodexThread, CodexTurn } from "./conversation-types.js";

class RecoveryEngine extends EventEmitter {
  runtime = { version: CODEX_ENGINE_VERSION };
  connectionNonce = "fixture-connection";
  nativeProcessId: number | undefined;
  threads = new Map<string, { thread: CodexThread; turns: CodexTurn[] }>();
  sends: Array<Record<string, unknown>> = [];
  responses: object[] = [];
  calls: Array<{method: string; params: Record<string, unknown>}> = [];
  resumeStatus = "idle";
  unsafePolicy = false;
  badFeatureDefaults = false;
  leakingTools = false;
  beforeResume?: () => Promise<void>;
  unsubscribeStatus = "unsubscribed";
  effectiveConfig: Record<string, unknown> = {features:{shell_tool:true,unified_exec:false},web_search:"cached",mcp_servers:{fixture:{command:"node",args:["fixture"],enabled:true},"with.dot":{command:"node",args:["fixture"],enabled:false}}};
  beforeStart?: () => Promise<void>;

  event(method: string, params: object, requestId?: string) {
    this.emit("event", { method, params, requestId, connectionNonce: this.connectionNonce });
  }

  async request(method: string, params: Record<string, unknown>) {
    this.calls.push({method,params});
    const id = String(params.threadId);
    const chat = this.threads.get(id)!;
    if (method === "thread/start") {
      const thread = { id: `chat-${this.threads.size + 1}`, cwd: params.cwd as string, modelProvider: "openai", status: { type: "idle" }, turns: [] };
      this.threads.set(thread.id, { thread, turns: [] });
      return { thread };
    }
    if (method === "thread/read") return { thread: { ...chat.thread, turns: chat.turns } };
    if (method === "thread/turns/list") return { data: chat.turns.slice().reverse().slice(0, Number(params.limit)) };
    if (method === "thread/unsubscribe") { if(this.unsubscribeStatus==="unsubscribed")chat.thread.status={type:"notLoaded"};return {status:this.unsubscribeStatus}; }
    if (method === "thread/resume") {
      await this.beforeResume?.();
      return { thread: { ...chat.thread, status: { type: this.resumeStatus } }, sandbox: {type:params.sandbox==='read-only'?'readOnly':'workspaceWrite',networkAccess:this.unsafePolicy},approvalPolicy:params.approvalPolicy??'on-request',approvalsReviewer:params.approvalsReviewer??'user' };
    }
    if (method === "config/read") return {config:this.effectiveConfig};
    if (method === "experimentalFeature/list") return {data:PREPARATION_DISABLED_FEATURES.map(name=>({name,enabled:this.badFeatureDefaults?'unknown':name==="shell_tool"||name==="view_image"})),nextCursor:null};
    if (method === "mcpServerStatus/list") return {data:[{tools:this.leakingTools?{external:{}}:{}}],nextCursor:null};
    if (method === "configRequirements/read") return { requirements: null };
    if (method === "permissionProfile/list") return { data: [{ id: ":read-only", allowed: true },{id:':workspace',allowed:true}] };
    if (method === "turn/interrupt") return {};
    if (method === "turn/start") {
      await this.beforeStart?.();
      this.sends.push(params);
      const turn = { id: `turn-${this.sends.length}`, status: "inProgress", items: [{ type: "userMessage", id: "input" }] };
      chat.turns.push(turn);
      chat.thread.status = { type: "active" };
      this.event("turn/started", { threadId: id, turn });
      return { turn };
    }
    throw new Error(`Unexpected method ${method}`);
  }

  respond(_threadId: string, _requestId: string, result: object) { this.responses.push(result); }
}

test("recovery rechecks the journal and native turn, skips stopped/completed chats and starts at most one safe continuation", async () => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "workbench-recovery-test-")));
  const journal = new ConversationRecoveryStore(path.join(dir, "conversation-recovery.json"));
  const engine = new RecoveryEngine();
  const processBeforeRestart = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
  const exited = once(processBeforeRestart, "exit");
  await once(processBeforeRestart, "spawn");
  engine.nativeProcessId = processBeforeRestart.pid;
  const makeService = () => new ConversationService(dir, engine as unknown as CodexConversationClient, undefined, { namespace: "codex-managed" });
  const original = makeService();
  try {
    const begin = async (text: string) => {
      const { thread } = await original.start({ cwd: dir });
      engine.beforeStart = async () => {
        const entry = (await journal.list()).find(row => row.threadId === thread.id);
        assert.equal(entry?.turnId, undefined, "intent is persisted before native send");
        assert.equal(entry?.processId, engine.nativeProcessId);
      };
      const { turnId } = await original.startTurn(thread.id, { text });
      engine.beforeStart = undefined;
      return { id: thread.id, turnId, ...engine.threads.get(thread.id)! };
    };
    const safe = await begin("整理一段文字");
    const running = await begin("分析一个问题");
    const stopped = await begin("主动停止");
    const completed = await begin("已经完成");
    const risky = await begin("处理后续");
    const ambiguous = await begin("未落盘的操作");
    await original.interrupt(stopped.id, stopped.turnId);
    completed.turns[0]!.status = "completed";
    engine.event("turn/completed", { threadId: completed.id, turn: { id: completed.turnId, status: "completed" } });
    risky.turns[0]!.items!.push({ type: "commandExecution", id: "tool" });
    engine.event("item/started", { threadId: risky.id, turnId: risky.turnId, item: { type: "commandExecution" } });
    risky.turns[0]!.status = "failed";
    engine.event("turn/completed", { threadId: risky.id, turn: { id: risky.turnId, status: "failed" } });
    ambiguous.turns[0]!.items = [];
    for (const chat of [safe, stopped, completed, risky, ambiguous]) chat.thread.status = { type: "notLoaded" };
    processBeforeRestart.kill("SIGKILL");
    assert.deepEqual(await exited, [null, "SIGKILL"]);
    engine.nativeProcessId = process.pid;
    const restarted = makeService();
    const candidates = await restarted.recoveryCandidates();
    const byThread = new Map(candidates.map(entry => [entry.threadId, entry]));
    assert.deepEqual(new Map(candidates.map(({ threadId, state }) => [threadId, state])), new Map([
      [safe.id, "ready"], [running.id, "running"], [risky.id, "review"], [ambiguous.id, "review"]
    ]));
    assert.equal(engine.sends.length, 6);
    await assert.rejects(restarted.resumeRecovery(byThread.get(running.id)!.id), /仍在运行/);
    const candidate = byThread.get(safe.id)!;
    engine.resumeStatus = "active";
    await assert.rejects(restarted.resumeRecovery(candidate.id), /无法安全续做/);
    engine.resumeStatus = "idle";
    engine.removeAllListeners("event");
    // Reopen with a fresh emitter subscription, like a restarted local service.
    const reopened = makeService();
    const attempts = await Promise.allSettled([reopened.resumeRecovery(candidate.id), reopened.resumeRecovery(candidate.id)]);
    assert.equal(attempts.filter(result => result.status === "fulfilled").length, 1);
    assert.equal(engine.sends.length, 7);
    const sent = engine.sends.at(-1)!;
    assert.equal(sent.threadId, safe.id);
    assert.equal(sent.permissions, ":read-only");
    assert.equal(sent.approvalPolicy, "on-request");
    assert.equal(sent.approvalsReviewer, "user");
    assert.deepEqual(sent.input, [{ type: "text", text: recoveryText }]);
    engine.event("item/tool/call", { threadId: safe.id, turnId: safe.turns.at(-1)!.id, tool: "tuyan_browser", arguments: {} }, "tool-request");
    assert.match(JSON.stringify(engine.responses.at(-1)), /续做首轮只能核对进度/);
    assert.equal((await reopened.recoveryCandidates()).some(row => row.id === candidate.id), false);
  } finally {
    if (processBeforeRestart.exitCode === null && processBeforeRestart.signalCode === null) processBeforeRestart.kill("SIGKILL");
    await exited;
  }
});

async function reviewFixture(status: CodexTurn['status'] = 'inProgress', processId?: number) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'workbench-review-recovery-')));
  const journal = new ConversationRecoveryStore(path.join(dir, 'conversation-recovery.json'));
  const engine = new RecoveryEngine();engine.nativeProcessId = process.pid;
  const make = () => new ConversationService(dir, engine as unknown as CodexConversationClient, undefined, {namespace:'codex-managed'});
  const original=make();const {thread}=await original.start({cwd:dir});const {turnId}=await original.startTurn(thread.id,{text:'上次待核对的处理'});
  const chat=engine.threads.get(thread.id)!;chat.thread.status={type:'notLoaded'};chat.turns[0]!.status=status;
  const entry=(await journal.list())[0]!;
  await journal.change(entry.id,row=>({...row,epoch:'legacy',review:true,processId}));
  const service=make();
  return {dir,journal,engine,service,make,chat,id:thread.id,turnId,entry:(await journal.list())[0]!};
}

test('需核对及legacy缺PID只发同会话只读核对，禁联网工具与提权；首轮后本人消息恢复普通配置',async()=>{
  const f=await reviewFixture();
  const registeredServers = {
    fixture: { command: 'node', args: ['fixture'], enabled: true },
    'with.dot': { command: 'node', args: ['fixture'], enabled: false, tool_timeout_sec: 12.5 }
  };
  f.engine.effectiveConfig.mcp_servers = {
    ...registeredServers, fixture: { ...registeredServers.fixture, tool_timeout_sec: null }
  };
  const before=await f.service.recoveryCandidates();assert.equal(before[0]?.state,'review');
  const {turnId}=await f.service.resumeRecovery(f.entry.id);
  assert.equal(f.engine.sends.length,2);
  const sent=f.engine.sends.at(-1)!;
  assert.equal(sent.threadId,f.id);assert.deepEqual(sent.sandboxPolicy,{type:'readOnly',networkAccess:false});
  assert.equal(Object.hasOwn(sent,'permissions'),false);assert.equal(sent.approvalPolicy,'on-request');
  assert.match(JSON.stringify(sent.input),/只依据本会话已保存的消息/);assert.match(JSON.stringify(sent.input),/保留未知/);
  const resumed=f.engine.calls.filter(c=>c.method==='thread/resume').at(-1)!;
  const config=resumed.params.config as Record<string,unknown>;
  assert.equal(config['features.shell_tool'],false);assert.equal(config['features.apps'],false);assert.equal((config.mcp_servers as any).fixture.enabled,false);assert.equal((config.mcp_servers as any).fixture.command,'node');assert.equal((config.mcp_servers as any)['with.dot'].enabled,false);assert.equal(config['mcp_servers."fixture".enabled'],undefined);
  assert.equal(config.web_search,'disabled');
  assert.deepEqual(config.mcp_servers, { ...registeredServers, fixture: { ...registeredServers.fixture, enabled: false } });
  f.engine.event('item/tool/call',{threadId:f.id,turnId,tool:'tuyan_browser',arguments:{}},'blocked-tool');
  assert.match(JSON.stringify(f.engine.responses.at(-1)),/续做首轮只能核对进度/);
  await assert.rejects(f.service.approve(f.id,'approval',{decision:'accept',connectionNonce:f.engine.connectionNonce}),/不能提升权限/);
  f.chat.turns.at(-1)!.status='completed';f.chat.thread.status={type:'idle'};
  f.engine.event('turn/completed',{threadId:f.id,turn:{id:turnId,status:'completed'}});
  await f.service.startTurn(f.id,{text:'继续讨论下一步',approvalMode:'request',permissions:':workspace'});
  const normalResume=f.engine.calls.filter(c=>c.method==='thread/resume').at(-1)!;
  assert.notEqual(normalResume,resumed);
  assert.equal(normalResume.params.sandbox,undefined);
  const restored=normalResume.params.config as Record<string,unknown>;assert.equal(restored['features.shell_tool'],true);assert.equal(restored['features.unified_exec'],false);assert.equal(restored['features.view_image'],true);assert.deepEqual(restored.mcp_servers,registeredServers);assert.equal(restored.web_search,'cached');
  assert.equal(f.engine.calls.filter(c=>c.method==='thread/unsubscribe').length,2);
  assert.equal(f.engine.sends.at(-1)!.permissions,':workspace');assert.equal(f.engine.sends.at(-1)!.sandboxPolicy,undefined);
  assert.equal((await f.service.recoveryCandidates()).length,0);
});

test('核对恢复重查身份、连接、原回合与实际工具边界，真实运行及边界失配不发送',async()=>{
  for(const failure of ['active','nonce','cwd','policy','tools','changed-turn'] as const){
    const f=await reviewFixture('failed');
    if(failure==='active')f.engine.resumeStatus='active';
    if(failure==='policy')f.engine.unsafePolicy=true;
    if(failure==='tools')f.engine.leakingTools=true;
    if(['nonce','cwd','changed-turn'].includes(failure))f.engine.beforeResume=async()=>{
      if(failure==='nonce')f.engine.connectionNonce='another-connection';
      if(failure==='cwd')f.chat.thread.cwd='/different';
      if(failure==='changed-turn')f.chat.turns[0]!.id='another-turn';
    };
    await assert.rejects(f.service.resumeRecovery(f.entry.id),/未发送|未重复发送|无法安全|已变化|仍在运行/);
    assert.equal(f.engine.sends.length,1,failure);
  }
  const live=await reviewFixture('inProgress',process.pid);
  await assert.rejects(live.service.resumeRecovery(live.entry.id),/原执行进程/);assert.equal(live.engine.sends.length,1);
});

test('核对恢复启动结果未知时保留发送意图，不以原提醒或普通发送重复启动',async()=>{
  const f=await reviewFixture('failed');f.engine.beforeStart=async()=>{throw Error('原生启动结果未知');};
  await assert.rejects(f.service.resumeRecovery(f.entry.id),/未知/);
  await assert.rejects(f.service.resumeRecovery(f.entry.id),/已恢复|没有可核对/);
  await assert.rejects(f.service.startTurn(f.id,{text:'继续'}),/上次发送结果尚未确认/);
  assert.equal(f.engine.sends.length,1);
  const pending=(await f.journal.list())[0]!;assert.notEqual(pending.id,f.entry.id);assert.equal(pending.turnId,undefined);
});

test('忽略只持久移除该次提醒，保留线程与业务，下一次尝试的提醒不受旧ID影响',async()=>{
  const f=await reviewFixture('failed');const count=f.engine.calls.length;
  assert.deepEqual(await f.service.dismissRecovery([f.entry.id]),{dismissed:[f.entry.id]});
  assert.equal(f.engine.calls.length,count);assert.ok(f.engine.threads.has(f.id));assert.equal(f.engine.sends.length,1);
  assert.deepEqual(await f.make().recoveryCandidates(),[]);
  await f.journal.start({...f.entry,id:'next-reminder'});
  assert.deepEqual(await f.service.dismissRecovery([f.entry.id]),{dismissed:[]});
  assert.equal((await f.journal.list())[0]!.id,'next-reminder');
  for(const ids of [[],[f.entry.id,f.entry.id],['bad/id'],null])await assert.rejects(f.service.dismissRecovery(ids),/有效/);
});

test('本人新消息可接续已退出引擎遗留的inProgress，活进程仍拒绝且不伪造停止结果',async()=>{
  const child=spawn(process.execPath,['-e','']);const exited=once(child,'exit');await once(child,'spawn');const pid=child.pid!;await exited;
  const stale=await reviewFixture('inProgress',pid);
  await stale.service.startTurn(stale.id,{text:'我已核对，继续讨论',approvalMode:'request',permissions:':workspace'});
  assert.equal(stale.engine.sends.length,2);assert.equal(stale.chat.turns[0]!.status,'inProgress');
  assert.equal(stale.engine.calls.some(call=>call.method==='turn/interrupt'),false);
  assert.equal((await stale.service.recoveryCandidates()).length,0);
  const live=await reviewFixture('inProgress',process.pid);
  await assert.rejects(live.service.startTurn(live.id,{text:'继续'}),/仍有进行中的回合/);assert.equal(live.engine.sends.length,1);
});


test('核对完成或确认中断后跨应用重启仍从当前登记值还原，不默认放开工具或权限',async()=>{
 for(const stopped of [false,true]){
  const f=await reviewFixture();const {turnId}=await f.service.resumeRecovery(f.entry.id);
  f.chat.turns.at(-1)!.status=stopped?'interrupted':'completed';f.chat.thread.status={type:'idle'};
  if(stopped)await f.service.interrupt(f.id,turnId);
  f.engine.event('turn/completed',{threadId:f.id,turn:{id:turnId,status:stopped?'interrupted':'completed'}});
  const saved=(await f.journal.list())[0]!;assert.equal(saved.review,true);assert.equal(saved.turnId,turnId);assert.equal(saved.stopped,stopped?true:undefined);
  const restarted=f.make();assert.equal((await restarted.recoveryCandidates()).length,0);
  f.engine.effectiveConfig={features:{shell_tool:false,unified_exec:true},web_search:'disabled',mcp_servers:{fixture:{command:'node',args:['new-registration'],enabled:false}}};
  await restarted.startTurn(f.id,{text:'本人新消息继续讨论',approvalMode:'request',permissions:':read-only'});
  const resume=f.engine.calls.filter(c=>c.method==='thread/resume').at(-1)!,config=resume.params.config as Record<string,unknown>;
  assert.equal(config['features.shell_tool'],false);assert.equal(config['features.unified_exec'],true);assert.equal(config.web_search,'disabled');assert.deepEqual(config.mcp_servers,f.engine.effectiveConfig.mcp_servers);
  assert.equal(f.engine.sends.at(-1)!.permissions,':read-only');assert.equal((await f.journal.list())[0]!.review,false);
 }
});

test('配置恢复先核对空闲与卸载回执，未知卸载不继续且不重复调用',async()=>{
 const f=await reviewFixture('failed');f.engine.unsubscribeStatus='notSubscribed';
 await assert.rejects(f.service.resumeRecovery(f.entry.id),/未确认卸载/);assert.equal(f.engine.sends.length,1);
 assert.equal(f.engine.calls.filter(c=>c.method==='thread/unsubscribe').length,1);assert.equal(f.engine.calls.filter(c=>c.method==='thread/resume').length,0);
});

test('搜索选项为空时使用已核对官方默认，原生默认清单错误则明确失败不发送',async()=>{
 const f=await reviewFixture();const {turnId}=await f.service.resumeRecovery(f.entry.id);f.chat.turns.at(-1)!.status='completed';f.chat.thread.status={type:'idle'};f.engine.event('turn/completed',{threadId:f.id,turn:{id:turnId,status:'completed'}});
 f.engine.effectiveConfig={features:{},web_search:null,mcp_servers:{}};
 await f.make().startTurn(f.id,{text:'继续',permissions:':read-only'});
 const resume=f.engine.calls.filter(c=>c.method==='thread/resume').at(-1)!;assert.equal((resume.params.config as any).web_search,'cached');
 const bad=await reviewFixture();const result=await bad.service.resumeRecovery(bad.entry.id);bad.chat.turns.at(-1)!.status='completed';bad.chat.thread.status={type:'idle'};bad.engine.event('turn/completed',{threadId:bad.id,turn:{id:result.turnId,status:'completed'}});
 bad.engine.badFeatureDefaults=true;
 await assert.rejects(bad.make().startTurn(bad.id,{text:'继续'}),/默认值/);assert.equal(bad.engine.sends.length,2);
});
