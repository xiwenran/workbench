import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import JSZip from 'jszip';

const MAX_INPUT = 64 * 1024 * 1024;
const MAX_TEXT = 16 * 1024 * 1024;
const MAX_EXPANDED = 128 * 1024 * 1024;
const MAX_MEMBERS = 1000;
const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex');
function fail(message: string): never { throw new Error(message); }
const crcTable = Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
  return value >>> 0;
});
function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of data) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff]!;
  return (crc ^ 0xffffffff) >>> 0;
}
const cp437High = 'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■ ';
function decodeCp437(data: number[] | Uint8Array): string {
  return Array.from(data, byte => byte < 128 ? String.fromCharCode(byte) : cp437High[byte - 128]!).join('');
}
const decodeZipFileName: NonNullable<JSZip.JSZipLoadOptions['decodeFileName']> = data => {
  if (!Array.isArray(data)) return decodeCp437(data);
  const bytes = data.map(value => {
    const byte = typeof value === 'string' && value.length === 1 ? value.charCodeAt(0) : value;
    if (typeof byte !== 'number' || !Number.isInteger(byte) || byte < 0 || byte > 255) fail('ZIP 成员名包含无效字节');
    return byte;
  });
  return decodeCp437(bytes);
};
function decodeZipUtf8(data: Buffer): string {
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data); }
  catch { return fail('ZIP UTF-8 成员名无效'); }
}

function decodeText(data: Buffer): { text: string; encoding: string } {
  const encodings = data[0] === 0xff && data[1] === 0xfe ? ['utf-16le']
    : data[0] === 0xfe && data[1] === 0xff ? ['utf-16be'] : ['utf-8', 'gb18030'];
  for (const encoding of encodings) {
    let text: string;
    try { text = new TextDecoder(encoding, { fatal: true }).decode(data); } catch { continue; }
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text)) fail('文件含二进制控制字符，无法作为聊天文本导入');
    return { text, encoding: encoding.startsWith('utf-16') ? 'utf-16' : encoding === 'utf-8' ? 'utf-8-sig' : encoding };
  }
  return fail('无法识别文本编码，请提供 UTF-8 或 UTF-16 文本');
}

