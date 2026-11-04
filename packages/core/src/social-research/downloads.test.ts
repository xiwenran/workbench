import test from 'node:test';
import assert from 'node:assert/strict';
import { finished } from 'node:stream/promises';
import { downloadLinks, mediaUrl, MediaMeter, requiredDownloadSpace, maxVideoBytes } from './downloads.js';
import { resolvePublicAddress } from './http.js';

test('批量输入只接受有界的小红书链接，不把分享文字里的标点当地址', () => {
  assert.deepEqual(downloadLinks('视频 https://xhslink.cn/o/example。\nhttps://www.xiaohongshu.com/explore/abc'),
    ['https://xhslink.cn/o/example', 'https://www.xiaohongshu.com/explore/abc']);
  for (const input of ['无链接', 'http://127.0.0.1/a', 'https://xhslink.cn.evil.example/a', Array(11).fill('https://xhslink.cn/o/a').join('\n')])
    assert.throws(() => downloadLinks(input));
  assert.equal(downloadLinks('https://v.douyin.com/example/').length, 1);
});
test('YouTube 只接收单条公开视频链接，清理跟踪参数并统一作品身份', () => {
  const canonical = 'https://www.youtube.com/watch?v=jNQXAC9IVRw';
  assert.deepEqual(downloadLinks('https://youtu.be/jNQXAC9IVRw?si=sample\nhttps://m.youtube.com/shorts/jNQXAC9IVRw'), [canonical, canonical]);
  for (const input of ['https://www.youtube.com/playlist?list=sample', 'https://www.youtube.com/@sample',
    'https://www.youtube.com/watch?v=jNQXAC9IVRw&v=aaaaaaaaaaa', 'https://youtube.com:8443/watch?v=jNQXAC9IVRw',
    'https://www.youtube.com.example.invalid/watch?v=jNQXAC9IVRw']) assert.throws(() => downloadLinks(input));
});
test('媒体地址拒绝非官方、认证、内网和非标准端口，DNS 检查不放行内网', async () => {
  const authenticated = new URL('https://sns-video-v2.xhscdn.com/a');
  authenticated.username = 'synthetic-user'; authenticated.password = 'synthetic-value';
  for (const url of ['http://127.0.0.1/a', 'https://sns-video-v2.xhscdn.com.evil.example/a',
    authenticated.href, 'https://sns-video-v2.xhscdn.com:8080/a'])
    assert.throws(() => mediaUrl(url, 'video'));
  assert.equal(mediaUrl('http://sns-video-v2.xhscdn.com/a', 'video').hostname, 'sns-video-v2.xhscdn.com');
  assert.equal(mediaUrl('https://p3-sign.douyinpic.com/a', 'image').hostname, 'p3-sign.douyinpic.com');
  assert.equal(mediaUrl('https://aweme.snssdk.com/aweme/v1/playwm/?video_id=synthetic', 'video').pathname, '/aweme/v1/playwm/');
  assert.throws(() => mediaUrl('https://aweme.snssdk.com/aweme/v1/play-other/', 'video'));
  assert.equal(mediaUrl('https://www.douyin.com/aweme/v1/play/?video_id=synthetic', 'video').hostname, 'www.douyin.com');
  for (const url of ['https://www.douyin.com/aweme/v1/play-other/', 'https://www.douyin.com/explore/', 'https://www.douyin.com.evil.example/aweme/v1/play/']) assert.throws(() => mediaUrl(url, 'video'));
  assert.throws(() => mediaUrl('https://www.douyin.com/aweme/v1/play/', 'image'));
  assert.equal(mediaUrl('https://v3-dy-o.zjcdn.com/video', 'video').hostname, 'v3-dy-o.zjcdn.com');
  assert.throws(() => mediaUrl('https://v3-dy-o.zjcdn.com.evil.example/video', 'video'));
  assert.throws(() => mediaUrl('https://v3-dy-o.zjcdn.com/video', 'image'));
  assert.throws(() => mediaUrl('https://p3-sign.douyinpic.com/a', 'video'));
  await assert.rejects(resolvePublicAddress(new URL('http://127.0.0.1/a')), /非公网/);
});
test('视频校验拒绝 HTML、截断响应和超限，记录实际字节与哈希', async () => {
  const data = Buffer.from('0000ftypisom12345678');
  const valid = new MediaMeter('video'); valid.resume(); valid.end(data); await finished(valid);
  assert.equal(valid.result(data.length).bytes, data.length);
  const truncated = new MediaMeter('video'); truncated.resume(); truncated.end(data); await finished(truncated);
  assert.throws(() => truncated.result(data.length + 1), /未完整/);
  const html = new MediaMeter('video'); html.resume(); html.end(Buffer.from('<html>login page</html>')); await finished(html);
  assert.throws(() => html.result(), /类型不一致/);
  const large = new MediaMeter('video', 12); large.resume(); const stopped = finished(large); large.end(data);
  await assert.rejects(stopped, /超过/);
});
test('磁盘预留使用已声明的文件大小，未知时按上限保守预留双份', () => {
  assert.equal(requiredDownloadSpace(maxVideoBytes, 10 * 1024 ** 2), 148 * 1024 ** 2);
  assert.equal(requiredDownloadSpace(maxVideoBytes), 1152 * 1024 ** 2);
});
test('图片依据文件头识别格式，不把网页或视频冒充图片', async () => {
  for (const [data, extension] of [[Buffer.from([255, 216, 255, ...Array(20).fill(0)]), 'jpg'], [Buffer.from('RIFF0000WEBP1234'), 'webp']] as const) {
    const meter = new MediaMeter('image'); meter.resume(); meter.end(data); await finished(meter); assert.equal(meter.result().extension, extension);
  }
  const wrong = new MediaMeter('image'); wrong.resume(); wrong.end(Buffer.from('0000ftypisom1234')); await finished(wrong);
  assert.throws(() => wrong.result(), /类型不一致/);
});
