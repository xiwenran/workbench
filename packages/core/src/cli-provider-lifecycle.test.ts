import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import test, { mock } from "node:test";
import { createCodexCliProvider } from "./codex-cli-provider.js";
import { createClaudeCliProvider } from "./claude-cli-provider.js";
import { createCodexImageProvider } from "./codex-image-provider.js";
import { WorkbenchService } from "./workbench-service.js";
import { stopOwnedProcess } from "./owned-process.js";
import { TaskEngine } from "./task-engine.js";

async function waitForFile(file: string) {
  for (let attempt = 0; attempt < 100; attempt++) {
    try { return JSON.parse(await fs.readFile(file, "utf8")) as { pid: number; subPid: number }; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("假 CLI 未启动");
}

test("三个 CLI Provider 取消运行中任务、停止所属子任务并保留独立进程，失败不报成功", { skip: process.platform === "win32", timeout: 5_000 }, async () => {
  await fs.mkdir(path.resolve(".tmp"), { recursive: true });
  const dir = await fs.mkdtemp(path.resolve(".tmp/provider-lifecycle-"));
  const bin = path.join(dir, "fake-cli.cjs");
  await fs.writeFile(bin, `#!/usr/bin/env node
const fs=require('node:fs'),path=require('node:path'),{spawn}=require('node:child_process');
if(process.argv.includes('--version')) { console.log('codex-cli 0.150.1'); process.exit(0); }
if(process.env.FAKE_CLI_MODE==='failed') { console.error('fake provider failure'); process.exit(7); }
if(process.env.FAKE_CLI_MODE==='success') {
  const at=process.argv.indexOf('-o');
  if(at>=0) fs.writeFileSync(process.argv[at+1],'fake translated text');
  else if(process.argv.includes('--json')) fs.writeFileSync(path.join(process.cwd(),'output.png'),Buffer.from([137,80,78,71]));
  else console.log('fake translated text');
  process.exit(0);
}
const sub=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
fs.writeFileSync(process.env.FAKE_CLI_MARKER,JSON.stringify({pid:process.pid,subPid:sub.pid}));
setInterval(()=>{},1000);
`, { mode: 0o755 });
  const prior = { CODEX_CLI_PATH: process.env["CODEX_CLI_PATH"], CLAUDE_CLI_PATH: process.env["CLAUDE_CLI_PATH"], FAKE_CLI_MODE: process.env["FAKE_CLI_MODE"], FAKE_CLI_MARKER: process.env["FAKE_CLI_MARKER"] };
  process.env["CODEX_CLI_PATH"] = bin;
  process.env["CLAUDE_CLI_PATH"] = bin;
  mock.method(os, "tmpdir", () => dir);
  const unrelated = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { detached: true, stdio: "ignore" });
  try {
    for (const kind of ["codex", "claude", "image"]) {
      const provider = kind === "image" ? createCodexImageProvider({ id: "fake", label: "fake", kind: "codex-cli" })
        : kind === "codex" ? createCodexCliProvider({ id: "fake", label: "fake", kind: "codex-cli" })
          : createClaudeCliProvider({ id: "fake", label: "fake", kind: "claude-cli" });
      const run = () => "chat" in provider ? provider.chat({ content: "本地假数据", targetLanguage: "en", mode: "standard" }) : provider.generate({ prompt: "本地假数据" });
      process.env["FAKE_CLI_MODE"] = "success";
      const success = await run();
      assert.ok("text" in success ? success.text === "fake translated text" : success.binary.length === 4);
      process.env["FAKE_CLI_MODE"] = "failed";
      await assert.rejects(run(), /fake provider failure/);
      process.env["FAKE_CLI_MODE"] = "pending";
      const marker = path.join(dir, `${kind}.json`);
      process.env["FAKE_CLI_MARKER"] = marker;
      const task = run();
      const rejected = assert.rejects(task, /取消/);
      const pids = await waitForFile(marker);
      const stoppingAt = Date.now();
      await provider.dispose!();
      assert.ok(Date.now() - stoppingAt < 2_000, "取消无需等待模型任务原超时");
      await rejected;
      assert.throws(() => process.kill(pids.pid, 0), /ESRCH/);
      assert.throws(() => process.kill(pids.subPid, 0), /ESRCH/);
      assert.doesNotThrow(() => process.kill(unrelated.pid!, 0));
    }

    // 回调真正完成后才关数据库，禁止取消过程中假报完成。
    process.env["FAKE_CLI_MODE"] = "pending";
    const marker = path.join(dir, "workbench.json");
    process.env["FAKE_CLI_MARKER"] = marker;
    const cli = createCodexCliProvider({ id: "fake", label: "fake", kind: "codex-cli" });
    let callbackCompleted = false, projectId = "";
    const service = new WorkbenchService({ appDataDir: path.join(dir, "data"), projectsRoot: path.join(dir, "projects"), chatProviders: {
      fake: { dispose: cli.dispose, async chat(input) {
        try { return await cli.chat(input); }
        finally { await new Promise<void>((resolve) => setTimeout(resolve, 20)); await service.getProject(projectId); callbackCompleted = true; }
      } }
    } });
    const project = await service.createProject({ name: "隔离测试", primaryLanguage: "zh" });
    projectId = project.id;
    await fs.writeFile(path.join(project.path, "content/normalized.md"), "假数据");
    const task = service.translateProject({ projectId, providerId: "fake", targetLanguage: "en", mode: "standard" });
    const rejected = assert.rejects(task, /取消/);
    await waitForFile(marker);
    await service.dispose();
    await rejected;
    assert.equal(callbackCompleted, true);
    await assert.rejects(service.getProject(projectId), /database is not open/);
  } finally {
    await stopOwnedProcess(unrelated);
    mock.restoreAll();
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test("任务停止受理后当前任务收尾，排队任务取消并拒绝新任务", async () => {
  const engine = new TaskEngine();
  let finish!: () => void, queuedRan = false;
  const first = engine.enqueue({ type: "transform", title: "当前任务", run: async () => { await new Promise<void>((resolve) => { finish = resolve; }); return { summary: "完成", artifacts: [] }; } });
  const second = engine.enqueue({ type: "transform", title: "排队任务", run: async () => { queuedRan = true; return { summary: "不应执行", artifacts: [] }; } });
  await Promise.resolve();
  engine.stopAccepting();
  await assert.rejects(engine.enqueue({ type: "transform", title: "新任务", run: async () => ({ summary: "", artifacts: [] }) }), /关闭/);
  finish();
  await engine.drain();
  assert.equal((await first).status, "completed");
  assert.equal((await second).status, "failed");
  assert.match((await second).error ?? "", /取消/);
  assert.equal(queuedRan, false);
});
