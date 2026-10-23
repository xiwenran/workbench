import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ConversationCollaborationStore, collaborationHash } from "./conversation-collaboration-store.js";

test("协作账本串行原子更新、重新打开保持全部操作", async () => {
  const dir = await fs.mkdtemp(path.join(process.env.COLLAB_TEST_ROOT ?? os.tmpdir(), "collab-store-")), file = path.join(dir, "state.json");
  const store = new ConversationCollaborationStore(file);
  await Promise.all(Array.from({ length: 12 }, (_, index) => store.update(s => { s.operations.push({ operationId: `operation-${index}`, payloadHash: collaborationHash(index), state: "pending", entityId: String(index) }); })));
  assert.equal((await new ConversationCollaborationStore(file).read()).operations.length, 12);
  await assert.rejects(store.update(() => { throw new Error("回调失败"); }), /回调失败/);
  assert.equal((await store.read()).operations.length, 12);
  assert.equal(collaborationHash({ b: 2, a: 1 }), collaborationHash({ a: 1, b: 2 }));
});

test("损坏账本拒绝覆盖，失败不会伪造空状态", async () => {
  const dir = await fs.mkdtemp(path.join(process.env.COLLAB_TEST_ROOT ?? os.tmpdir(), "collab-broken-")), file = path.join(dir, "state.json");
  await fs.writeFile(file, '{"version":1,"tasks":null}');
  const store = new ConversationCollaborationStore(file);
  await assert.rejects(store.read(), /损坏/);
  await assert.rejects(store.update(() => {}), /损坏/);
  assert.equal(await fs.readFile(file, "utf8"), '{"version":1,"tasks":null}');
});

test("损坏的接续身份或操作记录不能在重开时被静默接受", async () => {
  const dir = await fs.mkdtemp(path.join(process.env.COLLAB_TEST_ROOT ?? os.tmpdir(), "collab-handoff-broken-")), file = path.join(dir, "state.json");
  for (const preview of [
    { previewId: "handoff-one", contract: {}, action: "executor-handoff" },
    { previewId: "handoff-two", contract: {}, transfer: { state: "unknown", candidateThreadId: "child" } }
  ]) {
    const raw = JSON.stringify({ version: 1, tasks: [], messages: [], questions: [], operations: [], previews: [preview] });
    await fs.writeFile(file, raw);
    const store = new ConversationCollaborationStore(file);
    await assert.rejects(store.read(), /交接账本损坏/); await assert.rejects(store.update(() => {}), /交接账本损坏/);
    assert.equal(await fs.readFile(file, "utf8"), raw);
  }
});
