import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { researchUrl, researchRequest, readResearchPublic } from './research-request.js';

function tunnelFixture(t: TestContext, end: (request: EventEmitter) => void) {
  const targets: http.RequestOptions[] = [];
  t.mock.method(http, 'request', ((options: http.RequestOptions) => {
    targets.push(options);
    const request = Object.assign(new EventEmitter(), {
      end() { queueMicrotask(() => end(request)); },
      destroy() { request.emit('close'); return request; }
    });
    return request as unknown as http.ClientRequest;
  }) as typeof http.request);
  return targets;
}

test('研究通道只接受官方 HTTPS；旧媒体 HTTP 升级后仍按类型与标准端口检查', () => {
  const authenticated = new URL('https://v.douyin.com/a'); authenticated.username = 'synthetic-user';
  for (const url of ['https://127.0.0.1/', 'https://v.douyin.com.evil.example/a', 'http://v.douyin.com/a',
    'https://v.douyin.com:8443/a', authenticated.href])
    assert.throws(() => researchUrl(url, 'page'));
  assert.throws(() => researchUrl('https://p3.douyinpic.com/a', 'video'));
  assert.throws(() => researchUrl('https://p3.douyinpic.com:80/a', 'image'));
  assert.equal(researchUrl('http://sns-video-v2.xhscdn.com/a?signature=fixture', 'video').href,
    'https://sns-video-v2.xhscdn.com/a?signature=fixture');
});

test('研究代理连接失败只访问固定本机入口，不尝试日常代理或直接连接来源', async t => {
  const targets = tunnelFixture(t, request => request.emit('error', new Error('研究入口不可达')));
  await assert.rejects(researchRequest('https://v.douyin.com/fixture/', 'page'), /研究入口不可达/);
  assert.equal(targets.length, 1);
  assert.deepEqual({ host: targets[0]!.host, port: targets[0]!.port, method: targets[0]!.method, path: targets[0]!.path },
    { host: '127.0.0.1', port: 17897, method: 'CONNECT', path: 'v.douyin.com:443' });
});

test('代理拒绝 CONNECT 时停止，不把代理响应当成公开网页', async t => {
  const targets = tunnelFixture(t, request => request.emit('connect', { statusCode: 403 }, new PassThrough(), Buffer.alloc(0)));
  await assert.rejects(researchRequest('https://v.douyin.com/fixture/', 'page'), /未建立连接/);
  assert.equal(targets.length, 1);
});

test('CONNECT 成功后按来源域名验证 TLS，证书错误不会关闭验证或改走直连', async t => {
  const targets = tunnelFixture(t, request => request.emit('connect', { statusCode: 200 }, new PassThrough(), Buffer.alloc(0)));
  const options: tls.ConnectionOptions[] = [];
  t.mock.method(tls, 'connect', ((value: tls.ConnectionOptions) => {
    options.push(value);
    const socket = new PassThrough();
    queueMicrotask(() => socket.emit('error', new Error('certificate rejected')));
    return socket as unknown as tls.TLSSocket;
  }) as typeof tls.connect);
  await assert.rejects(researchRequest('https://v.douyin.com/fixture/', 'page'), /certificate rejected/);
  assert.equal(options[0]!.servername, 'v.douyin.com');
  assert.equal(options[0]!.rejectUnauthorized, true);
  assert.equal(targets.length, 1);
});

test('取消后的请求不建立连接', async t => {
  const targets = tunnelFixture(t, () => { throw new Error('不应连接'); });
  const controller = new AbortController(); controller.abort();
  await assert.rejects(researchRequest('https://v.douyin.com/fixture/', 'page', controller.signal), /abort/i);
  assert.equal(targets.length, 0);
});

test('未登记的平台子域名与尾点变体不会进入通用直连读取', async t => {
  const targets = tunnelFixture(t, () => { throw new Error('不应连接'); });
  for (const input of ['https://v.douyin.com./fixture/', 'https://unsupported.douyin.com/fixture/'])
    await assert.rejects(readResearchPublic(input), /未回退直连/);
  assert.equal(targets.length, 0);
});

test('分享重定向逐跳检查，拒绝内网和外域，匿名请求不发送 Cookie 或认证头', async t => {
  for (const location of ['https://127.0.0.1/', 'https://example.com/a', 'http://www.douyin.com/video/123']) {
    let calls = 0;
    t.mock.method(https, 'get', ((_url: URL, options: https.RequestOptions, callback: (r: http.IncomingMessage) => void) => {
      calls++;
      const headers = options.headers as Record<string, string>;
      assert.ok(!Object.keys(headers).some(key => /cookie|authorization/i.test(key)));
      const response = Object.assign(Readable.from([]), { statusCode: 302, headers: { location } });
      const request = new EventEmitter();
      queueMicrotask(() => { callback(response as unknown as http.IncomingMessage); request.emit('close'); });
      return request as http.ClientRequest;
    }) as typeof https.get);
    await assert.rejects(readResearchPublic('https://v.douyin.com/fixture/'));
    assert.equal(calls, 1);
    t.mock.restoreAll();
  }
});

test('普通公网链接跳转平台后改走研究通道，总重定向预算跨通道累计', async t => {
  for (const overflow of [false, true]) {
    const calls: Array<{ url: string; proxy: boolean }> = [];
    const routes = overflow
      ? ['https://93.184.216.34/two', 'https://v.douyin.com/one/', 'https://v.douyin.com/two/', 'https://v.douyin.com/three/', 'https://v.douyin.com/four/']
      : ['https://v.douyin.com/one/', ''];
    t.mock.method(https, 'get', ((url: URL, options: https.RequestOptions, callback: (r: http.IncomingMessage) => void) => {
      const index = calls.length;
      calls.push({ url: url.href, proxy: options.agent instanceof https.Agent });
      const location = routes[index];
      const response = Object.assign(Readable.from([Buffer.from('public page')]), {
        statusCode: location ? 302 : 200, headers: location ? { location } : { 'content-type': 'text/html' }
      });
      const request = new EventEmitter();
      queueMicrotask(() => { callback(response as unknown as http.IncomingMessage); request.emit('close'); });
      return request as http.ClientRequest;
    }) as typeof https.get);
    if (overflow) {
      await assert.rejects(readResearchPublic('https://93.184.216.34/one'), /重定向超过/);
      assert.equal(calls.length, 5);
    } else {
      const result = await readResearchPublic('https://93.184.216.34/one');
      assert.equal(result.body, 'public page');
      assert.deepEqual(calls.map(c => c.proxy), [false, true]);
    }
    assert.ok(calls.filter(c => new URL(c.url).hostname === 'v.douyin.com').every(c => c.proxy));
    t.mock.restoreAll();
  }
});
