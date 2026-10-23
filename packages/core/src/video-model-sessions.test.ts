import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CodexNativeWorkflow, type CodexNativeWorkflowOptions } from "./codex-native-workflow.js";
import type { VideoModelInput } from "./video-model-sessions.js";
import { ConversationService } from './conversation-service.js';

type Turn = { id: string; status: string; items: any[] };
class Rpc extends EventEmitter {
  calls: { method: string; params: any }[] = [];
  threads = new Map<string, any>();
  count = 0;
  turns = 0;
  auto = true;
  failCreate = false;
  failTurn = false;
  items = [{ type: "agentMessage", phase: "final_answer", text: "正文" }];
  async request<T>(method: string, params: any): Promise<T> {
    this.calls.push({ method, params });
    if (method === "thread/start") {
      if (this.failCreate) throw new Error("创建响应丢失");
      const thread = { id: `t${++this.count}`, cwd: params.cwd, modelProvider: params.modelProvider, turns: [] as Turn[] };
      this.threads.set(thread.id, thread);
      return { thread, model: params.model, reasoningEffort: params.config.model_reasoning_effort, approvalPolicy: 'never', sandbox: {type:'readOnly'} } as T;
    }
    const thread = this.threads.get(params.threadId);
    if (method === "thread/read") return { thread: structuredClone(thread) } as T;
    if (method === "thread/resume") return { thread: structuredClone(thread), model: params.model, reasoningEffort: params.config.model_reasoning_effort, approvalPolicy: "never", sandbox: { type: "readOnly" } } as T;
    if (method === "turn/start") {
      if (this.failTurn) throw new Error("回合响应丢失");
      const turn = { id: `u${++this.turns}`, status: "inProgress", items: [] };
      thread.turns.push(turn);
      if (this.auto) this.complete(thread.id, turn.id);
      return { turn } as T;
    }
    if (method === "turn/interrupt") {
      const turn = thread.turns.find((turn: Turn) => turn.id === params.turnId);
      if (turn?.status === "inProgress") this.complete(thread.id, turn.id, "interrupted");
    }
    return {} as T;
  }
  complete(threadId: string, turnId: string, status = "completed") {
    const turn = this.threads.get(threadId).turns.find((turn: Turn) => turn.id === turnId);
    Object.assign(turn, { status, items: this.items });
    this.emit("event", { method: "turn/completed", params: { threadId, turn: structuredClone(turn) } });
  }
}
async function setup(rpc = new Rpc()) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "video-sessions-"));
  const cwd = path.join(root, "视频项目");
  await fs.mkdir(cwd);
  const options: CodexNativeWorkflowOptions = { client: rpc, cwd, generatedRoots: [cwd], timeoutMs: 1000,
    getExecutionConfig: async () => ({ model: "confirmed-model", effort: "medium", provider: "openai" }) };
  const stateDir = path.join(root, "state");
  const workflow = new CodexNativeWorkflow(options);
  const sessions = workflow.createVideoModelSessions({ stateDir });
  const input: VideoModelInput = { cwd, projectId: "v1", purpose: "creation", taskId: "task", requestId: "r1", prompt: "写稿" };
  return { rpc, root, cwd, options, stateDir, workflow, sessions, input };
}
const until = async (condition: () => boolean) => {
  for (let attempt = 0; attempt < 200; ++attempt) {
    if (condition()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error("等待测试回合超时");
};

test('新线程首轮直接发送，已有线程继续恢复并核对权限',async()=>{
  class PersistedOnly extends Rpc {
    override async request<T>(method:string,params:any):Promise<T>{
      if(method==='thread/resume'&&!this.threads.get(params.threadId)?.turns.length)throw new Error('no rollout found for thread id');
      return super.request<T>(method,params);
    }
  }
  const {sessions,input,rpc}=await setup(new PersistedOnly());
  await sessions.text(input);assert.equal(rpc.calls.filter(c=>c.method==='thread/resume').length,0);
  await sessions.text({...input,requestId:'second',prompt:'继续修改'});
  assert.equal(rpc.count,1);assert.equal(rpc.turns,2);assert.equal(rpc.calls.filter(c=>c.method==='thread/resume').length,1);
  await sessions.dispose();
});

test('recover只读取原回合，不创建或恢复模型线程、不重复发送', async () => {
  const { sessions, input, rpc } = await setup();
  assert.deepEqual(await sessions.recover({ ...input, kind: 'text' }), { state: 'not_submitted' });
  const original = await sessions.text(input), before = rpc.calls.length;
  const result = await sessions.recover({ ...input, kind: 'text' });
  assert.deepEqual(result, { state: 'completed', result: original });
  assert.deepEqual(rpc.calls.slice(before).map(c => c.method), ['thread/read']);
});

test('回合启动响应丢失时，只在唯一新增回合与原始输入完全匹配后恢复',async()=>{
  class LostResponse extends Rpc{
    override async request<T>(method:string,params:any):Promise<T>{
      const result=await super.request<any>(method,params);
      if(method==='turn/start'){
        const turn=this.threads.get(params.threadId).turns.at(-1);turn.items.unshift({type:'userMessage',content:[{type:'text',text:params.input[0].text}]});throw new Error('启动响应丢失');
      }
      return result;
    }
  }
  const {sessions,input,rpc}=await setup(new LostResponse());await assert.rejects(sessions.text(input),/启动响应丢失/);
  const recovered=await sessions.recover({...input,kind:'text'});assert.equal(recovered.state,'completed');assert.equal(rpc.count,1);assert.equal(rpc.turns,1);
  const other=await setup(new LostResponse());await assert.rejects(other.sessions.text(other.input),/启动响应丢失/);
  other.rpc.threads.get('t1').turns[0].items[0].content[0].text='另一条请求';
  assert.deepEqual(await other.sessions.recover({...other.input,kind:'text'}),{state:'unknown'});
  await assert.rejects(other.sessions.text(other.input),/结果未知/);assert.equal(other.rpc.turns,1);
});

test('持续视频线程经过真实会话登记服务可连续登记两轮，普通工作流仍拒绝重复',async()=>{
  const {rpc,input,options,stateDir,root}=await setup();
  const service=new ConversationService(root,rpc as any,undefined,{namespace:'codex-managed',ownsClient:false});
  const workflow=new CodexNativeWorkflow({...options,onThreadStarted:async(link,started)=>{await service.registerWorkflowThread(link,started);},onTurnStarted:(input,started)=>service.registerWorkflowTurn(input,started)});
  const sessions=workflow.createVideoModelSessions({stateDir});
  await sessions.text(input);await sessions.text({...input,requestId:'next',prompt:'继续修改'});
  const links=JSON.parse(await fs.readFile(path.join(root,'codex-managed-conversation-links.json'),'utf8'));
  assert.equal(links.length,1);assert.equal(links[0].continuousWorkflow,true);assert.equal(links[0].workflowTurnId,'u2');
  assert.equal(rpc.count,1);assert.equal(rpc.turns,2);
  await assert.rejects(service.registerWorkflowTurn({threadId:'t1',turnId:'u2'},{id:'u2',status:'completed'}),/重复登记/);
  await service.dispose();
});

test("视频相同用途串行复用，重开恢复和请求幂等不新增线程或回合", async () => {
  const { sessions, input, rpc, options, stateDir } = await setup();
  const a = await sessions.text(input);
  const b = await sessions.text({ ...input, requestId: "r2", prompt: "修改" });
  assert.equal(a.value, "正文"); assert.equal(a.threadId, b.threadId); assert.notEqual(a.turnId, b.turnId);
  const reopened = new CodexNativeWorkflow(options).createVideoModelSessions({ stateDir });
  assert.deepEqual(await reopened.text(input), a);
  assert.equal(rpc.calls.filter(call => call.method === "thread/start").length, 1);
  assert.equal(rpc.calls.filter(call => call.method === "turn/start").length, 2);
  await assert.rejects(reopened.text({ ...input, prompt: "改了原请求" }), /输入或任务归属/);
  await reopened.text({ ...input, projectId: "v2" });
  await reopened.text({ ...input, purpose: "image" });
  assert.equal(rpc.count, 3);
});

test("同stateDir的不同实例共享队列，线程一次只有一个回合", async () => {
  const { sessions, input, rpc, options, stateDir } = await setup(); rpc.auto = false;
  const other = new CodexNativeWorkflow(options).createVideoModelSessions({ stateDir });
  const a = sessions.text(input);
  const b = other.text({ ...input, requestId: "r2" });
  await until(() => rpc.turns === 1);
  assert.equal(rpc.count, 1); assert.equal(rpc.turns, 1);
  rpc.complete("t1", "u1");
  await until(() => rpc.turns === 2);
  rpc.complete("t1", "u2"); await Promise.all([a, b]);
  assert.equal(rpc.count, 1);
});

test("恢复绑定原Echo与Hook，不替换规则版本或降低权限", async () => {
  const { rpc, input, options, stateDir } = await setup();
  const echo = { sha256: "a".repeat(64), adapterVersion: 1 as const, scope: "common-kernel" as const };
  const hook = { sha256: "b".repeat(64), adapterVersion: 1 as const, engineVersion: "0.160.0" as const };
  let bindings = 0;
  const configured: CodexNativeWorkflowOptions = { ...options,
    echoRules: { instructionsForNew: async () => ({ binding: echo, developerInstructions: "规则" }), instructionsForBinding: async binding => {
      assert.deepEqual(binding, echo); ++bindings; return { binding, developerInstructions: "原规则" };
    } },
    echoHooks: { configForNew: async () => ({ binding: hook, config: { owned_hook: true } }), configForBinding: async binding => {
      assert.deepEqual(binding, hook); return { binding, config: { owned_hook: true } };
    } }
  };
  const workflow = new CodexNativeWorkflow(configured);
  await workflow.createVideoModelSessions({ stateDir }).text(input);
  await new CodexNativeWorkflow(configured).createVideoModelSessions({ stateDir }).text({ ...input, requestId: "r2" });
  assert.equal(bindings, 2);
  for (const call of rpc.calls.filter(call => ["thread/start", "thread/resume"].includes(call.method))) {
    assert.equal(call.params.sandbox, "read-only"); assert.equal(call.params.approvalPolicy, "never");
    assert.equal(call.params.config.owned_hook, true);
    assert.equal(call.params.config["features.multi_agent"], false);
  }
  const broken = { ...configured, echoRules: { instructionsForNew: configured.echoRules!.instructionsForNew } };
  await assert.rejects(new CodexNativeWorkflow(broken).createVideoModelSessions({ stateDir }).text({ ...input, requestId: "r3" }), /Echo 绑定服务/);
  assert.equal(rpc.turns, 2);
});

test("模型、cwd、provider或原生线程归属漂移时停止复用", async () => {
  const { sessions, input, rpc, options, stateDir, root } = await setup();
  await sessions.text(input);
  const changed = new CodexNativeWorkflow({ ...options, getExecutionConfig: async () => ({ model: "other", effort: "medium" }) }).createVideoModelSessions({ stateDir });
  await assert.rejects(changed.text({ ...input, requestId: "r2" }), /配置与已绑定/);
  await assert.rejects(sessions.text({ ...input, cwd: root, requestId: "r2" }), /配置与已绑定/);
  rpc.threads.get("t1").modelProvider = "deepseek";
  await assert.rejects(sessions.text({ ...input, requestId: "r2" }), /归属不匹配/);
  assert.equal(rpc.turns, 1); assert.equal(rpc.count, 1);
});

test("创建与发回合响应未知时持久化阻断，重开不重复生成", async () => {
  const creation = await setup(); creation.rpc.failCreate = true;
  await assert.rejects(creation.sessions.text(creation.input), /创建响应丢失/);
  creation.rpc.failCreate = false;
  await assert.rejects(new CodexNativeWorkflow(creation.options).createVideoModelSessions({ stateDir: creation.stateDir }).text(creation.input), /创建结果未知/);
  assert.equal(creation.rpc.calls.filter(call => call.method === "thread/start").length, 1);
  const turn = await setup(); turn.rpc.failTurn = true;
  await assert.rejects(turn.sessions.text(turn.input), /回合响应丢失/);
  turn.rpc.failTurn = false;
  await assert.rejects(turn.sessions.text({ ...turn.input, requestId: "r2" }), /结果未知/);
  assert.equal(turn.rpc.calls.filter(call => call.method === "turn/start").length, 1);
});

test("取消只中断所属turn，重开原请求不重发，明确新请求可继续", async () => {
  const { sessions, input, rpc } = await setup(); rpc.auto = false;
  const controller = new AbortController();
  const a = sessions.text({ ...input, signal: controller.signal });
  const rejected = assert.rejects(a, /已取消/);
  await until(() => rpc.turns === 1);
  controller.abort(); await rejected;
  assert.deepEqual(rpc.calls.filter(call => call.method === "turn/interrupt").map(call => call.params), [{ threadId: "t1", turnId: "u1" }]);
  await assert.rejects(sessions.text(input), /已取消/);
  assert.equal(rpc.turns, 1);
  rpc.auto = true;
  const next = await sessions.text({ ...input, requestId: "r2" });
  assert.equal(next.threadId, "t1"); assert.equal(rpc.turns, 2);
  assert.equal(rpc.listenerCount("event"), 0);
});

test("断连后核对真实回合，拒绝重放失败请求", async () => {
  const { sessions, input, rpc } = await setup(); rpc.auto = false;
  const a = sessions.text(input); const rejected = assert.rejects(a, /连接中断/);
  await until(() => rpc.turns === 1);
  rpc.emit("disconnect"); await rejected;
  await assert.rejects(sessions.text(input), /已取消/);
  assert.equal(rpc.turns, 1);
});

test("项目参考图作为localImage输入，拒绝跨项目与符号链接逃逸", async () => {
  const { sessions, input, rpc, root, cwd } = await setup();
  const image = path.join(cwd, "角色.png");
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0]);
  await fs.writeFile(image, png);
  await sessions.text({ ...input, referenceImagePaths: [image] });
  const start = rpc.calls.find(call => call.method === "turn/start")!;
  assert.deepEqual(start.params.input[1], { type: "localImage", path: await fs.realpath(image) });
  const external = path.join(root, "external.png"); await fs.writeFile(external, png);
  const link = path.join(cwd, "escape.png"); await fs.symlink(external, link);
  await assert.rejects(sessions.text({ ...input, requestId: "r2", referenceImagePaths: [external] }), /本视频项目/);
  await assert.rejects(sessions.text({ ...input, requestId: "r2", referenceImagePaths: [link] }), /本视频项目/);
  assert.equal(rpc.turns, 1);
});

