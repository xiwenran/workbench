import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { openYoutubeProxy, youtubeTunnelTarget } from './youtube-proxy.js';

test('YouTube 隧道只允许固定来源和 TLS 标准端口', () => {
  assert.equal(youtubeTunnelTarget('rr1---sn-cx.googlevideo.com:443'), 'rr1---sn-cx.googlevideo.com:443');
  for (const name of ['localhost:443', '192.168.1.2:443', 'www.youtube.com:8443', 'x.googlevideo.com.invalid:443',
    'www.youtube.com.:443', 'x..googlevideo.com:443', 'https://www.youtube.com:443']) assert.equal(youtubeTunnelTarget(name), null);
});

test('本机 CONNECT 入口拒绝域名越界和缺少任务身份的请求', async () => {
  const proxy = await openYoutubeProxy(1000, new AbortController().signal);
  const endpoint = new URL(proxy.url);
  const auth = 'Basic ' + Buffer.from(endpoint.username + ':' + endpoint.password).toString('base64');
  function connect(target: string, authorization?: string) {
    return new Promise<number | undefined>((resolve, reject) => {
      const request = http.request({host: '127.0.0.1', port: proxy.port, method: 'CONNECT', path: target,
        headers: authorization ? {'Proxy-Authorization': authorization} : {}});
      request.once('connect', (response, socket) => { socket.destroy(); resolve(response.statusCode); });
      request.once('error', reject);
      request.end();
    });
  }
  try {
    assert.equal(await connect('www.youtube.com:443'), 403);
    assert.equal(proxy.rejected, false);
    assert.equal(await connect('127.0.0.1:443', auth), 403);
    assert.equal(proxy.rejected, true);
  } finally { proxy.close(); }
});
