import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import { importWechatChat } from './wechat-chat-importer.js';

const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');
type Member = { name: string; rawName?: Buffer; data?: Buffer; declared?: number; mode?: number; flags?: number; extra?: Buffer };
function unicodePath(rawName: Buffer, name: string, valid = true): Buffer {
  let crc = 0xffffffff;
  for (const byte of rawName) { crc ^= byte; for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0); }
  const value = Buffer.from(name); const extra = Buffer.alloc(9 + value.length);
  extra.writeUInt16LE(0x7075); extra.writeUInt16LE(5 + value.length, 2); extra[4] = 1;
  extra.writeUInt32LE(valid ? (crc ^ 0xffffffff) >>> 0 : 0, 5); value.copy(extra, 9); return extra;
}
function zip(members: Member[]): Buffer {
  const locals: Buffer[] = []; const central: Buffer[] = []; let offset = 0;
  for (const member of members) {
    const name = member.rawName ?? Buffer.from(member.name); const data = member.data ?? Buffer.from('合成聊天\r\n');
    const packed = deflateRawSync(data); const extra = member.extra ?? Buffer.alloc(0);
    let crc = 0xffffffff;
    for (const byte of data) { crc ^= byte; for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0); }
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50); local.writeUInt16LE(20, 4);
    local.writeUInt16LE(member.flags ?? 0x800, 6); local.writeUInt16LE(8, 8); local.writeUInt32LE((crc ^ 0xffffffff) >>> 0, 14);
    local.writeUInt32LE(packed.length, 18); local.writeUInt32LE(member.declared ?? data.length, 22);
    local.writeUInt16LE(name.length, 26); local.writeUInt16LE(extra.length, 28);
    const entry = Buffer.alloc(46); entry.writeUInt32LE(0x02014b50); entry.writeUInt16LE(0x314, 4); entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(member.flags ?? 0x800, 8); entry.writeUInt16LE(8, 10); entry.writeUInt32LE((crc ^ 0xffffffff) >>> 0, 16);
    entry.writeUInt32LE(packed.length, 20); entry.writeUInt32LE(member.declared ?? data.length, 24); entry.writeUInt16LE(name.length, 28);
    entry.writeUInt16LE(extra.length, 30); entry.writeUInt32LE(((member.mode ?? 0o100600) * 65536) >>> 0, 38); entry.writeUInt32LE(offset, 42);
    locals.push(local, name, extra, packed); central.push(entry, name, extra); offset += local.length + name.length + extra.length + packed.length;
  }
  const directory = Buffer.concat(central); const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(members.length, 8); end.writeUInt16LE(members.length, 10); end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}
async function fixture(name: string, data: Buffer) {
  const parent = path.resolve('.tmp/wechat-importer-tests'); await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'run-')); const input = path.join(root, name); const output = path.join(root, 'output');
  await fs.writeFile(input, data); return { root, input, output, request: { path: input, sha256: sha(data) } };
}
async function rejectsArchive(members: Member[], message: RegExp) {
  const f = await fixture('chat.zip', zip(members));
  await assert.rejects(importWechatChat(f.request, f.output), message);
  await assert.rejects(fs.stat(f.output), { code: 'ENOENT' });
}

test('摘要错误时不建立输出目录；既有目录不覆盖', async () => {
  const f = await fixture('chat.txt', Buffer.from('合成聊天'));
  await assert.rejects(importWechatChat({ ...f.request, sha256: '0'.repeat(64) }, f.output), /摘要不一致/);
  await assert.rejects(fs.stat(f.output), { code: 'ENOENT' });
  await fs.mkdir(f.output); await fs.writeFile(path.join(f.output, 'keep.txt'), '保留');
  await assert.rejects(importWechatChat(f.request, f.output), { code: 'EEXIST' });
  assert.equal(await fs.readFile(path.join(f.output, 'keep.txt'), 'utf8'), '保留');
});

test('ZIP 拒绝穿越、绝对路径、反斜线和重复成员', async () => {
  for (const name of ['../chat.txt', '/chat.txt', 'C:/chat.txt', 'folder\\chat.txt']) await rejectsArchive([{ name }], /不安全/);
  for (const second of ['CHAT.txt', './chat.txt', 'chat.txt']) await rejectsArchive([{ name: 'chat.txt' }, { name: second }], /重复成员/);
});

test('ZIP 按标志读取 CP437 文件名，并应用 CRC 有效的 Unicode 路径', async () => {
  const rawName = Buffer.from([0x63, 0x61, 0x66, 0x82, 0x2e, 0x74, 0x78, 0x74]);
  for (const entry of [
    { name: 'café.txt', rawName, flags: 0 },
    { name: '中文聊天.txt', rawName, flags: 0, extra: unicodePath(rawName, '中文聊天.txt') },
    { name: 'café.txt', rawName, flags: 0, extra: unicodePath(rawName, '../无效路径.txt', false) },
    { name: '原名.txt', flags: 0x800, extra: unicodePath(Buffer.from('原名.txt'), '忽略的别名.txt') },
  ]) {
    const f = await fixture('chat.zip', zip([entry])); const result = await importWechatChat(f.request, f.output);
    assert.equal(result.sources[0]?.originalMember, entry.name);
  }
  await rejectsArchive([{ name: 'unused', rawName, flags: 0, extra: unicodePath(rawName, '../危险.txt') }], /不安全/);
  await rejectsArchive([{ name: 'unused', rawName, flags: 0, extra: unicodePath(rawName, 'same.txt') }, { name: 'same.txt' }], /重复成员/);
});