type ZipMember = { name: string; bytes: number; directory: boolean; crc: number };
// Validate original names before JSZip normalizes paths or merges duplicate entries.
function inspectZip(data: Buffer): ZipMember[] {
  let end = -1;
  for (let i = data.length - 22; i >= Math.max(0, data.length - 65557); i--) {
    if (data.readUInt32LE(i) === 0x06054b50 && i + 22 + data.readUInt16LE(i + 20) === data.length) { end = i; break; }
  }
  if (end < 0) fail('ZIP 目录损坏');
  const count = data.readUInt16LE(end + 10);
  let offset = data.readUInt32LE(end + 16);
  const directoryEnd = offset + data.readUInt32LE(end + 12);
  if (data.readUInt16LE(end + 4) || data.readUInt16LE(end + 6) || data.readUInt16LE(end + 8) !== count
    || count === 0xffff || offset === 0xffffffff || directoryEnd !== end) fail('不支持 ZIP64、多卷或损坏的 ZIP');
  if (count > MAX_MEMBERS) fail('ZIP 成员数量超过上限');
  const members: ZipMember[] = []; const names = new Set<string>(); const localOffsets = new Set<number>();
  let expanded = 0;
  function checkExtra(start: number, length: number): Buffer | undefined {
    const limit = start + length;
    let unicodePath: Buffer | undefined;
    while (start < limit) {
      if (start + 4 > limit) fail('ZIP 扩展字段损坏');
      const kind = data.readUInt16LE(start); const size = data.readUInt16LE(start + 2);
      if (kind === 1) fail('不支持 ZIP64');
      if (start + 4 + size > limit) fail('ZIP 扩展字段损坏');
      if (kind === 0x7075) {
        if (unicodePath || size < 5) fail('ZIP Unicode 路径扩展字段损坏');
        unicodePath = data.subarray(start + 4, start + 4 + size);
      }
      start += 4 + size;
      if (start > limit) fail('ZIP 扩展字段损坏');
    }
    return unicodePath;
  }
  for (let i = 0; i < count; i++) {
    if (offset + 46 > directoryEnd || data.readUInt32LE(offset) !== 0x02014b50) fail('ZIP 目录损坏');
    const flags = data.readUInt16LE(offset + 8); const method = data.readUInt16LE(offset + 10);
    const packed = data.readUInt32LE(offset + 20); const bytes = data.readUInt32LE(offset + 24);
    const nameLength = data.readUInt16LE(offset + 28); const extraLength = data.readUInt16LE(offset + 30);
    const next = offset + 46 + nameLength + extraLength + data.readUInt16LE(offset + 32);
    const local = data.readUInt32LE(offset + 42);
    if (next > directoryEnd || data.readUInt16LE(offset + 34) || bytes === 0xffffffff || packed === 0xffffffff || local === 0xffffffff) fail('不支持 ZIP64、多卷或损坏的 ZIP');
    if (flags & 0x41) fail('不支持加密 ZIP');
    if (method !== 0 && method !== 8) fail('不支持此 ZIP 压缩方式');
    const rawName = data.subarray(offset + 46, offset + 46 + nameLength);
    const unicodePath = checkExtra(offset + 46 + nameLength, extraLength);
    const name = flags & 0x800 ? decodeZipUtf8(rawName)
      : unicodePath?.[0] === 1 && unicodePath.readUInt32LE(1) === crc32(rawName)
        ? decodeZipUtf8(unicodePath.subarray(5)) : decodeCp437(rawName);
    const parts = name.split('/');
    if (!name || name.startsWith('/') || name.includes('\\') || name.includes(':') || /[\x00-\x1f]/.test(name) || parts.includes('..')) fail('ZIP 包含不安全的成员路径');
    const normalized = parts.filter(part => part && part !== '.').join('/').normalize('NFC').toLowerCase();
    if (!normalized || names.has(normalized)) fail('ZIP 包含重复成员名');
    names.add(normalized);
    const mode = (data.readUInt32LE(offset + 38) >>> 16) & 0o170000;
    if (mode !== 0 && mode !== 0o100000 && mode !== 0o040000) fail('ZIP 包含链接或特殊文件');
    if (localOffsets.has(local) || local + 30 > data.readUInt32LE(end + 16) || data.readUInt32LE(local) !== 0x04034b50) fail('ZIP 本地成员头损坏');
    localOffsets.add(local);
    const localNameLength = data.readUInt16LE(local + 26); const localExtraLength = data.readUInt16LE(local + 28);
    const content = local + 30 + localNameLength + localExtraLength;
    if (content + packed > data.readUInt32LE(end + 16) || data.readUInt16LE(local + 6) !== flags || data.readUInt16LE(local + 8) !== method
      || !data.subarray(local + 30, local + 30 + localNameLength).equals(rawName)) fail('ZIP 本地成员头不一致');
    checkExtra(local + 30 + localNameLength, localExtraLength);
    expanded += bytes;
    if (expanded > MAX_EXPANDED) fail('ZIP 解压后的总大小超过上限');
    const directory = name.endsWith('/');
    if (!directory && path.posix.extname(name).toLowerCase() === '.txt' && bytes > MAX_TEXT) fail('ZIP 内文本超过单文件大小上限');
    members.push({ name, bytes, directory, crc: data.readUInt32LE(offset + 16) }); offset = next;
  }
  if (offset !== directoryEnd) fail('ZIP 目录损坏');
  return members;
}

