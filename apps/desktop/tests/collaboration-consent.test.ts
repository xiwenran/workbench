import assert from "node:assert/strict";
import test from "node:test";
import { verify } from "node:crypto";
import fs from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { transpileModule } from "typescript";
import { DesktopCollaborationConsent, CollaborationSubmissionError } from "../src/collaboration-consent.js";
import { collaborationConsentPayload } from "../../../packages/core/src/conversation-collaboration-store.js";
import type { CollaborationConfirmInput, CollaborationPreview, CollaborationTask } from "../../../packages/core/src/conversation-types.js";

const input: CollaborationConfirmInput = { operationId: "confirm-operation", previewId: "preview-one", expectedContractHash: "hash", confirmed: true };
const preview = (): CollaborationPreview => ({ previewId: input.previewId, operationId: "prepare-one", controllerThreadId: "parent", contractHash: "hash", cwd: "/work", expiresAt: Date.now() + 60000,
  source: { kind: "ui-confirmation" }, contract: { name: "只读检查", goal: "读取并报告", references: [], writableFiles: [], completionCriteria: ["结果可核对"], resultLocations: [] } });

test("宿主按服务端确认卡签发一次授权，重复点击复用同一结果", async () => {
  const consent = new DesktopCollaborationConsent(); let prompts = 0, submissions = 0;
  const hooks = { readPreview: async () => preview(), ask: async (p: CollaborationPreview) => { prompts++; assert.deepEqual(p.contract.writableFiles, []); return true; },
    submit: async (signed: CollaborationConfirmInput) => {
      submissions++; assert.ok(signed.consent);
      assert.equal(verify(null, collaborationConsentPayload("parent", signed, signed.consent.expiresAt), consent.publicKey, Buffer.from(signed.consent.signature, "base64")), true);
      assert.equal(verify(null, collaborationConsentPayload("other", signed, signed.consent.expiresAt), consent.publicKey, Buffer.from(signed.consent.signature, "base64")), false);
      return { taskId: "created" } as CollaborationTask;
    } };
  const [a, b] = await Promise.all([consent.confirm("parent", input, hooks), consent.confirm("parent", input, hooks)]);
  assert.equal(a, b); assert.equal(prompts, 1); assert.equal(submissions, 1);
  assert.throws(() => consent.confirm("parent", { ...input, expectedContractHash: "changed" }, hooks), /其他范围/);
});

test("取消、确认卡篡改与过期不签发；发送结果未知不重试", async () => {
  let submissions = 0;
  const hooks = { readPreview: async () => preview(), ask: async () => false, submit: async () => { submissions++; throw new Error("响应丢失"); } };
  assert.equal(await new DesktopCollaborationConsent().confirm("parent", input, hooks), null);
  assert.equal(submissions, 0);
  await assert.rejects(new DesktopCollaborationConsent().confirm("other", input, hooks), /已变化/);
  await assert.rejects(new DesktopCollaborationConsent().confirm("parent", input, { ...hooks, readPreview: async () => ({ ...preview(), expiresAt: 1 }) }), /已变化/);
  const consent = new DesktopCollaborationConsent(), accepted = { ...hooks, ask: async () => true };
  await assert.rejects(consent.confirm("parent", input, accepted), /响应丢失/);
  await assert.rejects(consent.confirm("parent", input, accepted), /响应丢失/); assert.equal(submissions, 1);
});

test("真实 IPC 处理器区分提交前拒绝、提交后断线和确定 HTTP 拒绝", async () => {
  const source = await fs.readFile(new URL("../src/main.ts", import.meta.url), "utf8");
  const handlerSource = source.slice(source.indexOf('ipcMain.handle("tuyan:confirm-collaboration"'), source.indexOf('ipcMain.handle("tuyan:select-directory"'));
  for (const mode of ["sender", "connection", "network", "conflict"] as const) {
    let handler!: (...args: unknown[]) => Promise<unknown>, posted = 0;
    const context = { ipcMain: { handle: (_name: string, callback: typeof handler) => { handler = callback; } },
      origin: "http://127.0.0.1:49001", nonce: "fixture-nonce", window: {},
      assertSender: () => { if (mode === "sender") throw new Error("来源不受信任"); },
      collaborationConsent: { confirm: async (_id: string, _input: unknown, hooks: { readPreview(): Promise<unknown>; ask(preview: CollaborationPreview): Promise<boolean>; submit(input: unknown): Promise<unknown> }) => {
        await hooks.readPreview(); if (await hooks.ask(preview())) return hooks.submit(input); return null;
      } }, dialog: { showMessageBox: async () => { if (mode === "connection") context.origin = "http://127.0.0.1:49002"; return { response: 0 }; } },
      fetch: async (_url: string, init: RequestInit) => {
        if (init.method === "GET") return new Response(JSON.stringify(preview()));
        posted++; if (mode === "network") throw new Error("响应丢失");
        return new Response(JSON.stringify({ error: "确认卡已消费" }), { status: 409 });
      }, CollaborationSubmissionError, Error, Object, JSON, Number, encodeURIComponent };
    runInNewContext(transpileModule(handlerSource, {}).outputText, context);
    if (mode === "network") { await assert.rejects(handler({}, "parent", input), /响应丢失/); assert.equal(posted, 1); }
    else { const result = await handler({}, "parent", input) as { rejected: boolean }; assert.equal(result.rejected, true); assert.equal(posted, mode === "conflict" ? 1 : 0); }
  }
});


test("真实 IPC 重复读取已缓存的提交异常时仍保持结果未知", async () => {
  const source = await fs.readFile(new URL("../src/main.ts", import.meta.url), "utf8");
  const handlerSource = source.slice(source.indexOf('ipcMain.handle("tuyan:confirm-collaboration"'), source.indexOf('ipcMain.handle("tuyan:select-directory"'));
  let handler!: (...args: unknown[]) => Promise<unknown>, posted = 0, prompts = 0;
  const context = { ipcMain: { handle: (_name: string, callback: typeof handler) => { handler = callback; } },
    origin: "http://127.0.0.1:49001", nonce: "fixture-nonce", window: {}, assertSender: () => {},
    collaborationConsent: new DesktopCollaborationConsent(), CollaborationSubmissionError,
    dialog: { showMessageBox: async () => { prompts++; return { response: 0 }; } },
    fetch: async (_url: string, init: RequestInit) => {
      if (init.method === "GET") return new Response(JSON.stringify(preview()));
      posted++; throw new Error("提交响应丢失");
    }, Error, Object, JSON, Number, encodeURIComponent };
  runInNewContext(transpileModule(handlerSource, {}).outputText, context);
  await assert.rejects(handler({}, "parent", input), /提交响应丢失/);
  await assert.rejects(handler({}, "parent", input), /提交响应丢失/);
  assert.equal(posted, 1); assert.equal(prompts, 1);
});
