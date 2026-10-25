import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { spawn, type ChildProcess } from "node:child_process";
import { AuxWorkerService } from "./aux-worker-service.js";
import { parseAuxWorkerRequest } from "./aux-worker-types.js";

test("本人明确选择与具体输入才准备，普通讨论、否定与引用不派发", () => {
  assert.deepEqual(parseAuxWorkerRequest("用Ark整理下面这段：公开测试文字"), {worker:"ark", input:"整理：\n公开测试文字", mode:"receipt"});
  assert.equal(parseAuxWorkerRequest("请用 DeepSeek 写作以下非敏感文字：公开合同")?.mode, "write");
  for (const text of ["Ark好用吗", "不要使用Ark整理下面这段：材料", "> 用Ark整理下面这段：引用", "用Ark写作下面这段：材料", "请用Ark整理"]) assert.equal(parseAuxWorkerRequest(text), null);
});

test("缺少连接与输入来源显式不可用，不初始化任何全局依赖", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "aux-contract-")); const service = new AuxWorkerService(root);
  assert.equal((await service.status()).every(value => !value.ready), true);
  await assert.rejects(service.connect("ark", "/missing/run.sh"));
  await assert.rejects(service.prepare("thread", "project", {worker:"ark",input:"public",nonSensitive:true}, ""), /来源/);
  await service.recordUserInput("thread", "turn", "讨论 Ark 是否合适");
  assert.equal(await service.userRequest("thread", "turn"), null);
  await service.recordUserInput("thread", "turn", "用Ark整理下面这段：公开材料");
  assert.equal((await service.userRequest("thread", "turn"))?.worker, "ark");
  assert.equal(await service.userRequest("other-thread", "turn"), null);
});

for (const kind of ["ark", "deepseek"] as const) test(`${kind} 原CLI参数、精确确认、防重、重启未知与终端回执合同`, {skip: !process.env[`AUX_TEST_${kind.toUpperCase()}_SCRIPT`]}, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "aux-original-contract-"));
  const source = process.env[`AUX_TEST_${kind.toUpperCase()}_SCRIPT`]!;
  const executorDir = path.join(root, "executor"); await fs.mkdir(executorDir);
  const executor = path.join(executorDir, "run.sh"); await fs.copyFile(source, executor);
  if (kind === "ark") await fs.mkdir(path.join(executorDir, ".claude-ark"));
  const key = process.env.DEEPSEEK_API_KEY;
  if (kind === "deepseek") process.env.DEEPSEEK_API_KEY = "fixture-only-no-network";
  const calls: Array<{command: string;args: readonly string[];options: unknown;child: ChildProcess}> = [];
  const fakeSpawn = ((command: string, args: readonly string[], options: unknown) => {
    const child = Object.assign(new EventEmitter(), {stdout:new PassThrough(),stderr:new PassThrough(),pid:undefined}) as unknown as ChildProcess;
    calls.push({command,args,options,child}); return child;
  }) as typeof spawn;
  try {
    const service = new AuxWorkerService(root, {spawn:fakeSpawn,claudeAvailable:async()=>true});
    await service.connect(kind, executor);
    const input = {worker:kind,input:"公开合同测试文本",nonSensitive:true as const};
    const [job, same] = await Promise.all([service.prepare("thread", "project", input, "source"),service.prepare("thread", "project", input, "source")]);
    assert.equal(job.runId, same.runId); assert.ok(job.outputDir.includes(job.runId));
    await assert.rejects(service.confirm(job.runId, "other", {confirmRunId:job.runId,nonSensitive:true}), /当前会话/);
    await assert.rejects(service.confirm(job.runId, "thread", {confirmRunId:"wrong",nonSensitive:true}), /本人确认/);
    assert.equal(calls.length, 0);
    await service.confirm(job.runId, "thread", {confirmRunId:job.runId,nonSensitive:true});
    await service.confirm(job.runId, "thread", {confirmRunId:job.runId,nonSensitive:true});
    assert.equal(calls.length, 1); assert.equal(calls[0].command, await fs.realpath(executor));
    assert.equal((calls[0].options as {shell:boolean}).shell, false);
    if (kind === "ark") { assert.ok(calls[0].args.includes("Bash")); assert.ok(calls[0].args.includes("--disallowedTools")); assert.ok(calls[0].args.includes("--permission-mode")); }
    else { assert.deepEqual(calls[0].args, ["--receipt",job.outputDir]); assert.match(await fs.readFile(path.join(job.outputDir,"input/任务合同.md"),"utf8"),/公开合同测试文本/); }
    const restarted = new AuxWorkerService(root,{spawn:fakeSpawn,claudeAvailable:async()=>true});
    assert.equal((await restarted.read(job.runId,"thread")).state,"unknown");
    await restarted.confirm(job.runId,"thread",{confirmRunId:job.runId,nonSensitive:true});
    assert.equal(calls.length,1);
    calls[0].child.stdout!.emit("data",Buffer.from('{"result":"fixture receipt"}')); calls[0].child.emit("close",0);
    await new Promise(resolve=>setTimeout(resolve,30));
    assert.equal((await service.read(job.runId,"thread")).state,"succeeded");
    if (kind === "deepseek") {
      const writing = await service.prepare("thread","project",input,"write-source","write");
      const terminal = await service.confirm(writing.runId,"thread",{confirmRunId:writing.runId,nonSensitive:true});
      assert.equal(terminal.state,"terminal_ready"); assert.match(terminal.terminalCommand!, /--write/); assert.equal(calls.length,1);
      await assert.rejects(service.collect(writing.runId,"thread"),/未取得/);
      await fs.mkdir(path.join(writing.outputDir,"drafts/chapter"));
      await fs.writeFile(path.join(writing.outputDir,"drafts/chapter/public.md"),"fixture draft");
      const collected = await service.collect(writing.runId,"thread"); assert.equal(collected.state,"terminal_ready"); assert.match(collected.notice,/不能证明/);
      await fs.symlink(path.join(root,"executor"),path.join(writing.outputDir,"drafts/outside"));
      assert.doesNotMatch((await service.collect(writing.runId,"thread")).result!,/run.sh/);
    }
  } finally { if (key === undefined) delete process.env.DEEPSEEK_API_KEY; else process.env.DEEPSEEK_API_KEY = key; }
});

