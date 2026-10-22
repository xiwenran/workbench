import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import test from "node:test";
import { stopOwnedProcess } from "./owned-process.js";

test("dispose与close并发收尾只终止一次所属进程组，后续调用不碰已退出PID", { skip: process.platform === "win32" }, async context => {
  const calls: Array<[number, unknown]> = [];
  context.mock.method(process, "kill", (pid: number, signal: unknown) => {
    calls.push([pid, signal]);
    if (signal === 0) throw Object.assign(new Error("gone"), { code: "ESRCH" });
    return true;
  });
  const child = { pid: 123456 } as ChildProcess;
  await Promise.all([stopOwnedProcess(child), stopOwnedProcess(child)]);
  await stopOwnedProcess(child);
  assert.deepEqual(calls, [[-123456, "SIGTERM"], [-123456, 0]]);
});

test("进程组确实无权停止时传播真实错误，不将失败当成取消成功", { skip: process.platform === "win32" }, async context => {
  context.mock.method(process, "kill", () => { throw Object.assign(new Error("denied"), { code: "EPERM" }); });
  const child = { pid: 123457 } as ChildProcess;
  await assert.rejects(stopOwnedProcess(child), { code: "EPERM" });
  await assert.rejects(stopOwnedProcess(child), { code: "EPERM" });
});
