import { Script } from 'node:vm';

/** 完整编码字节与完整解码 RGBA 的精确摘要；不包含来源地址或像素内容。 */
export interface PublishingImageIdentity {
  readonly sha256: string;
  readonly width: number;
  readonly height: number;
  readonly pixelSha256: string;
}

const maxBytes = 50 * 1024 * 1024;
const maxPixels = 16_000_000;
const maxDimension = 16_384;
const maxImages = 18;
const hashPattern = /^[a-f0-9]{64}$/;

function identity(value: unknown): PublishingImageIdentity | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const fields = Object.getOwnPropertyDescriptors(value);
  if (Reflect.ownKeys(fields).length !== 4 || ['sha256', 'width', 'height', 'pixelSha256'].some(key => !fields[key] || !('value' in fields[key]))) return null;
  const { sha256, width, height, pixelSha256 } = Object.fromEntries(Object.entries(fields).map(([key, field]) => [key, field.value]));
  if (typeof sha256 !== 'string' || !hashPattern.test(sha256) || typeof pixelSha256 !== 'string' || !hashPattern.test(pixelSha256)
    || !Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1 || width > maxDimension || height > maxDimension || width * height > maxPixels) return null;
  return { sha256, width, height, pixelSha256 };
}

/** 顺序、数量、尺寸均相同，编码字节或全部 RGBA 像素完全一致才算同一组素材。 */
export function samePublishingImages(expected: unknown, actual: unknown): boolean {
  try {
    if (!Array.isArray(expected) || !Array.isArray(actual) || !expected.length || expected.length > maxImages || expected.length !== actual.length) return false;
    for (let index = 0; index < expected.length; index++) {
      const left = identity(expected[index]), right = identity(actual[index]);
      if (!left || !right || left.width !== right.width || left.height !== right.height || (left.sha256 !== right.sha256 && left.pixelSha256 !== right.pixelSha256)) return false;
    }
    return true;
  } catch { return false; }
}