test("image显式持续复用且保留实际线程/回合登记", async () => {
  const { input, rpc, options, stateDir } = await setup();
  const links: any[] = [], turns: any[] = [];
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0]);
  rpc.items = [{ type: "imageGeneration", status: "completed", result: png.toString("base64") }] as any;
  const workflow = new CodexNativeWorkflow({ ...options, onThreadStarted: link => { links.push(link); }, onTurnStarted: input => { turns.push(input); } });
  const sessions = workflow.createVideoModelSessions({ stateDir });
  const a = await sessions.image({ ...input, purpose: "image" });
  const b = await sessions.image({ ...input, purpose: "image", requestId: "r2" });
  assert.deepEqual(a.value.binary, png); assert.equal(a.threadId, b.threadId);
  assert.equal(links.length, 1); assert.equal(links[0].projectId, input.projectId);
  assert.deepEqual(turns, [{ threadId: "t1", turnId: "u1" }, { threadId: "t1", turnId: "u2" }]);
});

test("视频cwd用于解析原生图片相对路径，生成目录限制继续生效", async () => {
  const { input, rpc, options, stateDir, cwd, root } = await setup();
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0]);
  await fs.writeFile(path.join(cwd, "output.png"), png);
  rpc.items = [{ type: "imageGeneration", status: "completed", savedPath: "output.png" }] as any;
  const sessions = new CodexNativeWorkflow({ ...options, cwd: root }).createVideoModelSessions({ stateDir });
  assert.deepEqual((await sessions.image({ ...input, purpose: "image" })).value.binary, png);
});

