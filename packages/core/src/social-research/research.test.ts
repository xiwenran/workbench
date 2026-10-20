import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isPublicAddress, publicUrl, readPublic } from './http.js';
import { spawnSync } from 'node:child_process';
import { parseXhsProduct, parseXhsProfile, parseXhsNote } from './xhs.js';

test('真实 H5 结构脱敏样例：嵌套字段、商品店铺销量分离、缺月销量不补零', () => {
  const response = { success: true, data: { template_data: [{
    descriptionH5: { name: '合成商品', skuId: 'sample' },
    priceH5: { highlightPrice: 25, dealPrice: { price: 20, priceText: '到手价' }, itemAnalysisDataText: '已售120' },
    sellerH5: { salesVolume: '已售900', name: '合成店铺' }, selectedH5: { text: '大号' }
  }] } };
  const parsed = parseXhsProduct(response, 'sample');
  assert.equal(parsed.product?.sales.raw, '已售120');
  assert.equal(parsed.product?.seller.salesRaw, '已售900');
  assert.equal(parsed.product?.rolling30DaySales, null);
  assert.equal(parsed.product?.prices.deal.value, 20);
  assert.throws(() => parseXhsProduct(response, 'other'), /不一致/);
  assert.throws(() => parseXhsProduct({ ...response, success: false }, 'sample'), /成功/);
  assert.throws(() => parseXhsProduct({ data: { ...response.data, priceH5: { highlightPrice: 99 } } }, 'sample'), /冲突/);
});

test('主页仅解析数据，不执行脚本；首屏范围与字符串 undefined 保留', () => {
  const url = 'https://www.xiaohongshu.com/user/profile/example';
  const html = '<script>window.__INITIAL_STATE__={"profile":{"userInfo":{"nickname":"undefined 测试","fans":"10"},"noteData":[{"id":"00112233445566778899aabbccddeeff","title":"样例"}]},"unused":undefined}</script>';
  const p = parseXhsProfile(html, url)!;
  assert.equal(p.nickname, 'undefined 测试');
  assert.equal(p.notes.length, 1);
  assert.equal(p.notes[0].publishedAt, null);
  assert.equal(p.notes[0].url, null);
  assert.equal(p.notes[0].id, null);
  assert.equal(p.notes[0].identityStatus, 'unverified_list_entry');
  assert.equal(p.notes[0].sourceEntryId, '00112233445566778899aabbccddeeff');
  assert.equal(p.coverage, 'public_page_sample');
  assert.throws(() => parseXhsProfile('<script>window.__INITIAL_STATE__=(()=>{throw 1})()</script>', url), /未执行/);
});

test('原始笔记分享页：正文、时间、图和评论分开，拒绝串笔记', () => {
  const data = { noteData: { noteId: 'note1', title: '测试标题', desc: '正文', time: 1700000000000,
    user: { userId: 'author1', nickName: '笔记作者' },
    imageList: [{ url: 'https://example.com/a.jpg' }], interactInfo: { commentCount: '1' } },
    commentData: { commentCount: 1, hasMore: false, comments: [{ id: 'c1', noteId: 'note1', content: '真实结构的合成评论', user: { userId: 'reader1', nickname: '评论作者' }, subCommentCount: 0, subComments: [] }] } };
  const html = `<script>window.__INITIAL_STATE__=${JSON.stringify({ noteData: { data } })}</script>`;
  const result = parseXhsNote(html, 'https://www.xiaohongshu.com/discovery/item/note1')!;
  assert.equal(result.text, '正文'); assert.equal(result.images.length, 1);
  assert.equal(result.author.name, '笔记作者'); assert.equal(result.comments[0].author, '评论作者');
  assert.equal(result.publishedAt, '2023-11-14T22:13:20.000Z');
  assert.equal(result.comments.length, 1); assert.equal(result.commentsHasMore, false);
  assert.throws(() => parseXhsNote(html, 'https://www.xiaohongshu.com/discovery/item/wrong'), /标识/);
  data.commentData.comments[0]!.noteId = 'wrong';
  assert.throws(() => parseXhsNote(`<script>window.__INITIAL_STATE__=${JSON.stringify({ noteData: { data } })}</script>`,
    'https://www.xiaohongshu.com/discovery/item/note1'), /同一/);
});
import { metric, compareMetrics, productTarget, collect, saveObservation } from './research.js';

test('视频分享页保留实际媒体信息，地址存在不代表已下载', () => {
  const noteData = { noteId: 'video1', desc: '视频说明', type: 'video',
    video: { capa: { duration: 39 }, media: { stream: { h264: [
      { masterUrl: 'https://example.com/video.mp4', videoCodec: 'h264', width: 720, height: 1280, duration: 39358 },
      { masterUrl: 'javascript:alert(1)' }
    ] } } } };
  const parse = () => parseXhsNote(`<script>window.__INITIAL_STATE__=${JSON.stringify({ noteData: { data: { noteData } } })}</script>`,
    'https://www.xiaohongshu.com/explore/video1')!;
  assert.equal(parse().mediaType, 'video');
  assert.equal(parse().video?.streams.length, 1);
  assert.equal(parse().video?.streams[0]?.durationMs, 39358);
  assert.equal(parse().video?.downloadStatus, 'not_downloaded');
  noteData.video.media.stream.h264 = [];
  assert.deepEqual(parse().video?.streams, []);
});