const staticPublishingImageExpression = `bytes => {
  const MAX_PIXELS = ${maxPixels}, MAX_DIMENSION = ${maxDimension};
const dimensions = (width, height) => {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1 || width > MAX_DIMENSION || height > MAX_DIMENSION || width * height > MAX_PIXELS) throw Error('图片尺寸超限：边长须不超过 16384，像素总数不超过 1600 万');
};
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), size = bytes.byteLength;
  const ascii = (start, count) => String.fromCharCode(...bytes.subarray(start, start + count));
  const invalid = () => { throw Error('图片格式或分块边界无效，无法核对静态素材'); };
  const animated = () => { throw Error('动画或多帧图片无法逐帧核对，请改用静态 PNG、JPEG 或 WebP'); };
  if (size >= 8 && bytes[0] === 137 && ascii(1, 3) === 'PNG' && bytes[4] === 13 && bytes[5] === 10 && bytes[6] === 26 && bytes[7] === 10) {
    const crcTable = new Uint32Array(256);
    for (let i = 0; i < 256; i++) { let crc = i; for (let bit = 0; bit < 8; bit++) crc = crc >>> 1 ^ (crc & 1 ? 0xedb88320 : 0); crcTable[i] = crc; }
    let offset = 8, header = false, data = false, ended = false;
    while (offset < size) {
      if (offset + 12 > size) invalid();
      const length = view.getUint32(offset), type = ascii(offset + 4, 4), end = offset + 12 + length;
      if (!/^[a-zA-Z]{4}$/.test(type) || type[2] !== type[2].toUpperCase() || end > size) invalid();
      if (['acTL', 'fcTL', 'fdAT'].includes(type)) animated();
      let crc = 0xffffffff;
      for (let i = offset + 4; i < offset + 8 + length; i++) crc = crc >>> 8 ^ crcTable[(crc ^ bytes[i]) & 255];
      if (((crc ^ 0xffffffff) >>> 0) !== view.getUint32(offset + 8 + length)) invalid();
      if (!header && type !== 'IHDR') invalid();
      if (type === 'IHDR') {
        if (header || length !== 13) invalid();
        header = true; dimensions(view.getUint32(offset + 8), view.getUint32(offset + 12));
      } else if (type === 'IDAT') data = true;
      else if (type === 'IEND') { if (length || !data || end !== size) invalid(); ended = true; }
      else if (type[0] === type[0].toUpperCase() && type !== 'PLTE') invalid();
      offset = end;
    }
    if (!ended) invalid();
    return;
  }
  if (size >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WEBP') {
    if (view.getUint32(4, true) + 8 !== size) invalid();
    const u24 = offset => bytes[offset] | bytes[offset + 1] << 8 | bytes[offset + 2] << 16;
    let offset = 12, extended, picture;
    while (offset < size) {
      if (offset + 8 > size) invalid();
      const type = ascii(offset, 4), length = view.getUint32(offset + 4, true), body = offset + 8, end = body + length, padded = end + (length & 1);
      if (padded > size || (length & 1) && bytes[end] !== 0) invalid();
      if (type === 'ANIM' || type === 'ANMF') animated();
      if (type === 'VP8X') {
        if (extended || offset !== 12 || length !== 10) invalid();
        if (bytes[body] & 2) animated();
        if (bytes[body] & 193 || bytes[body + 1] || bytes[body + 2] || bytes[body + 3]) invalid();
        extended = [u24(body + 4) + 1, u24(body + 7) + 1]; dimensions(...extended);
      } else if (type === 'VP8 ' || type === 'VP8L') {
        if (picture) animated();
        if (type === 'VP8 ') {
          if (length < 10 || bytes[body] & 1 || bytes[body + 3] !== 157 || bytes[body + 4] !== 1 || bytes[body + 5] !== 42) invalid();
          picture = [view.getUint16(body + 6, true) & 16383, view.getUint16(body + 8, true) & 16383];
        } else {
          if (length < 5 || bytes[body] !== 47 || bytes[body + 4] >>> 5) invalid();
          picture = [1 + (bytes[body + 1] | (bytes[body + 2] & 63) << 8), 1 + (bytes[body + 2] >>> 6 | bytes[body + 3] << 2 | (bytes[body + 4] & 15) << 10)];
        }
        dimensions(...picture);
      }
      offset = padded;
    }
    if (!picture || extended && (extended[0] !== picture[0] || extended[1] !== picture[1])) invalid();
    return;
  }
  if (size >= 4 && bytes[0] === 255 && bytes[1] === 216) {
    let offset = 2, frame = false, scan = false;
    while (offset < size) {
      if (bytes[offset++] !== 255) invalid();
      while (offset < size && bytes[offset] === 255) offset++;
      if (offset >= size) invalid();
      const marker = bytes[offset++];
      if (marker === 217) { if (!frame || !scan || offset !== size) invalid(); return; }
      if (marker === 216) animated();
      if (marker === 0 || marker === 1 || marker >= 208 && marker <= 215 || offset + 2 > size) invalid();
      const length = view.getUint16(offset), end = offset + length;
      if (length < 2 || end > size) invalid();
      if (marker === 226) for (let i = offset + 2; i + 4 <= end; i++) if (ascii(i, 4) === 'MPF\\0') animated();
      if ([192, 193, 194].includes(marker)) {
        if (frame || length < 8) invalid(); frame = true; dimensions(view.getUint16(offset + 5), view.getUint16(offset + 3));
      } else if (marker >= 192 && marker <= 207 && ![196, 200, 204].includes(marker)) invalid();
      offset = end;
      if (marker === 218) {
        if (!frame) invalid(); scan = true;
        for (;;) {
          while (offset < size && bytes[offset] !== 255) offset++;
          const start = offset; while (offset < size && bytes[offset] === 255) offset++;
          if (offset >= size) invalid();
          const next = bytes[offset];
          if (next === 0 || next >= 208 && next <= 215) { offset++; continue; }
          offset = start; break;
        }
      }
    }
    invalid();
  }
  throw Error('仅支持可核对的静态 PNG、JPEG 或 WebP，GIF、SVG 与未知格式不予解码');
}`;
const checkStaticImage = new Script(`(${staticPublishingImageExpression})`).runInNewContext({ Error }) as (bytes: Uint8Array) => void;

/** 上传前的同步静态格式检查；只编译模块自带解析器，不执行输入代码。 */
export function assertStaticPublishingImage(bytes: Uint8Array): void {
  if (!(bytes instanceof Uint8Array)) throw new Error('图片字节须为 Uint8Array');
  checkStaticImage(bytes);
}

