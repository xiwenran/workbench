import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import { stopService } from "../src/lifecycle.js";

class FakeService extends EventEmitter {
  pid: number | undefined = 321;
  messages: unknown[] = [];
  killed = false;
  responds = true;
  postMessage(message: unknown) { this.messages.push(message); if (this.responds) queueMicrotask(() => { this.pid = undefined; this.emit("exit", 0); }); }
  kill() { this.killed = true; this.pid = undefined; this.emit("exit", 1); return true; }
}
test("关闭先等待服务自行结束，不结束其他进程", async () => {
  const service = new FakeService(); await stopService(service, 100);
  assert.deepEqual(service.messages, [{ type: "stop" }]); assert.equal(service.killed, false);
  assert.equal(service.listenerCount("exit"), 0);
});
test("服务超时只结束持有的服务进程", async () => {
  const service = new FakeService(); service.responds = false; await stopService(service, 5); assert.equal(service.killed, true);
});
test("启动中的进程尚无pid时也必须发送关闭消息", async () => {
  const starting = new FakeService(); starting.pid = undefined; await stopService(starting, 5);
  assert.deepEqual(starting.messages, [{ type: "stop" }]); assert.equal(starting.killed, false);
});
