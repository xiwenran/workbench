import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createComponentFetch } from '../src/component-fetch.js';

function fixture(event: (request: EventEmitter) => void) {
  let aborted = 0; const options: any[] = [], downloads: any[] = [];
  const network = {
    request(input: any) { options.push(input); return Object.assign(new EventEmitter(), { abort() { aborted++; }, end() { queueMicrotask(() => event(request)); } }); },
    fetch: async (...args: any[]) => { downloads.push(args); return new Response('payload'); }
  };
  let request: any;
  const original = network.request;
  network.request = input => request = original(input);
  return { fetch: createComponentFetch(network as any), options, downloads, aborted: () => aborted };
}
test('redirect HEAD returns address to bounded manager without following or downloading', async () => {
  const f = fixture(request => request.emit('redirect', 302, 'HEAD', 'https://cdn.example.test/file'));
  const response = await f.fetch('https://example.test/file', { redirect: 'manual', credentials: 'omit' });
  assert.equal(response.status, 302); assert.equal(response.headers.get('location'), 'https://cdn.example.test/file');
  assert.equal(f.downloads.length, 0); assert.equal(f.aborted(), 1);
  assert.equal(f.options[0].credentials, 'omit'); assert.equal(f.options[0].useSessionCookies, false); assert.equal(f.options[0].method, 'HEAD');
});
test('final GET uses fetch without automatic redirects or credentials; errors and abort reject', async () => {
  const f = fixture(request => request.emit('response', { statusCode: 200 }));
  const response = await f.fetch('https://cdn.example.test/file', { redirect: 'manual' });
  assert.equal(await response.text(), 'payload'); assert.equal(f.downloads[0][1].redirect, 'error'); assert.equal(f.downloads[0][1].credentials, 'omit');
  const failed = fixture(request => request.emit('error', new Error('network failure')));
  await assert.rejects(failed.fetch('https://example.test/file'), /network failure/);
  const missing = fixture(request => request.emit('response', { statusCode: 404 }));
  assert.equal((await missing.fetch('https://example.test/file')).status, 404); assert.equal(missing.downloads.length, 0);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(f.fetch('https://example.test/file', { signal: controller.signal }), /中止/);
  const credentialUrl = new URL('https://example.test/file'); credentialUrl.username = 'fixture-user'; credentialUrl.password = 'fixture-password';
  for (const url of ['http://example.test/file', 'file:///tmp/file', credentialUrl.href]) await assert.rejects(f.fetch(url), /来源无效/);
});