/** 可直接嵌入浏览器 evaluate 的函数表达式。读取与解码失败均抛错，不作近似判断。 */
export const publishingImageEvidence = `async sources => {
  const MAX_BYTES = ${maxBytes}, MAX_PIXELS = ${maxPixels}, MAX_DIMENSION = ${maxDimension};
  if (!Array.isArray(sources) || !sources.length || sources.length > ${maxImages}) throw Error('图片列表须为 1—18 张');
  if (typeof createImageBitmap !== 'function' || typeof OffscreenCanvas !== 'function' || typeof crypto !== 'object' || !crypto.subtle || typeof fetch !== 'function' || typeof AbortController !== 'function') throw Error('当前浏览器缺少完整图片解码或摘要能力，无法核对素材');
  const urls = Array.from(sources, source => {
    if (typeof source !== 'string' || !source || source !== source.trim()) throw Error('图片来源无法核对');
    let url; try { url = new URL(source); } catch { throw Error('图片来源地址无效'); }
    if (url.username || url.password) throw Error('图片来源不能包含登录凭据');
    if (url.protocol === 'data:') {
      const match = /^data:image\\/[a-z0-9.+-]+;base64,([a-z0-9+/]+={0,2})$/i.exec(source);
      if (!match || match[1].length % 4 || match[1].length > Math.ceil(MAX_BYTES / 3) * 4) throw Error('仅支持限额内的 base64 图片数据');
    } else if (url.protocol === 'blob:') {
      let inner; try { inner = new URL(url.pathname); } catch { throw Error('图片临时地址无效'); }
      if (inner.username || inner.password || url.origin === 'null' || url.origin !== location.origin || source.length > 8192) throw Error('图片临时地址不属于当前页面');
    } else if (url.protocol !== 'https:' || !url.hostname.endsWith('.xhscdn.com') || source.length > 8192) throw Error('图片来源不在允许的素材域名内');
    return url.href;
  });
  const hash = async bytes => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), byte => byte.toString(16).padStart(2, '0')).join('');
  const dimensions = (width, height) => {
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1 || width > MAX_DIMENSION || height > MAX_DIMENSION || width * height > MAX_PIXELS) throw Error('图片尺寸超限：边长须不超过 16384，像素总数不超过 1600 万');
  };
  const staticImage = (${staticPublishingImageExpression});
  const output = [];
  for (const url of urls) {
    const controller = new AbortController(); let expired = false, timer;
    const deadline = new Promise((_, reject) => { timer = setTimeout(() => { expired = true; controller.abort(); reject(Error('图片读取或解码超时，无法核对素材')); }, 15000); });
    const work = async () => {
      let bitmap, canvas;
      try {
        let response;
        try { response = await fetch(url, { credentials: 'omit', redirect: 'error', mode: 'cors', signal: controller.signal }); }
        catch { throw Error('图片读取失败，请检查素材地址与访问权限'); }
        if (!response.ok || response.redirected || response.type === 'opaque') throw Error('图片请求失败或发生重定向，无法核对素材');
        const length = response.headers.get('content-length');
        if (length !== null && (!/^\\d+$/.test(length) || !Number.isSafeInteger(Number(length)) || Number(length) > MAX_BYTES)) throw Error('图片大小无效或超过 50 MiB');
        if (!response.body || typeof response.body.getReader !== 'function') throw Error('图片响应没有可读取内容');
        const reader = response.body.getReader(), chunks = []; let size = 0;
        try {
          for (;;) {
            const { done, value } = await reader.read(); if (done) break;
            size += value.byteLength;
            if (size > MAX_BYTES) throw Error('图片大小超过 50 MiB');
            chunks.push(value);
          }
        } finally { try { await reader.cancel(); } finally { reader.releaseLock(); } }
        if (!size) throw Error('图片内容为空，无法核对素材');
        const bytes = new Uint8Array(size); let offset = 0;
        for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
        if (expired) throw Error('图片读取超时，无法核对素材');
        staticImage(bytes);
        try { bitmap = await createImageBitmap(new Blob([bytes], { type: response.headers.get('content-type') || 'application/octet-stream' }), { premultiplyAlpha: 'none', colorSpaceConversion: 'none', imageOrientation: 'from-image' }); }
        catch { throw Error('图片解码失败，无法核对素材'); }
        if (expired) throw Error('图片解码超时，无法核对素材');
        const { width, height } = bitmap;
        dimensions(width, height);
        let rgba;
        try {
          canvas = new OffscreenCanvas(width, height);
          const context = canvas.getContext('2d', { willReadFrequently: true, colorSpace: 'srgb' });
          if (!context) throw Error('无可用画布');
          context.drawImage(bitmap, 0, 0);
          rgba = context.getImageData(0, 0, width, height, { colorSpace: 'srgb' }).data;
          if (!rgba || rgba.byteLength !== width * height * 4) throw Error('像素长度不完整');
        } catch { throw Error('图片完整 RGBA 像素读取失败，无法核对素材'); }
        const sha256 = await hash(bytes), pixelSha256 = await hash(new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength));
        if (expired) throw Error('图片摘要超时，无法核对素材');
        return { sha256, width, height, pixelSha256 };
      } finally { if (bitmap) bitmap.close(); if (canvas) { canvas.width = 0; canvas.height = 0; } }
    };
    try { output.push(await Promise.race([work(), deadline])); }
    finally { clearTimeout(timer); }
  }
  return output;
}`;
