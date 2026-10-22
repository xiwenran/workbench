import assert from "node:assert/strict";
import fs from "node:fs/promises";
import vm from "node:vm";
import test from "node:test";

test("浏览器会话只绑定受控标签页与精确origin，流式请求沿用header认证", async () => {
  const listeners = new Map<string, (event: any) => void>();
  const calls: Request[] = [];
  const scope = { location: { origin: "http://127.0.0.1:3722" }, addEventListener: (name: string, handler: (event: any) => void) => listeners.set(name, handler),
    clients: { matchAll: async () => [{ id: "owned" }] } };
  const source = await fs.readFile(new URL("../../public/browser-session-worker.js", import.meta.url), "utf8");
  vm.runInNewContext(source, { self: scope, URL, Headers, Request, Map, Set, fetch: async (request: Request) => { calls.push(request); return new Response("data: ready\n\n"); } });
  let pending: Promise<void> | undefined; let ack: unknown;
  listeners.get("message")!({ source: { id: "owned", url: scope.location.origin + "/" }, data: { type: "workbench-session", token: "synthetic-session" }, ports: [{ postMessage: (value: unknown) => { ack = value; } }], waitUntil: (value: Promise<void>) => { pending = value; } });
  await pending; assert.equal((ack as { ready: boolean }).ready, true);
  let response: Promise<Response> | undefined;
  const dispatch = (url: string, clientId = "owned") => { response = undefined; listeners.get("fetch")!({ request: new Request(url), clientId, respondWith: (value: Promise<Response>) => { response = value; } }); };
  dispatch(scope.location.origin + "/api/conversations/id/events"); await response;
  assert.equal(calls[0]!.headers.get("X-Tuyan-Session"), "synthetic-session"); assert.equal(calls[0]!.credentials, "omit"); assert.equal(calls[0]!.redirect, "error");
  for (const url of ["http://127.0.0.1:3723/api/bootstrap", "https://other.example/api/bootstrap", scope.location.origin + "/images/a.png"]) {
    dispatch(url); assert.equal(response, undefined);
  }
  dispatch(scope.location.origin + "/api/bootstrap", "other-tab"); assert.equal(response, undefined); assert.equal(calls.length, 1);
});