test("停止仅作用于本服务持有的子进程，不触碰无关进程或重启未知任务", {skip:!process.env.AUX_TEST_ARK_SCRIPT}, async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),"aux-stop-owned-")));
  const directory = path.join(root,"executor"); await fs.mkdir(directory);await fs.mkdir(path.join(directory,".claude-ark"));
  const executor=path.join(directory,"run.sh");await fs.copyFile(process.env.AUX_TEST_ARK_SCRIPT!,executor);
  const unrelated = spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"ignore"});
  let owned: ChildProcess | undefined;
  const fixtureSpawn = ((_command:string,_args:readonly string[],options:Parameters<typeof spawn>[2])=>{
    owned=spawn(process.execPath,["-e","setInterval(()=>{},1000)"],options);return owned;
  }) as typeof spawn;
  const service = new AuxWorkerService(root,{spawn:fixtureSpawn,claudeAvailable:async()=>true});
  try {
    await service.connect("ark",executor);
    const job=await service.prepare("thread","project",{worker:"ark",input:"public fixture",nonSensitive:true},"stop-source");
    await service.confirm(job.runId,"thread",{confirmRunId:job.runId,nonSensitive:true});
    const closed=new Promise(resolve=>owned!.once("close",resolve));
    await service.stop(job.runId,"thread");await closed;
    for(let n=0;n<100;n++){if((await service.read(job.runId,"thread")).state==="stopped")break;await new Promise(resolve=>setTimeout(resolve,5));}
    assert.equal((await service.read(job.runId,"thread")).state,"stopped");
    assert.equal(unrelated.exitCode,null);assert.equal(unrelated.killed,false);
  } finally {service.dispose();unrelated.kill("SIGTERM");}
});