test('访问范围拒绝内网、映射 IPv6、非 HTTP 及含凭据地址', () => {
  for (const address of ['127.0.0.1', '10.0.0.1', '169.254.169.254', '192.168.1.1', '100.64.0.1', '::1', '::ffff:127.0.0.1', 'fc00::1', 'fe80::1', '2001:db8::1']) {
    assert.equal(isPublicAddress(address), false, address);
  }
  assert.equal(isPublicAddress('1.1.1.1'), true);
  assert.equal(isPublicAddress('2606:4700:4700::1111'), true);
  for (const value of ['file:///tmp/test', 'http://localhost/', 'http://127.0.0.1/', 'https://example.com:9000/']) {
    assert.throws(() => publicUrl(value));
  }
  const credentialUrl = new URL('https://example.com/');
  credentialUrl.username = 'synthetic-fixture';
  credentialUrl.password = 'synthetic-fixture';
  assert.throws(() => publicUrl(credentialUrl.href));
});

test('真实读取入口和 CLI 在发送请求前拒绝本机地址', async () => {
  await assert.rejects(readPublic('http://127.0.0.1/'), /公网/);
  const result = spawnSync(process.execPath, ['scripts/social-research.mjs', 'collect', 'http://127.0.0.1/', '--output', '/tmp/social-research-must-not-write'], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stderr).status, 'failed');
});

test('商品地址识别绑定真实域名，保留标识大小写，拒绝歧义参数', () => {
  assert.equal(productTarget('看看 https://www.xiaohongshu.com/goods-detail/ABC123。')?.id, 'ABC123');
  assert.equal(productTarget('https://mall.xiaohongshu.com/product?item_id=abc')?.id, 'abc');
  assert.equal(productTarget('https://xiaohongshu.com.evil.example/goods-detail/abc'), null);
  assert.throws(() => productTarget('https://mall.xiaohongshu.com/product?item_id=a&sku_id=b'));
});

test('未知、近似销量与滚动口径保持区别', () => {
  assert.equal(metric(null, 'cumulative').precision, 'unknown');
  assert.equal(metric('1 万+', 'cumulative').precision, 'lower_bound');
  assert.equal(metric('1.2万', 'cumulative').precision, 'rounded');
  assert.equal(metric('123', 'cumulative').value, 123);
  const base = { source: 'fixture', target: 'p', sku: 's', observedAt: '2026-10-20T00:00:00Z' };
  const a = { ...base, metric: metric('100', 'cumulative') };
  const b = { ...base, observedAt: '2026-10-20T06:00:00Z', metric: metric('120', 'cumulative') };
  assert.equal(compareMetrics(a, b).delta, 20);
  assert.equal(compareMetrics(a, { ...b, sku: 'different' }).status, 'incomparable');
  assert.equal(compareMetrics(a, { ...b, source: 'other' }).status, 'incomparable');
  assert.equal(compareMetrics(a, { ...b, metric: metric('1万+', 'cumulative') }).status, 'approximate');
  assert.equal(compareMetrics(a, { ...b, metric: metric('90', 'cumulative') }).status, 'decrease');
  assert.equal(compareMetrics(a, { ...b, metric: metric('120', 'rolling_30d') }).status, 'incomparable');
  const rolling = compareMetrics({ ...a, metric: metric('100', 'rolling_30d') }, { ...b, metric: metric('90', 'rolling_30d') });
  assert.equal(rolling.status, 'changed');
  assert.equal(rolling.delta, -10);
  assert.equal(compareMetrics(b, a).status, 'incomparable');
});

test('商品探测保留字段而不把缺失销量写成零；空响应明确失败', async () => {
  const read = async (url: string) => ({ url, body: JSON.stringify({ data: { descriptionH5: { name: '测试商品' }, priceH5: { text: '19.9' } } }), contentType: 'application/json' });
  const result = await collect('https://www.xiaohongshu.com/goods-detail/ABC', read);
  assert.equal(result.status, 'partial');
  assert.equal(result.kind, 'product_probe');
  assert.equal(result.data.sections.priceH5.text, '19.9');
  assert.equal(result.data.metrics, undefined);
  await assert.rejects(collect('https://www.xiaohongshu.com/goods-detail/ABC', async url => ({ url, body: '{"data":{}}', contentType: 'application/json' })), /未返回/);
});

test('短链解析后重新识别商品，普通内容采集保留正文和来源', async () => {
  const read = async (url: string) => url.includes('/api/')
    ? { url, body: '{"data":{"descriptionH5":{"name":"测试"}}}', contentType: 'application/json' }
    : { url: 'https://www.xiaohongshu.com/goods-detail/ABC', body: '<html></html>', contentType: 'text/html' };
  assert.equal((await collect('https://xhslink.com/example', read)).kind, 'product_probe');
  const page = await collect('https://example.com/article', async url => ({
    url, body: '<html><head><title>样例</title></head><body><main><p>可核验的公开正文内容。</p></main></body></html>', contentType: 'text/html'
  }));
  assert.equal(page.status, 'ok');
  assert.match(page.data.text, /公开正文/);
  await assert.rejects(collect('https://x.com/sample/status/1', async url => ({ url, body: '<html>Log in</html>', contentType: 'text/html' })), /专用/);
});

test('独立证据目录与摘要读回一致，同一运行不会覆盖已有记录', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'social-research-test-'));
  const observation = await collect('https://example.com/article', async url => ({ url, body: '<html><body><main>原始公开内容</main></body></html>', contentType: 'text/html' }));
  const saved = await saveObservation(root, observation);
  const stored = JSON.parse(await readFile(path.join(saved, 'observation.json'), 'utf8'));
  assert.equal(stored.runId, observation.runId);
  assert.equal(stored.evidence.length, 1);
  assert.match(await readFile(path.join(saved, 'source-0.txt'), 'utf8'), /原始公开内容/);
  await assert.rejects(saveObservation(root, observation), /EEXIST/);
  assert.equal((await readdir(root)).length, 1);
});
