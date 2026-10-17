import test from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { localSessionGuard } from "./local-session.js";

function guarded(options = { port: 3722, sessionToken: "synthetic-session" }) {
  const app = new Hono(); app.use("/*", localSessionGuard(options)); app.post("/protected", c => c.json({ ok: true })); return app;
}
const headers = { Host: "localhost:3722", "X-Tuyan-Session": "synthetic-session" };

test("Host accepts only the loopback service port and retains token, origin and cross-site checks", async () => {
  const app = guarded();
  for (const host of ["localhost:3722", "127.0.0.1:3722", "LOCALHOST:3722"]) {
    assert.equal((await app.request(`http://${host}/protected`, { method: "POST", headers: { ...headers, Host: host } })).status, 200);
  }
  assert.equal((await app.request("http://localhost:3722/protected", { method: "POST", headers: { Host: "localhost:3722" } })).status, 401);
  assert.equal((await app.request("http://localhost:3722/protected", { method: "POST", headers: { ...headers, Origin: "http://localhost:3722" } })).status, 200);
  assert.equal((await app.request("http://localhost:3722/protected", { method: "POST", headers: { ...headers, Origin: "https://evil.example" } })).status, 403);
  assert.equal((await app.request("http://localhost:3722/protected", { method: "POST", headers: { ...headers, "Sec-Fetch-Site": "cross-site" } })).status, 403);
  // Existing Vite conversation proxy changes Host and Origin to the backend target.
  assert.equal((await app.request("http://localhost:3722/protected", { method: "POST", headers: { ...headers, Origin: "http://localhost:3722", "X-Forwarded-Host": "localhost:5274" } })).status, 200);
});

test("correct token without Origin cannot bypass forged, missing or malformed Host", async () => {
  const app = guarded();
  const invalid = ["evil.example:3722", "localhost.evil.example:3722", "localhost:5274", "localhost:0", "localhost:03722", "localhost", "127.0.0.1:80", "127.1:3722", "2130706433:3722", "localhost.:3722", "[::1]:3722", "user@localhost:3722", "http://localhost:3722", "localhost:3722/path", "localhost:3722?x=1", "localhost:3722#fragment", "localhost:3722,evil.example"];
  for (const host of invalid) {
    const response = await app.request("http://localhost:3722/protected", { method: "POST", headers: { ...headers, Host: host, "X-Forwarded-Host": "localhost:3722" } });
    assert.equal(response.status, 403, host);
  }
  assert.equal((await app.request("http://localhost:3722/protected", { method: "POST", headers: { "X-Tuyan-Session": "synthetic-session" } })).status, 403);
  const dns = await app.request("http://attacker.example:3722/protected", { method: "POST", headers: { ...headers, Host: "attacker.example:3722" } });
  assert.equal(dns.status, 403);
  assert.equal((await guarded({ port: 0, sessionToken: "synthetic-session" }).request("http://localhost:3722/protected", { method: "POST", headers })).status, 403);
});

test("real port-zero listener uses its bound port for Host and cookie authentication", async () => {
  const options = { port: 0, sessionToken: "synthetic-session" }; const app = guarded(options);
  const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }) as Server;
  try {
    if (!server.listening) await new Promise<void>((resolve, reject) => { server.once("listening", resolve); server.once("error", reject); });
    const address = server.address(); assert.ok(address && typeof address !== "string"); options.port = address.port;
    const response = await fetch(`http://127.0.0.1:${options.port}/protected`, { method: "POST", headers: { Cookie: `tuyan_session_${options.port}=synthetic-session` } });
    assert.equal(response.status, 200); assert.deepEqual(await response.json(), { ok: true });
  } finally { await new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections(); }); }
});
