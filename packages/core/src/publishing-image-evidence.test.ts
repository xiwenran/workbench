import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, webcrypto } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { createCanvas, loadImage, type Canvas as NativeCanvas } from '@napi-rs/canvas';
import { assertStaticPublishingImage, publishingImageEvidence, samePublishingImages, type PublishingImageIdentity } from './publishing-image-evidence.js';

const origin = 'https://creator.xiaohongshu.com';
const digest = (value: Uint8Array | Uint8ClampedArray) => createHash('sha256').update(new Uint8Array(value.buffer, value.byteOffset, value.byteLength)).digest('hex');
const dataUrl = (bytes: Uint8Array) => `data:image/png;base64,${Buffer.from(bytes).toString('base64')}`;
function png(changed = false) {
  const canvas = createCanvas(2, 2), context = canvas.getContext('2d');
  context.fillStyle = '#ff0000'; context.fillRect(0, 0, 2, 2);
  if (changed) { context.fillStyle = '#000000'; context.fillRect(1, 1, 1, 1); }
  return canvas.toBuffer('image/png');
}
function pngChunk(name: string, payload: Buffer) {
  const type = Buffer.from(name);
  const length = Buffer.alloc(4); length.writeUInt32BE(payload.length);
  let crc = 0xffffffff;
  for (const byte of Buffer.concat([type, payload])) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = crc >>> 1 ^ (crc & 1 ? 0xedb88320 : 0);
  }
  const checksum = Buffer.alloc(4); checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
  return Buffer.concat([length, type, payload, checksum]);
}
function addMetadata(bytes: Buffer) {
  assert.equal(bytes.subarray(-8, -4).toString(), 'IEND');
  return Buffer.concat([bytes.subarray(0, -12), pngChunk('tEXt', Buffer.from('Comment\0same exact RGBA')), bytes.subarray(-12)]);
}
function pngChunks(bytes: Buffer) {
  const chunks: Array<{ type: string; payload: Buffer }> = [];
  for (let offset = 8; offset < bytes.length;) { const length = bytes.readUInt32BE(offset); chunks.push({ type: bytes.subarray(offset + 4, offset + 8).toString(), payload: bytes.subarray(offset + 8, offset + 8 + length) }); offset += length + 12; }
  return chunks;
}
function apng(secondChanged: boolean) {
  const original = png(), chunks = pngChunks(original);
  const control = (sequence: number) => { const bytes = Buffer.alloc(26); bytes.writeUInt32BE(sequence); bytes.writeUInt32BE(2, 4); bytes.writeUInt32BE(2, 8); bytes.writeUInt16BE(1, 20); bytes.writeUInt16BE(10, 22); return pngChunk('fcTL', bytes); };
  const animation = Buffer.alloc(8); animation.writeUInt32BE(2);
  const second = Buffer.concat(pngChunks(png(secondChanged)).filter(chunk => chunk.type === 'IDAT').map(chunk => chunk.payload));
  const sequence = Buffer.alloc(4); sequence.writeUInt32BE(2);
  return Buffer.concat([original.subarray(0, 8), pngChunk('IHDR', chunks[0]!.payload), pngChunk('acTL', animation), control(0), ...chunks.filter(chunk => chunk.type === 'IDAT').map(chunk => pngChunk('IDAT', chunk.payload)), control(1), pngChunk('fdAT', Buffer.concat([sequence, second])), pngChunk('IEND', Buffer.alloc(0))]);
}
function webp(changed = false) {
  const canvas = createCanvas(2, 2), context = canvas.getContext('2d');
  context.fillStyle = '#ff0000'; context.fillRect(0, 0, 2, 2);
  if (changed) { context.fillStyle = '#000000'; context.fillRect(1, 1, 1, 1); }
  return canvas.toBuffer('image/webp');
}
function webpChunk(name: string, payload: Buffer) {
  const length = Buffer.alloc(4); length.writeUInt32LE(payload.length);
  return Buffer.concat([Buffer.from(name), length, payload, ...(payload.length & 1 ? [Buffer.alloc(1)] : [])]);
}
function riff(chunks: Buffer[]) { const payload = Buffer.concat([Buffer.from('WEBP'), ...chunks]), length = Buffer.alloc(4); length.writeUInt32LE(payload.length); return Buffer.concat([Buffer.from('RIFF'), length, payload]); }
function webpPicture(bytes: Buffer) {
  const chunks: Buffer[] = [];
  for (let offset = 12; offset < bytes.length;) {
    const length = bytes.readUInt32LE(offset + 4), end = offset + 8 + length + (length & 1);
    if (['ALPH', 'VP8 ', 'VP8L'].includes(bytes.subarray(offset, offset + 4).toString())) chunks.push(bytes.subarray(offset, end));
    offset = end;
  }
  return Buffer.concat(chunks);
}
function animatedWebp(secondChanged: boolean) {
  const extended = Buffer.alloc(10); extended[0] = 2; extended.writeUIntLE(1, 4, 3); extended.writeUIntLE(1, 7, 3);
  const frame = (picture: Buffer) => { const header = Buffer.alloc(16); header.writeUIntLE(1, 6, 3); header.writeUIntLE(1, 9, 3); header.writeUIntLE(100, 12, 3); return webpChunk('ANMF', Buffer.concat([header, webpPicture(picture)])); };
  return riff([webpChunk('VP8X', extended), webpChunk('ANIM', Buffer.alloc(6)), frame(webp()), frame(webp(secondChanged))]);
}
async function firstPixels(bytes: Buffer) {
  const image = await loadImage(bytes), canvas = createCanvas(image.width, image.height), context = canvas.getContext('2d');
  context.drawImage(image, 0, 0); return digest(context.getImageData(0, 0, image.width, image.height).data);
}

