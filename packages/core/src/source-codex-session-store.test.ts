import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { SourceCodexSessionStore } from "./source-codex-session-store.js";

const row = (type: string, payload: unknown) => JSON.stringify({ type, timestamp: "2026-10-04T00:00:00Z", payload }) + "\n";
async function fixture(body?: string) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-source-test-"));
  const home = path.join(root, "home"); const directory = path.join(home, "sessions/2026/10/04"); await fs.mkdir(directory, { recursive: true });
  const id = randomUUID(); const cwd = root;
  const file = path.join(directory, `rollout-2026-10-04-${id}.jsonl`);
  const content = row("session_meta", { id, cwd, timestamp: "2026-10-04T00:00:00Z", base_instructions: "PRIVATE INSTRUCTIONS" }) + (body ?? (
    row("event_msg", { type: "task_started", turn_id: "turn-1" }) +
    row("response_item", { type: "message", role: "user", content: [{ type: "input_text", text: "公开问题" }] }) +
    row("response_item", { type: "reasoning", encrypted_content: "PRIVATE REASONING" }) +
    row("response_item", { type: "message", role: "developer", content: [{ type: "input_text", text: "PRIVATE DEVELOPER" }] }) +
    row("response_item", { type: "message", role: "assistant", content: [{ type: "output_text", text: "公开回答" }] }) +
    row("response_item", { type: "new_public_type", bytes: "PRIVATE BYTES" }) +
    row("event_msg", { type: "task_complete", turn_id: "turn-1" })
  ));
  await fs.writeFile(file, content); return { root, home, directory, file, id, content, store: new SourceCodexSessionStore(home) };
}

test("原记录列表只读元数据与名称索引，公开页过滤指令、reasoning和媒体并提示未知项", async () => {
  const f = await fixture();
  await fs.writeFile(path.join(f.home, "session_index.jsonl"), row("ignored", {}) + JSON.stringify({ id: f.id, thread_name: "原生标题" }) + "\n");
  const [source] = (await f.store.list()).sources; assert.ok(source); assert.equal(source.title, "原生标题");
  assert.equal("path" in source, false);
  const page = await f.store.readPage(source.sourceKey, source.revision);
  assert.deepEqual(page.items.map((item) => item.type), ["userMessage", "agentMessage", "unsupported"]);
  assert.equal(page.readOnly, true); assert.match(page.warnings.join(), /未支持/);
  assert.doesNotMatch(JSON.stringify(page), /PRIVATE/);
  assert.equal(await fs.readFile(f.file, "utf8"), f.content);
  await assert.rejects(f.store.readPage("../auth.json", source.revision), /失效/);
});

test("旧版恢复只识别缺少终态的最后一轮，明确停止或目录错配不会被当作中断", async () => {
  const f = await fixture(row("event_msg", { type: "task_started", turn_id: "turn-1" }));
  const owner = { threadId: f.id, cwd: f.root, turnId: "turn-1" };
  assert.equal(await f.store.unfinishedTurnStartedAt(f.file, owner), "2026-10-04T00:00:00Z");
  assert.equal(await f.store.unfinishedTurnStartedAt(f.file, { ...owner, cwd: f.home }), undefined);
  await fs.appendFile(f.file, row("event_msg", { type: "turn_aborted", turn_id: "turn-1", reason: "interrupted" }));
  assert.equal(await f.store.unfinishedTurnStartedAt(f.file, owner), undefined);
  await fs.appendFile(f.file, row("event_msg", { type: "task_started", turn_id: "turn-2" }));
  assert.equal(await f.store.unfinishedTurnStartedAt(f.file, owner), undefined);
  assert.equal(await f.store.unfinishedTurnStartedAt(f.file, { ...owner, turnId: "turn-2" }), "2026-10-04T00:00:00Z");
});