test("登记失败重开拒绝发送，恢复权限漂移也不发送", async () => {
  const failed = await setup();
  const broken = new CodexNativeWorkflow({ ...failed.options, onThreadStarted: () => { throw new Error("关联失败"); } }).createVideoModelSessions({ stateDir: failed.stateDir });
  await assert.rejects(broken.text(failed.input), /关联失败/);
  await assert.rejects(failed.sessions.text(failed.input), /归属登记未完成/);
  assert.equal(failed.rpc.turns, 0);
  for(const changedMethod of ['thread/start','thread/resume']){
    const policy = await setup();
    if(changedMethod==='thread/resume')await policy.sessions.text(policy.input);
    const count=policy.rpc.turns,original = policy.rpc.request.bind(policy.rpc);
    policy.rpc.request = async <T>(method: string, params: any): Promise<T> => {
      const result = await original<any>(method, params);
      return method === changedMethod ? { ...result, approvalPolicy: "on-request", sandbox: { type: "workspaceWrite" } } : result;
    };
    await assert.rejects(policy.sessions.text({...policy.input,requestId:'policy-check'}), /权限不匹配/);
    assert.equal(policy.rpc.turns,count);
  }
});

test("只有显式video分支接收本视频输出目录，普通生图和其他视频路径仍拒绝", async () => {
  const { input, rpc, options, stateDir, cwd, root } = await setup();
  const cache = path.join(root, "engine-cache"), other = path.join(root, "other-video");
  await fs.mkdir(cache); await fs.mkdir(other);
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0]);
  const output = path.join(cwd, "own-output.png"), outside = path.join(other, "foreign-output.png");
  await fs.writeFile(output, png); await fs.writeFile(outside, png);
  const workflow = new CodexNativeWorkflow({ ...options, cwd: root, generatedRoots: [cache] });
  rpc.items = [{ type: "imageGeneration", status: "completed", savedPath: output }] as any;
  const sessions = workflow.createVideoModelSessions({ stateDir });
  assert.deepEqual((await sessions.image({ ...input, purpose: "image" })).value.binary, png);
  await assert.rejects(workflow.image("ordinary"), /不属于本次生成目录/);
  rpc.items = [{ type: "imageGeneration", status: "completed", savedPath: outside }] as any;
  await assert.rejects(sessions.image({ ...input, purpose: "image", requestId: "r2" }), /不属于本次生成目录/);
  const link = path.join(cwd, "foreign-link.png"); await fs.symlink(outside, link);
  rpc.items = [{ type: "imageGeneration", status: "completed", savedPath: link }] as any;
  await assert.rejects(sessions.image({ ...input, purpose: "image", requestId: "r3" }), /不属于本次生成目录/);
});