interface Stats { requests: Array<{ url: string; options: RequestInit }>; closed: number; canvases: Array<{ width: number; height: number }> }
function environment(overrides: Record<string, unknown> = {}) {
  const stats: Stats = { requests: [], closed: 0, canvases: [] };
  const original = png();
  class Canvas {
    native: NativeCanvas;
    private exposedWidth: number; private exposedHeight: number;
    constructor(width: number, height: number) { this.native = createCanvas(width, height); this.exposedWidth = width; this.exposedHeight = height; stats.canvases.push(this); }
    // 原生 canvas 库把 0 重置为默认尺寸；这里模拟 OffscreenCanvas 的 0 尺寸并释放为 1 像素本地画布。
    get width() { return this.exposedWidth; } set width(value: number) { this.exposedWidth = value; this.native.width = Math.max(1, value); }
    get height() { return this.exposedHeight; } set height(value: number) { this.exposedHeight = value; this.native.height = Math.max(1, value); }
    getContext() {
      const context = this.native.getContext('2d');
      return { drawImage: (bitmap: { image: Awaited<ReturnType<typeof loadImage>> }, x: number, y: number) => context.drawImage(bitmap.image, x, y), getImageData: (x: number, y: number, width: number, height: number) => context.getImageData(x, y, width, height) };
    }
  }
  const globals = {
    location: { origin }, URL, Blob, AbortController, crypto: webcrypto, setTimeout, clearTimeout,
    fetch: async (url: string, options: RequestInit) => {
      stats.requests.push({ url, options });
      const bytes = url.startsWith('data:') ? Buffer.from(url.slice(url.indexOf(',') + 1), 'base64') : original;
      return new Response(new Uint8Array(bytes), { headers: { 'Content-Type': 'image/png' } });
    },
    createImageBitmap: async (blob: Blob) => {
      const image = await loadImage(Buffer.from(await blob.arrayBuffer()));
      return { image, width: image.width, height: image.height, close: () => { stats.closed++; } };
    },
    OffscreenCanvas: Canvas,
    ...overrides,
  };
  const read = runInNewContext(`(${publishingImageEvidence})`, globals) as (sources: unknown) => Promise<PublishingImageIdentity[]>;
  return { stats, read };
}

