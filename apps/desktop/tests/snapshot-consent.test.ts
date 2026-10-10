import test from "node:test";
import assert from "node:assert/strict";
import { SnapshotConsent } from "../src/snapshot-consent.js";
test("窗口选择单次消费、超时拒绝和新的选择清除旧授权", () => {
  const gate = new SnapshotConsent();
  const first = gate.list([{ id: "window-1", name: "窗口一" }, { id: "window-2", name: "窗口二" }], 10);
  assert.notEqual(first[0].token, "window-1");
  assert.equal(gate.consume(first[0].token, 11), "window-1");
  assert.throws(() => gate.consume(first[1].token, 12));
  const expired = gate.list([{ id: "window-1", name: "窗口一" }], 10);
  assert.throws(() => gate.consume(expired[0].token, 120010));
  const cancelled = gate.list([{ id: "window-1", name: "窗口一" }], 10); gate.clear();
  assert.throws(() => gate.consume(cancelled[0].token, 11));
});