test("公开消息通道采用允许清单，response和event均不泄露分析、内部或未知通道且来源hash不变", async () => {
  let body = row("response_item", { type: "message", role: "user", content: [{ type: "input_text", text: "PUBLIC_USER" }] });
  for (const [channel, phase, marker] of [
    [undefined, undefined, "PUBLIC_LEGACY"], ["commentary", "commentary", "PUBLIC_COMMENTARY"],
    ["final", "final_answer", "PUBLIC_FINAL"], [undefined, "final_answer", "PUBLIC_PHASE_FINAL"],
    ["analysis", undefined, "PRIVATE_ANALYSIS"], ["internal", undefined, "PRIVATE_INTERNAL"],
    ["config", undefined, "PRIVATE_CONFIG"], ["future_unknown", undefined, "PRIVATE_UNKNOWN_CHANNEL"],
    [undefined, "analysis", "PRIVATE_ANALYSIS_PHASE"], ["final", "future_unknown", "PRIVATE_UNKNOWN_PHASE"],
    ["analysis", "final_answer", "PRIVATE_ANALYSIS_WITH_FINAL_PHASE"]
  ] as Array<[string | undefined, string | undefined, string]>) {
    body += row("response_item", { type: "message", role: "assistant", channel, phase, content: [{ type: "output_text", text: marker }] });
    body += row("event_msg", { type: "agent_message", channel, phase, message: marker });
  }
  for (const role of ["developer", "system"]) body += row("response_item", { type: "message", role, channel: "final", content: [{ type: "input_text", text: `PRIVATE_${role}` }] });
  body += row("turn_context", { config: "PRIVATE_CONFIG_CONTEXT" }) + row("response_item", { type: "reasoning", summary: "PRIVATE_REASONING" });
  const f = await fixture(body); const before = createHash("sha256").update(await fs.readFile(f.file)).digest("hex");
  const [source] = (await f.store.list()).sources; assert.ok(source);
  const page = await f.store.readPage(source.sourceKey, source.revision);
  assert.deepEqual(page.items.map((item) => item.text), ["PUBLIC_USER", "PUBLIC_LEGACY", "PUBLIC_COMMENTARY", "PUBLIC_FINAL", "PUBLIC_PHASE_FINAL"]);
  assert.doesNotMatch(JSON.stringify(page), /PRIVATE/);
  assert.equal(createHash("sha256").update(await fs.readFile(f.file)).digest("hex"), before);
});

test("原记录拒绝符号链接和越界文件，source key和revision失效明确报错", async () => {
  const f = await fixture(); const [source] = (await f.store.list()).sources; assert.ok(source);
  await fs.rename(f.file, path.join(f.root, "outside.jsonl"));
  await fs.symlink(path.join(f.root, "outside.jsonl"), f.file);
  await assert.rejects(f.store.readPage(source.sourceKey, source.revision), /符号链接/);
  await assert.rejects(f.store.readPage(source.sourceKey, "wrong"), /版本/);
  const linkedHome = path.join(f.root, "linkedHome"); await fs.symlink(f.home, linkedHome);
  await assert.rejects(new SourceCodexSessionStore(linkedHome).list(), /符号链接/);
});

test("公开历史按opaque cursor分页，部分末行明确提示且拒绝导入", async () => {
  let body = "";
  for (let i = 0; i < 45; i++) body += row("response_item", { type: "message", role: "user", content: [{ type: "input_text", text: `消息${i}` }] });
  const f = await fixture(body + '{"partial":'); const [source] = (await f.store.list()).sources; assert.ok(source);
  const first = await f.store.readPage(source.sourceKey, source.revision); assert.equal(first.items.length, 30); assert.ok(first.nextCursor);
  const second = await f.store.readPage(source.sourceKey, source.revision, first.nextCursor); assert.equal(second.items.length, 15); assert.equal(second.nextCursor, null); assert.match(second.warnings.join(), /末行/);
  assert.equal(new Set([...first.items, ...second.items].map((item) => item.id)).size, 45);
  await assert.rejects(f.store.withSnapshot(source.sourceKey, source.revision, path.join(f.root, "temp"), async () => {}), /末行/);
  assert.deepEqual(await fs.readdir(path.join(f.root, "temp")), []);
});