test('真实 PNG 编码不同但完整解码 RGBA 完全相同，可证明同一图片', async () => {
  const original = png(), rewritten = addMetadata(original), { read, stats } = environment();
  const result = await read([dataUrl(original), dataUrl(rewritten)]);
  assert.notEqual(digest(original), digest(rewritten));
  assert.equal(result[0]!.sha256, digest(original)); assert.equal(result[1]!.sha256, digest(rewritten));
  const canvas = createCanvas(2, 2); canvas.getContext('2d').drawImage(await loadImage(original), 0, 0);
  const expectedPixels = digest(canvas.getContext('2d').getImageData(0, 0, 2, 2).data);
  assert.equal(result[0]!.pixelSha256, expectedPixels); assert.equal(result[1]!.pixelSha256, expectedPixels);
  assert.equal(samePublishingImages([result[0]], [result[1]]), true);
  assert.deepEqual(Object.keys(result[0]!).sort(), ['height', 'pixelSha256', 'sha256', 'width']);
  assert.equal(stats.closed, 2); assert.equal(stats.canvases.length, 2);
  assert.ok(stats.canvases.every(canvas => canvas.width === 0 && canvas.height === 0));
});

test('一个像素变化、图片错序、数量与尺寸变化都不能通过一致性核对', async () => {
  const { read } = environment(), [red, changed] = await read([dataUrl(png()), dataUrl(png(true))]);
  assert.notEqual(red!.pixelSha256, changed!.pixelSha256);
  assert.equal(samePublishingImages([red], [changed]), false);
  assert.equal(samePublishingImages([red, changed], [changed, red]), false);
  assert.equal(samePublishingImages([red], [red, changed]), false);
  assert.equal(samePublishingImages([red], [{ ...red, width: 1 }]), false);
  assert.equal(samePublishingImages([red], [red]), true);
});

test('逐项严格校验：缺像素证据、非法摘要、空组、超限、未知字段和访问器都拒绝', () => {
  const value: PublishingImageIdentity = { sha256: 'a'.repeat(64), pixelSha256: 'b'.repeat(64), width: 2, height: 2 };
  for (const invalid of [undefined, null, {}, { ...value, pixelSha256: undefined }, { ...value, sha256: 'A'.repeat(64) }, { ...value, pixelSha256: 'x'.repeat(64) }, { ...value, width: 0 }, { ...value, width: 2.5 }, { ...value, width: 16_385 }, { ...value, width: 4001, height: 4000 }, { ...value, source: 'unexpected' }, Object.defineProperty({ ...value }, 'pixelSha256', { get() { throw new Error('不应调用访问器'); } })]) {
    assert.equal(samePublishingImages([value], [invalid]), false);
  }
  assert.equal(samePublishingImages([], []), false);
  assert.equal(samePublishingImages(new Array(1), new Array(1)), false);
  assert.equal(samePublishingImages(Array(19).fill(value), Array(19).fill(value)), false);
});

test('仅接受同源 blob、base64 图片和 HTTPS CDN 子域，fetch 不带凭据且不跟重定向', async () => {
  const { read, stats } = environment();
  await read([`blob:${origin}/example`, dataUrl(png()), 'https://sns-img-qc.xhscdn.com/example.png']);
  assert.equal(stats.requests.length, 3);
  assert.ok(stats.requests.every(request => request.options.credentials === 'omit' && request.options.redirect === 'error' && request.options.mode === 'cors' && request.options.signal));
  const loginUrl=new URL('https://sns-img.xhscdn.com/a.png');loginUrl.username='fixture-user';loginUrl.password='fixture-password';
  const loginOnlyUrl=new URL('https://sns-img.xhscdn.com/a.png');loginOnlyUrl.username='fixture-user';
  const loginBlobUrl=new URL(`${origin}/id`);loginBlobUrl.username='fixture-user';loginBlobUrl.password='fixture-password';
  for (const source of ['https://xhscdn.com/example.png', 'https://xhscdn.com.evil.example/a.png', 'https://notxhscdn.com/a.png', 'http://sns-img.xhscdn.com/a.png', loginUrl.href, loginOnlyUrl.href, `blob:https://elsewhere.example/id`, `blob:${loginBlobUrl.href}`, 'blob:null/id', 'data:text/plain;base64,YQ==', 'data:image/png,not-base64', 'data:image/png;base64,AAA', 'data:image/png;base64,AA!A', '/relative.png', 'file:///tmp/image.png']) {
    const checked = environment(); await assert.rejects(checked.read([source]), /来源|地址|凭据|base64|域名/); assert.equal(checked.stats.requests.length, 0);
  }
  const checked = environment(); await assert.rejects(checked.read([dataUrl(png()), 'https://evil.example/a.png']), /域名/); assert.equal(checked.stats.requests.length, 0);
  await assert.rejects(checked.read(new Array(1)), /来源/);
});

