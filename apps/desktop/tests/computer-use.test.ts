import test from "node:test";
import assert from "node:assert/strict";
import { DesktopComputerUse } from "../src/computer-use.js";

function fixture() {
  let permission = true, starts = 0, stops = 0, requests = 0, configureFails = false, stopFails = false;
  let exited: (() => void) | undefined;
  let waitFailed: ((error: Error) => void) | undefined;
  const connections: unknown[] = [];
  const runtime = { directory: "/resources/computer-use/darwin-arm64", binary: "/resources/computer-use/darwin-arm64/bin/cua-driver", sdk: "/sdk.js", version: "0.37.0" };
  class Host {
    async start() { starts++; return { generation: "test-generation", driverVersion: runtime.version, mcp: { command: runtime.binary, args: ["mcp"], environment: [] } }; }
    async stop() { stops++; if (stopFails) throw new Error("stop unavailable"); exited?.(); }
    waitForExit() { return new Promise<void>((resolve, reject) => { exited = resolve; waitFailed = reject; }); }
    uniffiDestroy() {}
  }
  const controller = new DesktopComputerUse({ resourceRoot: "/resources", platform: "darwin", arch: "arm64", bundleId: "test.workbench",
    permissions: () => ({ accessibility: permission, screenRecording: permission }),
    configure: async connection => { connections.push(connection); if (configureFails) throw new Error("engine unavailable"); },
    resolve: async () => runtime, loadSdk: async () => ({ EmbeddedCuaDriverHost: Host, requestMacOsPermissions: () => { requests++; return { accessibility: false, screenRecording: false }; } }) });
  return { controller, connections, set permission(value: boolean) { permission = value; },
    set configureFails(value: boolean) { configureFails = value; }, set stopFails(value: boolean) { stopFails = value; },
    failWait: () => waitFailed?.(new Error("lifetime transport unavailable")), exit: () => exited?.(), get counts() { return { starts, stops, requests }; } };
}

test("只读状态不启动驱动；默认准备注册工具且不弹出系统权限", async () => {
  const f = fixture();
  assert.equal((await f.controller.status()).state, "off");
  assert.equal(f.counts.starts, 0);
  f.permission = false;
  assert.equal((await f.controller.prepare()).state, "permission_required");
  assert.deepEqual(f.counts, { starts: 1, stops: 0, requests: 0 });
  assert.equal(f.connections.length, 1);
  f.permission = true;
  assert.equal((await f.controller.refresh()).state, "ready");
  assert.deepEqual(f.counts, { starts: 2, stops: 1, requests: 0 });
});

test("并发开启只启动一次；关闭同时撤销连接和停止官方宿主", async () => {
  const f = fixture();
  await Promise.all([f.controller.setEnabled(true), f.controller.setEnabled(true)]);
  assert.equal((await f.controller.status()).state, "ready");
  assert.equal(f.counts.starts, 1);
  assert.equal((await f.controller.setEnabled(false)).state, "off");
  assert.equal(f.connections.at(-1), null);
  assert.equal(f.counts.stops, 1);
});

test("引擎配置失败会停止实际驱动；退出后不能再次开启", async () => {
  const f = fixture(); f.configureFails = true;
  const result = await f.controller.setEnabled(true);
  assert.equal(result.state, "error"); assert.equal(result.enabled, false);
  assert.equal(f.counts.stops, 1);
  f.configureFails = false; await f.controller.dispose();
  await assert.rejects(f.controller.setEnabled(true), /正在退出/);
});

test("进程意外退出撤销工具连接，不能继续显示可用", async () => {
  const f = fixture(); await f.controller.setEnabled(true);
  f.exit(); await new Promise(resolve => setTimeout(resolve, 0));
  const state = await f.controller.status();
  assert.equal(state.state, "error"); assert.equal(state.enabled, false);
  assert.equal(f.connections.at(-1), null);
});

test("退出监测失败时主动停止实际驱动，而非假定进程已退出", async () => {
  const f = fixture(); await f.controller.prepare();
  f.failWait(); await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(f.counts.stops, 1);
  assert.equal(f.connections.at(-1), null);
  const state = await f.controller.status();
  assert.equal(state.enabled, false); assert.match(state.error!, /监测中断，已停止/);
});

test("退出监测与停止同时失败时保留宿主引用，暂停仍能重试停止", async () => {
  const f = fixture(); await f.controller.prepare(); f.stopFails = true;
  f.failWait(); await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal((await f.controller.status()).enabled, true);
  f.stopFails = false;
  assert.equal((await f.controller.setEnabled(false)).enabled, false);
  assert.equal(f.counts.stops, 2);
});