export async function importWechatChat(input: { path: string; sha256: string }, outputDir: string): Promise<{
  sources: Array<{ file: string; lines: number; originalMember: string }>; skippedAttachments: number;
}> {
  if (!/^[a-f0-9]{64}$/.test(input.sha256)) fail('预期摘要格式不正确');
  const source = path.resolve(input.path);
  const realSource = await fs.realpath(source);
  if (realSource.split(path.sep).some(part => ['.ssh', 'credentials', 'secrets'].includes(part.toLowerCase())) || path.basename(realSource).startsWith('.env')) fail('受保护配置不能作为聊天材料导入');
  const handle = await fs.open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let payload: Buffer;
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) fail('输入必须是普通文件');
    if (stat.size > MAX_INPUT) fail('输入超过 64 MiB 上限');
    const chunks: Buffer[] = []; let size = 0;
    while (true) {
      const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, MAX_INPUT + 1 - size));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (!bytesRead) break;
      size += bytesRead;
      if (size > MAX_INPUT) fail('输入超过 64 MiB 上限');
      chunks.push(chunk.subarray(0, bytesRead));
    }
    payload = Buffer.concat(chunks, size);
  } finally { await handle.close(); }
  if (digest(payload) !== input.sha256) fail('文件与接收时的摘要不一致，已停止导入');
  const sources: Array<{ member: string; text: string; encoding: string; originalSha: string }> = [];
  let skippedAttachments = 0;
  function addSource(member: string, data: Buffer): void {
    if (data.length > MAX_TEXT) fail('文本超过单文件大小上限');
    sources.push({ member, ...decodeText(data), originalSha: digest(data) });
  }
  const extension = path.extname(source).toLowerCase();
  if (extension === '.txt') addSource(path.basename(source), payload);
  else if (extension === '.zip') {
    const members = inspectZip(payload);
    const zip = await JSZip.loadAsync(payload, { createFolders: false, decodeFileName: decodeZipFileName });
    const names = new Set(members.map(member => member.name));
    for (const [name, member] of Object.entries(zip.files)) {
      if (!names.has(name) || (member.unsafeOriginalName !== undefined && member.unsafeOriginalName !== name)) fail('ZIP 成员路径解析不一致');
    }
    let expanded = 0;
    for (const info of members) {
      if (info.directory) continue;
      if (path.posix.extname(info.name).toLowerCase() !== '.txt') { skippedAttachments++; continue; }
      const member = zip.file(info.name);
      if (!member) fail('ZIP 成员路径解析不一致');
      const chunks: Buffer[] = []; let size = 0; let crc = 0xffffffff;
      for await (const part of new Readable().wrap(member.nodeStream())) {
        const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part);
        size += chunk.length; expanded += chunk.length;
        if (size > MAX_TEXT || size > info.bytes || expanded > MAX_EXPANDED) fail('ZIP 实际解压大小超过上限或与声明不一致');
        for (const byte of chunk) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff]!;
        chunks.push(chunk);
      }
      if (size !== info.bytes) fail('ZIP 实际解压大小与声明不一致');
      if (((crc ^ 0xffffffff) >>> 0) !== info.crc) fail('ZIP 文本校验失败');
      addSource(info.name, Buffer.concat(chunks, size));
    }
    if (!sources.length) fail('ZIP 中没有可分析的 TXT；未把附件当作聊天正文');
  } else fail('仅支持手动提供的 ZIP 或 TXT 文件');
  if (!sources.some(item => item.text.trim())) fail('聊天文本为空');
  // All validation and decoding finish before creating the exclusive output directory.
  await fs.mkdir(outputDir, { mode: 0o700 });
  const entries = [];
  for (const [index, item] of sources.entries()) {
    const file = `source-${String(index + 1).padStart(3, '0')}.txt`;
    const bytes = Buffer.from(item.text, 'utf8');
    const lines = item.text === '' ? 0 : item.text.split(/\r\n|[\r\n\u0085\u2028\u2029]/).length - (/[\r\n\u0085\u2028\u2029]$/.test(item.text) ? 1 : 0);
    await fs.writeFile(path.join(outputDir, file), bytes, { flag: 'wx', mode: 0o600 });
    entries.push({ file, original_member: item.member, original_encoding: item.encoding, original_text_sha256: item.originalSha, utf8_sha256: digest(bytes), lines });
  }
  await fs.writeFile(path.join(outputDir, 'manifest.json'), `${JSON.stringify({ schema_version: 1, source_name: path.basename(source), source_sha256: input.sha256,
    sources: entries, skipped_attachments: skippedAttachments, identity: 'unconfirmed', message_count: null,
    warnings: ['未自动推断说话人、时间或消息条数；需结合原文确认本人身份'] }, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  return { sources: entries.map(item => ({ file: item.file, lines: item.lines, originalMember: item.original_member })), skippedAttachments };
}
