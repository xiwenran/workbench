import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { researchUrl, researchRequest, readResearchPublic } from './research-request.js';

test('媒体传输超过原 90 秒时限仍继续，无进度停止保留明确原因', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let idle: (() => void) | undefined;
  const response=Object.assign(new PassThrough(), {statusCode:200,headers:{},setTimeout(ms:number,callback:()=>void){assert.equal(ms,90_000);idle=callback;return this;}});
  t.mock.method(https,'get',((_url:URL,_options:https.RequestOptions,callback:(r:http.IncomingMessage)=>void)=>{
    const request=Object.assign(new EventEmitter(),{destroy(){request.emit('close');return request;}});
    queueMicrotask(()=>callback(response as unknown as http.IncomingMessage));
    return request as unknown as http.ClientRequest;
  }) as typeof https.get);
  const stream=await researchRequest('https://sns-video-v2.xhscdn.com/fixture','video');
  assert.equal(stream,response);
  t.mock.timers.tick(90_001);
  assert.equal(response.destroyed,false,'收到媒体后不再沿用首包总时限');
  const done=finished(response);
  idle!();
  await assert.rejects(done,/超过 90 秒无进度/);
});

test('视频可持续传输超过 15 分钟，仍在两小时后停止', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const response=Object.assign(new PassThrough(),{statusCode:200,headers:{},setTimeout(){return this;}});
  t.mock.method(https,'get',((_url:URL,_options:https.RequestOptions,callback:(r:http.IncomingMessage)=>void)=>{
    const request=new EventEmitter();queueMicrotask(()=>callback(response as unknown as http.IncomingMessage));return request as http.ClientRequest;
  }) as typeof https.get);
  await researchRequest('https://sns-video-v2.xhscdn.com/fixture','video');
  const done=finished(response);t.mock.timers.tick(15*60_000);
  assert.equal(response.destroyed,false);
  t.mock.timers.tick(105*60_000);
  await assert.rejects(done,/超过 2 小时/);
});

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

function guestResponses(t: TestContext, reply: (index: number) => { body?: string; statusCode?: number; headers?: http.IncomingHttpHeaders }) {
  const requests: Array<{ url: string; headers: Record<string, string> }> = [];
  t.mock.method(https, 'get', ((url: URL, options: https.RequestOptions, callback: (r: http.IncomingMessage) => void) => {
    const value = reply(requests.length);
    requests.push({ url: url.href, headers: options.headers as Record<string, string> });
    const response = Object.assign(Readable.from([Buffer.from(value.body ?? 'page')]), {
      statusCode: value.statusCode ?? 200, headers: { 'content-type': 'text/html', ...value.headers }
    });
    const request = new EventEmitter();
    queueMicrotask(() => { callback(response as unknown as http.IncomingMessage); request.emit('close'); });
    return request as http.ClientRequest;
  }) as typeof https.get);
  return requests;
}

test('新访客标识只在内存中提供一次续读，不暴露或沿用个人会话字段', async t => {
  const requests = guestResponses(t, index => ({ body: index ? 'media data' : 'empty page', headers: {
    'set-cookie': ['ttwid=synthetic-visitor; Domain=.iesdouyin.com; Path=/; Secure', 'sessionid=ignored-personal-field; Path=/']
  } }));
  const first = await readResearchPublic('https://www.iesdouyin.com/share/video/1234567890123456789/');
  assert.equal(requests[0]!.headers.Cookie, undefined);
  assert.ok(first.withAnonymousVisitor);
  assert.ok(!JSON.stringify(first).includes('synthetic-visitor'));
  const second = await first.withAnonymousVisitor();
  assert.equal(second.body, 'media data');
  assert.equal(requests[1]!.headers.Cookie, 'ttwid=synthetic-visitor');
  assert.equal(second.withAnonymousVisitor, undefined);
  assert.throws(() => first.withAnonymousVisitor!(), /已使用/);
  assert.equal(requests.length, 2);
});

test('访客续读的 Cookie 不随重定向转发到其他页面或域名', async t => {
  const requests = guestResponses(t, index => index === 0
    ? { headers: { 'set-cookie': ['ttwid=synthetic-visitor; Domain=.iesdouyin.com; Path=/'] } }
    : index === 1 ? { statusCode: 302, headers: { location: 'https://www.douyin.com/video/1234567890123456789' } } : {});
  const doc = await readResearchPublic('https://www.iesdouyin.com/share/video/1234567890123456789/');
  await doc.withAnonymousVisitor!();
  assert.deepEqual(requests.map(r => r.headers.Cookie), [undefined, 'ttwid=synthetic-visitor', undefined]);
});

test('匿名续读重定向回原地址时也不再次携带访客标识', async t => {
  const original = 'https://www.iesdouyin.com/share/video/1234567890123456789/';
  for (const detour of [false, true]) {
    const requests = guestResponses(t, index => index === 0
      ? { headers: { 'set-cookie': ['ttwid=synthetic-visitor; Path=/'] } }
      : index === 1 ? { statusCode: 302, headers: { location: detour ? 'https://www.douyin.com/video/1234567890123456789' : original } }
      : index === 2 && detour ? { statusCode: 302, headers: { location: original } } : {});
    const first = await readResearchPublic(original);
    await first.withAnonymousVisitor!();
    assert.equal(requests[1]!.headers.Cookie, 'ttwid=synthetic-visitor');
    assert.ok(requests.slice(2).every(request => request.headers.Cookie === undefined));
    t.mock.restoreAll();
  }
});

test('忽略其他 Cookie、错误来源范围、过期标识与非分享页，跨请求不保存访客值', async t => {
  for (const cookie of ['sessionid=ignored', 'ttwid=fixture; Domain=evil.example', 'ttwid=fixture; Domain=com',
    'ttwid=fixture; Path=/unrelated', 'ttwid=fixture; Max-Age=0', 'ttwid=fixture; Expires=Thu, 01 Jan 1970 00:00:00 GMT']) {
    guestResponses(t, () => ({ headers: { 'set-cookie': [cookie] } }));
    const doc = await readResearchPublic('https://www.iesdouyin.com/share/video/1234567890123456789/');
    assert.equal(doc.withAnonymousVisitor, undefined);
    t.mock.restoreAll();
  }
  const requests = guestResponses(t, () => ({ headers: { 'set-cookie': ['ttwid=synthetic-visitor'] } }));
  const doc = await readResearchPublic('https://www.douyin.com/video/1234567890123456789');
  assert.equal(doc.withAnonymousVisitor, undefined);
  await readResearchPublic('https://www.iesdouyin.com/share/video/1234567890123456789/');
  assert.ok(requests.every(r => r.headers.Cookie === undefined));
});