test('HTTP 错误、重定向、空响应和损坏图片均明确报错，不产生部分成功', async () => {
  for (const response of [new Response('forbidden', { status: 403 }), Object.defineProperty(new Response(new Uint8Array(png())), 'redirected', { value: true }), new Response(null), new Response('broken image')]) {
    const { read } = environment({ fetch: async () => response });
    await assert.rejects(read(['https://sns-img.xhscdn.com/example.png']), /请求失败|响应|解码失败|内容为空|静态/);
  }
});

test('50 MiB 头部与流式限额都生效，超限读取会取消流', async () => {
  const header = environment({ fetch: async () => new Response(new Uint8Array(png()), { headers: { 'content-length': String(50 * 1024 * 1024 + 1) } }) });
  await assert.rejects(header.read([dataUrl(png())]), /50 MiB/);
  let cancelled = false;
  const chunk = new Uint8Array(26 * 1024 * 1024);
  const stream = new ReadableStream({ start(controller) { controller.enqueue(chunk); controller.enqueue(chunk); }, cancel() { cancelled = true; } });
  const reading = environment({ fetch: async () => new Response(stream) });
  await assert.rejects(reading.read([dataUrl(png())]), /50 MiB/); assert.equal(cancelled, true);
});

test('解码后边长与像素总数超限，在创建画布前拒绝并关闭位图', async () => {
  for (const [width, height] of [[16_385, 1], [4001, 4000], [0, 2], [2.5, 2]]) {
    let closed = false;
    const { read, stats } = environment({ createImageBitmap: async () => ({ width, height, close() { closed = true; } }) });
    await assert.rejects(read([dataUrl(png())]), /尺寸超限/);
    assert.equal(closed, true); assert.equal(stats.canvases.length, 0);
  }
});

test('解码能力缺失、画布像素读取失败与超时不降级，晚到位图也关闭', async () => {
  const missing = environment({ createImageBitmap: undefined });
  await assert.rejects(missing.read([dataUrl(png())]), /缺少完整图片解码/); assert.equal(missing.stats.requests.length, 0);
  let closed = 0, cleared = 0;
  const failing = environment({ createImageBitmap: async () => ({ width: 2, height: 2, close() { closed++; } }), OffscreenCanvas: class { set width(value: number) { if (!value) cleared++; } set height(value: number) { if (!value) cleared++; } getContext() { return null; } } });
  await assert.rejects(failing.read([dataUrl(png())]), /RGBA 像素读取失败/); assert.equal(closed, 1); assert.equal(cleared, 2);
  let resolve!: (bitmap: unknown) => void, lateClosed = false;
  const timeout = environment({ setTimeout: (fn: () => void) => setTimeout(fn, 5), createImageBitmap: () => new Promise(done => { resolve = done; }) });
  await assert.rejects(timeout.read([dataUrl(png())]), /超时/);
  resolve({ width: 2, height: 2, close() { lateClosed = true; } });
  await new Promise(done => setImmediate(done)); assert.equal(lateClosed, true);
});

test('同首帧而后续帧不同的真实 APNG 与动画 WebP 均在位图解码前拒绝', async () => {
  for (const pair of [[apng(false), apng(true)], [animatedWebp(false), animatedWebp(true)]]) {
    assert.notEqual(digest(pair[0]!), digest(pair[1]!));
    assert.equal(await firstPixels(pair[0]!), await firstPixels(pair[1]!));
    let decodes = 0;
    const { read } = environment({ createImageBitmap: async () => { decodes++; throw new Error('动画不应进入解码'); } });
    for (const bytes of pair) await assert.rejects(read([dataUrl(bytes)]), /动画或多帧/);
    assert.equal(decodes, 0);
  }
});

