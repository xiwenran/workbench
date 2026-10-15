import test from "node:test";
import assert from "node:assert/strict";
import { codexAccountApi, remainingPercent, resetTime, validPreference } from "./codex-account-api.js";
import type { CodexAccountStatus } from "@core/codex-account-types.js";

test("额度区分已用、未知与 Unix 秒", () => {
  assert.equal(remainingPercent({ usedPercent: 23, windowDurationMins: 300, resetsAt: null }), "77%");
  assert.equal(remainingPercent({ usedPercent: null, windowDurationMins: null, resetsAt: null }), "暂不可用");
  const resetsAt = 1_900_000_000;
  assert.equal(resetTime({ usedPercent: 0, windowDurationMins: 300, resetsAt }), new Date(resetsAt * 1000).toLocaleString("zh-CN"));
});

test("不存在或旧模型与不支持强度不会自动换成默认模型", () => {
  const status = { preference: null, models: [{ id: "m", model: "m", supportedReasoningEfforts: ["medium"], isDefault: true }] } as unknown as CodexAccountStatus;
  assert.equal(validPreference(status), false);
  assert.equal(validPreference(status, { model: "old", effort: "medium" }), false);
  assert.equal(validPreference(status, { model: "m", effort: "high" }), false);
  assert.equal(validPreference(status, { model: "m", effort: "medium" }), true);
  status.models[0].defaultReasoningEffort = "medium";
  assert.equal(validPreference(status), true);
  status.preference = { model: "old", effort: "medium" };
  assert.equal(validPreference(status), false);
});

test("偏好独立同源保存；过期登录提供明确错误", async () => {
  const original = globalThis.fetch;
  const requests: { path: string; init?: RequestInit }[] = [];
  globalThis.fetch = async (path, init) => {
    requests.push({ path: String(path), init });
    return requests.length === 1 ? new Response(JSON.stringify({ model: "m", effort: "medium" })) : new Response("{}", { status: 409 });
  };
  try {
    await codexAccountApi.preferences({ model: "m", effort: "medium" });
    assert.equal(requests[0].path, "/api/codex/account/preferences");
    assert.equal(requests[0].init?.method, "PUT");
    assert.equal(requests[0].init?.credentials, "same-origin");
    await assert.rejects(codexAccountApi.cancel("expired"), /已失效/);
  } finally { globalThis.fetch = original; }
});

test("多个面板共用账号SSE，断连提示且最后退订才关闭", () => {
  const original = globalThis.EventSource;
  let fake: { onerror: (() => void) | null; closed: boolean; handler?: (event: unknown) => void };
  let created=0,secondReceived='';
  class FakeEventSource {
    onerror = null; closed = false; handler?: (event: unknown) => void;
    constructor() { fake = this; created++; }
    addEventListener(_name: string, handler: (event: unknown) => void) { this.handler = handler; }
    close() { this.closed = true; }
  }
  globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;
  let disconnected = false; let received = "";
  try {
    const close = codexAccountApi.subscribe((value) => { received = value.state; }, () => { disconnected = true; });
    const second=codexAccountApi.subscribe(value=>{secondReceived=value.state;},()=>{});
    assert.equal(created,1);
    fake!.handler!({ data: JSON.stringify({ state: "signed-out" }) });
    assert.equal(received, "signed-out");
    assert.equal(secondReceived,'signed-out');
    fake!.onerror!(); assert.equal(disconnected, true);
    close(); assert.equal(fake!.closed, false);second();assert.equal(fake!.closed,true);
  } finally { globalThis.EventSource = original; }
});
