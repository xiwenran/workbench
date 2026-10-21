import test from 'node:test';
import assert from 'node:assert/strict';
import { parseDouyinMedia } from './download-sources.js';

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