test('PNG IHDR 与 WebP VP8X 的尺寸先于解码守门', async () => {
  const original = png(), chunks = pngChunks(original), header = Buffer.from(chunks[0]!.payload);
  header.writeUInt32BE(4001, 0); header.writeUInt32BE(4000, 4);
  const oversizedPng = Buffer.concat([original.subarray(0, 8), pngChunk('IHDR', header), ...chunks.slice(1).map(chunk => pngChunk(chunk.type, chunk.payload))]);
  const extended = Buffer.alloc(10); extended.writeUIntLE(4000, 4, 3); extended.writeUIntLE(3999, 7, 3);
  const oversizedWebp = riff([webpChunk('VP8X', extended), webpPicture(webp())]);
  let decodes = 0;
  const { read } = environment({ createImageBitmap: async () => { decodes++; throw new Error('超限不应进入解码'); } });
  for (const bytes of [oversizedPng, oversizedWebp]) await assert.rejects(read([dataUrl(bytes)]), /尺寸超限/);
  assert.equal(decodes, 0);
});

test('按魔数拒绝 GIF、SVG、未知格式和 MPO，不相信响应 MIME 或扩展名', async () => {
  const canvas = createCanvas(2, 2); canvas.getContext('2d').fillRect(0, 0, 2, 2);
  const jpeg = canvas.toBuffer('image/jpeg'), payload = Buffer.from('MPF\0II\x2a\0\x08\0\0\0'), length = Buffer.alloc(2); length.writeUInt16BE(payload.length + 2);
  const mpo = Buffer.concat([jpeg.subarray(0, 2), Buffer.from([255, 226]), length, payload, jpeg.subarray(2)]);
  for (const bytes of [Buffer.from('GIF89a\x02\0\x02\0'), Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), Buffer.from('unknown'), mpo]) {
    let decodes = 0;
    const { read } = environment({ fetch: async () => new Response(new Uint8Array(bytes), { headers: { 'content-type': 'image/png' } }), createImageBitmap: async () => { decodes++; throw new Error('非静态格式不应解码'); } });
    await assert.rejects(read(['https://sns-img.xhscdn.com/fake.png']), /静态|动画或多帧/); assert.equal(decodes, 0);
  }
  const { read } = environment();
  for (const bytes of [jpeg, webp()]) { const result = await read([dataUrl(bytes)]); assert.equal(result[0]!.sha256, digest(bytes)); assert.equal(result[0]!.width, 2); }
});

test('PNG 分块 CRC 与边界、WebP RIFF 长度和分块填充损坏均在解码前拒绝', async () => {
  const badPngLength = Buffer.from(png()); badPngLength.writeUInt32BE(0x7fffffff, 8);
  const badPngCrc = Buffer.from(png()); badPngCrc[29] = badPngCrc[29]! ^ 1;
  const badRiffLength = Buffer.from(webp()); badRiffLength.writeUInt32LE(badRiffLength.length, 4);
  const badWebpChunk = Buffer.from(webp()); badWebpChunk.writeUInt32LE(0xffffffff, 16);
  const badPadding = webpChunk('JUNK', Buffer.from([1])); badPadding[badPadding.length - 1] = 1;
  let decodes = 0;
  const { read } = environment({ createImageBitmap: async () => { decodes++; throw new Error('损坏分块不应解码'); } });
  for (const bytes of [badPngLength, badPngCrc, png().subarray(0, -1), badRiffLength, badWebpChunk, riff([badPadding, webpPicture(webp())])]) await assert.rejects(read([dataUrl(bytes)]), /格式或分块边界无效/);
  assert.equal(decodes, 0);
});

test('上传前 Node 入口复用同一字节解析器，静态 PNG 通过而真实 APNG/WebP 动画拒绝', () => {
  assert.doesNotThrow(() => assertStaticPublishingImage(png()));
  assert.doesNotThrow(() => assertStaticPublishingImage(addMetadata(png())));
  assert.doesNotThrow(() => assertStaticPublishingImage(webp()));
  assert.throws(() => assertStaticPublishingImage(apng(false)), Error);
  for (const bytes of [apng(false), apng(true), animatedWebp(false), animatedWebp(true)]) assert.throws(() => assertStaticPublishingImage(bytes), /动画或多帧/);
});