test("导入只接受匹配的完成回合与稳定revision，快照保持原字节且消费后清理", async () => {
  const f = await fixture(); const [source] = (await f.store.list()).sources; assert.ok(source);
  let snapshotPath = "";
  await f.store.withSnapshot(source.sourceKey, source.revision, path.join(f.root, "temp"), async (snapshot) => {
    snapshotPath = snapshot.path; assert.equal(await fs.readFile(snapshot.path, "utf8"), f.content);
    assert.equal(snapshot.sha256, createHash("sha256").update(f.content).digest("hex"));
  });
  await assert.rejects(fs.stat(snapshotPath), /ENOENT/); assert.equal(await fs.readFile(f.file, "utf8"), f.content);
  await fs.appendFile(f.file, row("event_msg", { type: "task_started", turn_id: "turn-2" }));
  await assert.rejects(f.store.readPage(source.sourceKey, source.revision), /变化/);
  const [active] = (await f.store.list()).sources; assert.ok(active);
  await assert.rejects(f.store.withSnapshot(active.sourceKey, active.revision, path.join(f.root, "temp"), async () => {}), /最后回合未完成/);
  await fs.appendFile(f.file, row("event_msg", { type: "task_complete", turn_id: "wrong-turn" }));
  const [mismatch] = (await f.store.list()).sources; assert.ok(mismatch);
  await assert.rejects(f.store.withSnapshot(mismatch.sourceKey, mismatch.revision, path.join(f.root, "temp"), async () => {}), /无法匹配/);
});

test("超过64MiB及16MiB单行明确拒绝，大型图片行可读但媒体bytes不返回", async () => {
  const f = await fixture(row("response_item", { type: "image_generation_call", result: "A".repeat(2 * 1024 * 1024) }));
  const [source] = (await f.store.list()).sources; assert.ok(source);
  const page = await f.store.readPage(source.sourceKey, source.revision); assert.equal(page.items[0]?.type, "imageGeneration"); assert.ok(JSON.stringify(page).length < 4096);
  const handle = await fs.open(f.file, "r+"); await handle.truncate(65 * 1024 * 1024); await handle.close();
  await assert.rejects(f.store.readPage(source.sourceKey, source.revision), /64 MiB/);
  const large = await fixture(row("response_item", { type: "message", role: "assistant", content: [{ type: "output_text", text: "大".repeat(6 * 1024 * 1024) }] }));
  const [big] = (await large.store.list()).sources; assert.ok(big);
  await assert.rejects(large.store.readPage(big.sourceKey, big.revision), /16 MiB/);
});

test("同回合event/response消息副本跨分页去重，不合并下一回合的同文消息", async () => {
  let body = row("event_msg", { type: "task_started", turn_id: "one" });
  for (let i = 0; i < 30; i++) body += row("event_msg", { type: "user_message", message: `公开${i}` }) + row("response_item", { type: "message", role: "user", content: [{ type: "input_text", text: `公开${i}` }] });
  body += row("event_msg", { type: "task_complete", turn_id: "one" }) + row("event_msg", { type: "task_started", turn_id: "two" }) + row("event_msg", { type: "user_message", message: "公开0" });
  const f = await fixture(body); const [source] = (await f.store.list()).sources; assert.ok(source);
  const first = await f.store.readPage(source.sourceKey, source.revision); assert.equal(first.items.length, 30); assert.ok(first.nextCursor);
  const second = await f.store.readPage(source.sourceKey, source.revision, first.nextCursor); assert.equal(second.items.length, 1); assert.equal(second.items[0]?.text, "公开0");
});

