const sessions = new Map();
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", event => event.waitUntil(self.clients.claim()));
self.addEventListener("message", event => {
  event.waitUntil((async () => {
    const source = event.source;
    const data = event.data;
    if (!source?.id || !source.url || new URL(source.url).origin !== self.location.origin ||
        data?.type !== "workbench-session" || typeof data.token !== "string" || !data.token ||
        data.token.length > 8192 || /[\x00-\x20\x7f]/.test(data.token)) return;
    sessions.set(source.id, data.token);
    const live = new Set((await self.clients.matchAll()).map(client => client.id));
    for (const id of sessions.keys()) if (!live.has(id)) sessions.delete(id);
    event.ports[0]?.postMessage({ ready: true });
  })());
});
self.addEventListener("fetch", event => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || !url.pathname.startsWith("/api/")) return;
  const token = sessions.get(event.clientId);
  if (!token) return;
  const headers = new Headers(event.request.headers);
  headers.set("X-Tuyan-Session", token);
  event.respondWith(fetch(new Request(event.request, { headers, credentials: "omit", redirect: "error" })));
});
