import test from 'node:test';
import assert from 'node:assert/strict';
import { collectDownload, parseDouyinMedia } from './download-sources.js';

const id = '1234567890123456789';
const page = (item: any) => `<script>window._ROUTER_DATA=${JSON.stringify({ loaderData: { 'video_(id)/page': { videoInfoRes: { item_list: [item] } } } })};</script>`;
test('抖音视频和图文分别解析原始媒体，封面不能当图文原图', () => {
  const video = parseDouyinMedia(page({ aweme_id: id, desc: '视频', video: { play_addr: { url_list: ['https://example.douyinvod.com/video'] } } }), `https://www.iesdouyin.com/share/video/${id}/`);
  assert.equal(video.data.mediaType, 'video');
  const images = parseDouyinMedia(page({ aweme_id: id, aweme_type: 68, images: [{ url_list: ['https://p3.douyinpic.com/1'] }, { url_list: ['https://p3.douyinpic.com/2'] }] }), `https://www.iesdouyin.com/share/note/${id}/`);
  assert.equal(images.data.images.length, 2); assert.equal(images.data.video, null);
  assert.throws(() => parseDouyinMedia(page({ aweme_id: id, aweme_type: 68, video: { cover: { url_list: ['https://p3.douyinpic.com/cover'] } } }), `https://www.iesdouyin.com/share/note/${id}/`), /原图列表不完整/);
});
test('抖音缺失详情、其他作品、脚本表达式都不能视作成功', () => {
  for (const html of ['<script>window._ROUTER_DATA={"loaderData":{}};</script>', page({ aweme_id: '0000000000000000000' }), '<script>window._ROUTER_DATA=doSomething();</script>'])
    assert.throws(() => parseDouyinMedia(html, `https://www.iesdouyin.com/share/video/${id}/`));
});

test('公开采集与下载复用分享解析，保留跳转查询参数并清掉分享文字尾部标点', async () => {
  const urls: string[] = [];
  const target = `https://www.iesdouyin.com/share/video/${id}/?share_sign=synthetic`;
  const result = await collectDownload('复制链接 https://v.douyin.com/fixture/。', async url => {
    urls.push(url);
    return { url: target, body: page({ aweme_id: id, desc: '同一作品', video: { play_addr: { url_list: ['https://example.douyinvod.com/video'] } } }), contentType: 'text/html' };
  });
  assert.deepEqual(urls, ['https://v.douyin.com/fixture/']);
  assert.equal(result.kind, 'note'); assert.equal(result.data.id, id);
  assert.equal(result.source, 'douyin-original-share');
  assert.equal(result.target, target.split('?')[0]);
});

test('分享页缺媒体时仅使用本次响应提供的匿名续读一次，核验作品后才返回', async () => {
  let continuations = 0;
  const target = `https://www.iesdouyin.com/share/video/${id}/`;
  const empty = '<script>window._ROUTER_DATA={"loaderData":{}};</script>';
  const guest = () => ({ url: target, body: page({ aweme_id: id, video: { play_addr: { url_list: ['https://example.douyinvod.com/video'] } } }), contentType: 'text/html' });
  const result = await collectDownload(target, async () => ({ url: target, body: empty, contentType: 'text/html',
    withAnonymousVisitor: async () => { continuations++; return guest(); } }));
  assert.equal(continuations, 1); assert.equal(result.data.accessMode, 'new_anonymous_visitor');
  assert.equal(result.data.id, id);
  await assert.rejects(collectDownload(target, async () => ({ url: target, body: empty, contentType: 'text/html',
    withAnonymousVisitor: async () => { continuations++; return { url: target, body: empty, contentType: 'text/html' }; } })), /原始媒体/);
  assert.equal(continuations, 2);
  await assert.rejects(collectDownload(target, async () => ({ url: target, body: page({ aweme_id: '0000000000000000000' }), contentType: 'text/html',
    withAnonymousVisitor: async () => { throw new Error('不应在作品不一致时续读'); } })), /作品与请求不一致/);
});

test('固定最初确定的作品，拒绝初次跳转、规范化读取或匿名续读串到另一篇', async () => {
  const other = '2234567890123456789';
  const target = `https://www.iesdouyin.com/share/video/${id}/`;
  const changed = { url: `https://www.iesdouyin.com/share/video/${other}/`,
    body: page({ aweme_id: other, video: { play_addr: { url_list: ['https://example.douyinvod.com/video'] } } }), contentType: 'text/html' };
  await assert.rejects(collectDownload(target, async () => changed), /作品与请求不一致/);
  let calls = 0;
  await assert.rejects(collectDownload(`https://www.douyin.com/video/${id}`, async () => ++calls === 1
    ? { url: `https://www.douyin.com/video/${id}`, body: '', contentType: 'text/html' } : changed), /作品与请求不一致/);
  await assert.rejects(collectDownload(target, async () => ({ url: target,
    body: '<script>window._ROUTER_DATA={"loaderData":{}};</script>', contentType: 'text/html',
    withAnonymousVisitor: async () => changed })), /作品与请求不一致/);
});
