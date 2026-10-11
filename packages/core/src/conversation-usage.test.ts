import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { readConversationUsage } from "./conversation-usage.js";

test("只读当前原生记录的最新累计，重复事件不加倍，重开保留用量", async () => {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-usage-")));
  await fs.mkdir(path.join(home, "sessions"));
  const file = path.join(home, "sessions", "rollout-own.jsonl");
  const counts = { total_tokens: 120, input_tokens: 100, cached_input_tokens: 40, output_tokens: 20, reasoning_output_tokens: 5 };
  const event = { type: "event_msg", payload: { type: "token_count", info: { last_token_usage: counts, total_token_usage: { ...counts, total_tokens: 240 }, model_context_window: 1000 } } };
  const text = [JSON.stringify({ type: "session_meta", payload: { id: "own" } }), JSON.stringify(event), JSON.stringify(event)].join("\n") + "\n";
  await fs.writeFile(file, text); const before = await fs.stat(file);
  const result = await readConversationUsage(home, { id: "own", path: file });
  assert.equal(result.usage?.total.totalTokens, 240); assert.equal(result.usage?.last.cachedInputTokens, 40);
  assert.deepEqual(await readConversationUsage(home, { id: "own", path: file }), result);
  assert.equal(await fs.readFile(file, "utf8"), text); assert.equal((await fs.stat(file)).mtimeMs, before.mtimeMs);
  await fs.mkdir(path.join(home, "archived_sessions")); const archived = path.join(home, "archived_sessions", "own.jsonl");
  await fs.rename(file, archived); assert.equal((await readConversationUsage(home, { id: "own", path: archived })).usage?.total.totalTokens, 240);
});

test("其他客户端、符号链接、归属不符和非法计数明确拒绝，无记录不伪造零", async () => {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-usage-boundary-")));
  const outside = path.join(home, "other.jsonl"); await fs.writeFile(outside, "{}\n");
  await assert.rejects(readConversationUsage(home, { id: "own", path: outside }), /独立运行目录/);
  await fs.mkdir(path.join(home, "sessions")); const link = path.join(home, "sessions", "link.jsonl"); await fs.symlink(outside, link);
  await assert.rejects(readConversationUsage(home, { id: "own", path: link }), /重定向/);
  const file = path.join(home, "sessions", "own.jsonl"); await fs.writeFile(file, JSON.stringify({ type: "session_meta", payload: { id: "other" } }) + "\n");
  await assert.rejects(readConversationUsage(home, { id: "own", path: file }), /归属/);
  await fs.writeFile(file, JSON.stringify({ type: "session_meta", payload: { id: "own" } }) + "\n");
  assert.equal((await readConversationUsage(home, { id: "own", path: file })).usage, null);
  await fs.appendFile(file, JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { total_tokens: -1 }, total_token_usage: {}, model_context_window: 100 } } }) + "\n");
  await assert.rejects(readConversationUsage(home, { id: "own", path: file }), /无效计数/);
});