test("元数据列表分页与候选上限明确提示，不完整新用户消息拒绝导入", async () => {
  const f = await fixture();
  for (let i = 0; i < 202; i++) {
    const id = randomUUID(); await fs.writeFile(path.join(f.directory, `rollout-${id}.jsonl`), row("session_meta", { id, cwd: f.root, timestamp: "2026-10-04T00:00:00Z" }));
  }
  const first = await f.store.list(); assert.equal(first.sources.length, 30); assert.ok(first.nextCursor); assert.match(first.warnings.join(), /不是全部历史/);
  const second = await f.store.list(first.nextCursor); assert.equal(second.sources.length, 30);
  assert.equal(first.sources.some((entry) => second.sources.some((next) => next.sourceKey === entry.sourceKey)), false);
  const complete = await fixture(); await fs.appendFile(complete.file, row("response_item", { type: "message", role: "user", content: [{ type: "input_text", text: "新的未完成问题" }] }));
  const [source] = (await complete.store.list()).sources; assert.ok(source);
  await assert.rejects(complete.store.withSnapshot(source.sourceKey, source.revision, path.join(complete.root, "temp"), async () => {}), /最后回合未完成/);
});

test("分页来源仅在临时副本首行适配为legacy，原始SHA和其余元数据及正文bytes保持，未知模式拒绝", async () => {
  const f = await fixture(); const original = Buffer.from(f.content); const newline = original.indexOf(10);
  const header = JSON.parse(original.subarray(0, newline).toString("utf8")); header.payload.history_mode = "paginated";
  header.payload.extra_fixture_metadata = { preserve: true };
  const paginated = Buffer.concat([Buffer.from(JSON.stringify(header) + "\n"), original.subarray(newline + 1)]);
  await fs.writeFile(f.file, paginated); const sourceSha = createHash("sha256").update(paginated).digest("hex");
  const [source] = (await f.store.list()).sources; assert.ok(source);
  await f.store.withSnapshot(source.sourceKey, source.revision, path.join(f.root, "temp"), async (snapshot) => {
    assert.equal(snapshot.originalHistoryMode, "paginated"); assert.equal(snapshot.sha256, sourceSha);
    const bytes = await fs.readFile(snapshot.path); const boundary = bytes.indexOf(10);
    const adapted = JSON.parse(bytes.subarray(0, boundary).toString("utf8"));
    assert.deepEqual(adapted, { ...header, payload: { ...header.payload, history_mode: "legacy" } });
    assert.deepEqual(bytes.subarray(boundary + 1), paginated.subarray(paginated.indexOf(10) + 1));
  });
  assert.deepEqual(await fs.readFile(f.file), paginated);
  assert.equal(createHash("sha256").update(await fs.readFile(f.file)).digest("hex"), sourceSha);
  header.payload.history_mode = "future_unknown";
  await fs.writeFile(f.file, Buffer.concat([Buffer.from(JSON.stringify(header) + "\n"), original.subarray(newline + 1)]));
  const [unknown] = (await f.store.list()).sources; assert.ok(unknown);
  let consumed = false;
  await assert.rejects(f.store.withSnapshot(unknown.sourceKey, unknown.revision, path.join(f.root, "temp"), async () => { consumed = true; }), /历史模式暂未支持/);
  assert.equal(consumed, false); assert.deepEqual(await fs.readdir(path.join(f.root, "temp")), []);
});

async function importedTargetFixture() {
  const f = await fixture(); const home = path.join(f.root, "managed"); await fs.mkdir(path.join(home, "sessions"), { recursive: true });
  const id = randomUUID(); const file = path.join(home, "sessions", `rollout-${id}.jsonl`);
  const owner = { threadId: id, cwd: f.root, sourceThreadId: f.id, sourceCwd: f.root, importedAt: "2026-10-04T00:00:00Z" };
  const first = row("session_meta", { id, cwd: owner.cwd, timestamp: "2026-10-04T00:00:00Z", forked_from_id: f.id, history_mode: "legacy" });
  let content = first + f.content.split("\n")[0] + "\n";
  for (const turn of ["old-one", "old-two"]) {
    content += row("event_msg", { type: "task_started", turn_id: turn });
    content += row("response_item", { type: "message", role: "user", content: [{ type: "input_text", text: `${turn}公开问题` }] });
    for (const channel of ["analysis", "internal", "unknown_future"]) content += row("response_item", { type: "message", role: "assistant", channel, content: [{ type: "output_text", text: "PRIVATE_CHANNEL" }] });
    content += row("response_item", { type: "message", role: "assistant", phase: "analysis", content: [{ type: "output_text", text: "PRIVATE_PHASE" }] });
    content += row("response_item", { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: `${turn}公开回答` }] });
    content += row("event_msg", { type: "task_complete", turn_id: turn });
  }
  await fs.writeFile(file, content); return { ...f, targetHome: home, targetFile: file, owner, targetContent: content, reader: new SourceCodexSessionStore(home), first };
}

