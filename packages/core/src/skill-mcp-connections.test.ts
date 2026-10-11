import test from "node:test";
import assert from "node:assert/strict";
import { readSkillMcpConnections, skillMcpConnectionCheck, type SkillMcpServer } from "./skill-mcp-connections.js";
import type { NativeSkill, SkillDependencyCheck } from "./conversation-types.js";

const server: SkillMcpServer = { name: "draw", pluginId: "fixture", runtimeStatus: "connected", httpOrigin: "https://example.invalid", toolsError: null };
const skill: NativeSkill = { name: "fixture", description: "", path: "/fixture/SKILL.md", pluginId: "fixture" };
const dependency = { type: "mcp", value: "draw", transport: "http", url: "https://example.invalid/mcp" };
const local: SkillDependencyCheck = { status: "unverified", evidence: "none", reason: "未主动连接服务。" };

test("读取精确线程分页，连接与来源匹配才报告就绪，仍不冒充技能执行", async () => {
  const calls: object[] = [];
  const snapshot = await readSkillMcpConnections("own", async params => { calls.push(params); return { data: calls.length === 1 ? [] : [server], nextCursor: calls.length === 1 ? "next" : null }; });
  assert.deepEqual(calls, [{ threadId: "own", detail: "toolsAndAuthOnly", limit: 64 }, { threadId: "own", detail: "toolsAndAuthOnly", limit: 64, cursor: "next" }]);
  const result = skillMcpConnectionCheck(skill, dependency, local, snapshot);
  assert.equal(result.status, "connection_ready"); assert.equal(result.evidence, "native_connection"); assert.match(result.reason, /尚未执行技能/);
  assert.equal(skillMcpConnectionCheck(skill, dependency, local).status, "unverified");
});
test("插件、地址或传输不符、重名、未登录与工具发现失败均不报告就绪", () => {
  for (const value of [{ ...server, pluginId: "other" }, { ...server, httpOrigin: "https://other.invalid" }, { ...server, runtimeStatus: "authenticationRequired" }, { ...server, toolsError: "failed" }, { ...server, runtimeStatus: null }]) {
    assert.notEqual(skillMcpConnectionCheck(skill, dependency, local, { state: "read", servers: [value] }).status, "connection_ready");
  }
  assert.notEqual(skillMcpConnectionCheck(skill, dependency, local, { state: "read", servers: [server, server] }).status, "connection_ready");
  const credentialled = new URL(dependency.url); credentialled.username = "fixture"; credentialled.password = "fixture";
  assert.notEqual(skillMcpConnectionCheck(skill, { ...dependency, url: credentialled.href }, local, { state: "read", servers: [server] }).status, "connection_ready");
  assert.notEqual(skillMcpConnectionCheck(skill, { ...dependency, transport: "stdio", url: undefined }, local, { state: "read", servers: [server] }).status, "connection_ready");
  assert.notEqual(skillMcpConnectionCheck(skill, { ...dependency, transport: "stdio" }, local, { state: "read", servers: [server] }).status, "connection_ready");
  assert.notEqual(skillMcpConnectionCheck(skill, { ...dependency, url: undefined }, local, { state: "read", servers: [{ ...server, httpOrigin: null }] }).status, "connection_ready");
  assert.notEqual(skillMcpConnectionCheck(skill, { ...dependency, transport: "future" }, local, { state: "read", servers: [server] }).status, "connection_ready");
});
test("读取失败、重复分页和畸形原生字段保留未核验，错误不回显服务正文", async () => {
  const fail = await readSkillMcpConnections("own", async () => { throw new Error("private fixture text"); });
  assert.equal(fail.state, "unverified"); assert.doesNotMatch(JSON.stringify(fail), /private fixture text/);
  const unloaded = await readSkillMcpConnections("own", async () => { throw new Error("Codex -32600: thread is not loaded"); });
  assert.equal(unloaded.state, "unverified"); assert.match(JSON.stringify(unloaded), /尚未装载/);
  for (const response of [{ data: [ { ...server, runtimeStatus: "future" } ], nextCursor: null }, { data: [server], nextCursor: 3 }, { data: [server], nextCursor: "same" }]) {
    assert.equal((await readSkillMcpConnections("own", async () => response)).state, "unverified");
  }
});