test('ZIP 拒绝链接、特殊文件、加密和 ZIP64', async () => {
  for (const mode of [0o120777, 0o010600, 0o060600]) await rejectsArchive([{ name: 'chat.txt', mode }], /链接或特殊/);
  await rejectsArchive([{ name: 'chat.txt', flags: 0x801 }], /加密/);
  await rejectsArchive([{ name: 'chat.txt', extra: Buffer.from([1, 0, 0, 0]) }], /ZIP64/);
});

test('ZIP 限制成员数、声明总量和单 TXT 声明量', async () => {
  await rejectsArchive(Array.from({ length: 1001 }, (_, i) => ({ name: `${i}.txt` })), /成员数量/);
  await rejectsArchive([{ name: 'attachment.bin', declared: 128 * 1024 * 1024 + 1 }], /总大小/);
  await rejectsArchive([{ name: 'chat.txt', declared: 16 * 1024 * 1024 + 1 }], /单文件/);
});

test('ZIP 实际解压量与声明不符时失败且不落盘', async () => {
  await rejectsArchive([{ name: 'chat.txt', data: Buffer.alloc(17 * 1024 * 1024, 65), declared: 1 }], /实际解压|size mismatch/i);
});

test('ZIP 文本 CRC 损坏时失败且不落盘', async () => {
  const bytes = zip([{ name: 'chat.txt' }]); const central = bytes.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  bytes.writeUInt32LE(0, central + 16);
  const f = await fixture('chat.zip', bytes);
  await assert.rejects(importWechatChat(f.request, f.output), /校验失败/);
  await assert.rejects(fs.stat(f.output), { code: 'ENOENT' });
});

test('带附件 ZIP 只导入 TXT，保留换行并记录原文件摘要与映射', async () => {
  const original = Buffer.from('\ufeff合成甲\r\n合成乙\n末行\r');
  const f = await fixture('chat.zip', zip([{ name: '聊天/聊天.txt', data: original }, { name: '照片.jpg', data: Buffer.from([0, 1, 2]) }]));
  const result = await importWechatChat(f.request, f.output);
  assert.deepEqual(result, { sources: [{ file: 'source-001.txt', lines: 3, originalMember: '聊天/聊天.txt' }], skippedAttachments: 1 });
  assert.equal(await fs.readFile(path.join(f.output, 'source-001.txt'), 'utf8'), '合成甲\r\n合成乙\n末行\r');
  assert.deepEqual((await fs.readdir(f.output)).sort(), ['manifest.json', 'source-001.txt']);
  const manifest = JSON.parse(await fs.readFile(path.join(f.output, 'manifest.json'), 'utf8'));
  assert.equal(manifest.source_sha256, f.request.sha256); assert.equal(manifest.identity, 'unconfirmed'); assert.equal(manifest.message_count, null);
  assert.equal(manifest.sources[0].original_text_sha256, sha(original)); assert.equal(manifest.sources[0].original_member, '聊天/聊天.txt');
  assert.equal(manifest.sources[0].utf8_sha256, sha(Buffer.from('合成甲\r\n合成乙\n末行\r')));
  assert.ok(!JSON.stringify(manifest).includes('合成甲'));
});

test('UTF-8 BOM、UTF-16 LE/BE 和 GB18030 转 UTF-8 且保留原换行', async () => {
  const value = '中文\r\n合成\n'; const le = Buffer.from(value, 'utf16le');
  const fixtures = [Buffer.from(`\ufeff${value}`), Buffer.concat([Buffer.from([0xff, 0xfe]), le]),
    Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(le).swap16()]), Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 13, 10])];
  for (const [index, data] of fixtures.entries()) {
    const f = await fixture('chat.txt', data); const result = await importWechatChat(f.request, f.output);
    assert.equal(await fs.readFile(path.join(f.output, 'source-001.txt'), 'utf8'), index === 3 ? '中文\r\n' : value);
    assert.equal(result.sources[0]?.lines, index === 3 ? 1 : 2);
  }
});

test('空文本、二进制控制字、无 TXT 压缩包拒绝导入', async () => {
  for (const data of [Buffer.from(' \r\n'), Buffer.from('合成\x00聊天'), Buffer.from([0xff, 0xfe, 0x00])]) {
    const f = await fixture('chat.txt', data); await assert.rejects(importWechatChat(f.request, f.output), /为空|控制字符|编码/);
    await assert.rejects(fs.stat(f.output), { code: 'ENOENT' });
  }
  await rejectsArchive([{ name: 'attachment.png' }], /没有可分析/);
});

test('输入符号链接、TXT 超限和输入 64 MiB 超限拒绝导入', async () => {
  const f = await fixture('chat.txt', Buffer.from('合成聊天')); const link = path.join(f.root, 'link.txt'); await fs.symlink(f.input, link);
  await assert.rejects(importWechatChat({ ...f.request, path: link }, f.output));
  const large = await fixture('chat.txt', Buffer.alloc(16 * 1024 * 1024 + 1, 65));
  await assert.rejects(importWechatChat(large.request, large.output), /单文件/);
  const handle = await fs.open(path.join(f.root, 'large.txt'), 'w'); await handle.truncate(64 * 1024 * 1024 + 1); await handle.close();
  await assert.rejects(importWechatChat({ path: path.join(f.root, 'large.txt'), sha256: '0'.repeat(64) }, f.output), /64 MiB/);
});