test("无legacy消息事件的目标日志按原turn补公开文字，过滤analysis并不改源目标字节", async () => {
  const f = await importedTargetFixture();
  const restored = await f.reader.readImportedTextTurns(f.targetFile, f.owner, ["old-two"]);
  assert.deepEqual([...restored.keys()], ["old-two"]);
  assert.deepEqual(restored.get("old-two")?.records.map((item) => item.text), ["old-two公开问题", "old-two公开回答"]);
  assert.doesNotMatch(JSON.stringify([...restored]), /PRIVATE|old-one/);
  assert.match(restored.get("old-two")?.warnings.join() ?? "", /未完整还原/);
  assert.equal(await fs.readFile(f.targetFile, "utf8"), f.targetContent); assert.equal(await fs.readFile(f.file, "utf8"), f.content);
  await fs.appendFile(f.targetFile, [
    { type: "event_msg", payload: { type: "task_started", turn_id: "after-import" } },
    { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "新回合不补" }] } },
    { type: "event_msg", payload: { type: "task_complete", turn_id: "after-import" } }
  ].map((entry) => JSON.stringify({ ...entry, timestamp: "2026-10-05T00:00:00Z" }) + "\n").join(""));
  assert.equal((await f.reader.readImportedTextTurns(f.targetFile, f.owner, ["after-import"])).size, 0);
});

test("目标补文拒绝路径越界、来源或cwd串线和缺少完成边界，不放开任意日志读取", async () => {
  const f = await importedTargetFixture();
  await assert.rejects(f.reader.readImportedTextTurns(f.file, f.owner, ["old-one"]), /路径或身份/);
  await assert.rejects(f.reader.readImportedTextTurns(f.targetFile, { ...f.owner, sourceThreadId: randomUUID() }, ["old-one"]), /来源身份/);
  await assert.rejects(f.reader.readImportedTextTurns(f.targetFile, { ...f.owner, cwd: path.join(f.root, "wrong") }, ["old-one"]), /来源身份/);
  await assert.rejects(f.reader.readImportedTextTurns(f.targetFile, f.owner, ["not-in-log"]), /无法匹配/);
  const alias = path.join(f.targetHome, "sessions", `rollout-alias-${f.owner.threadId}.jsonl`); await fs.symlink(f.targetFile, alias);
  await assert.rejects(f.reader.readImportedTextTurns(alias, f.owner, ["old-one"]), /符号链接/);
});

test("目标补文单turn条数和长文字限额明确提示，不合成native执行条目", async () => {
  const f = await importedTargetFixture();
  let body = f.first + row("event_msg", { type: "task_started", turn_id: "long-turn" });
  for (let i = 0; i < 101; i++) body += row("response_item", { type: "message", role: "assistant", channel: "final", content: [{ type: "output_text", text: i === 0 ? "长".repeat(20_000) : `公开${i}` }] });
  body += row("response_item", { type: "custom_tool_call", name: "apply_patch", input: "PRIVATE_TOOL_INPUT" }) + row("event_msg", { type: "task_complete", turn_id: "long-turn" });
  await fs.writeFile(f.targetFile, body);
  const restored = (await f.reader.readImportedTextTurns(f.targetFile, f.owner, ["long-turn"])).get("long-turn")!;
  assert.equal(restored.records.length, 100); assert.equal(restored.records[0]?.text.length, 16_384); assert.equal(restored.records[0]?.truncated, true);
  assert.match(restored.warnings.join(), /截断/); assert.match(restored.warnings.join(), /条目达到/);
  assert.ok(restored.records.every((item) => item.type === "agentMessage")); assert.doesNotMatch(JSON.stringify(restored), /PRIVATE_TOOL_INPUT/);
});
