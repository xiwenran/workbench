import assert from "node:assert/strict";
import test from "node:test";
import { createShellExecutor } from "./system-shell.js";

test("结构化 CLI 参数逐字传递，shell 特殊字符不会被执行", async () => {
  const executor = createShellExecutor();
  try {
    const argument = "路径 空格 ' \" $(echo injection) & %PATH%";
    const result = await executor.execute({
      cmd: "ignored shell command", executable: process.execPath,
      args: ["-e", "process.stdout.write(JSON.stringify(process.argv.slice(1)))", argument]
    });
    assert.deepEqual(JSON.parse(result), [argument]);
    assert.equal(await executor.execute({ cmd: "echo legacy" }), "legacy");
  } finally { await executor.dispose(); }
});

test("所属执行器停止正在运行的子任务，关闭后拒绝启动", async () => {
  const executor = createShellExecutor();
  const task = executor.execute({
    cmd: "unused", executable: process.execPath,
    args: ["-e", "setInterval(()=>{},1000)"]
  });
  const rejected = assert.rejects(task, /取消/);
  await executor.dispose();
  await rejected;
  await assert.rejects(executor.execute({ cmd: "echo cannot-start" }), /已关闭/);
});
