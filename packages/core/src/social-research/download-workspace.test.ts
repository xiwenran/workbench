import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, readFile, rename, symlink, open, stat } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { SocialResearchWorkspace } from './workspace.js';
import type { Observation } from './research.js';

export async function downloadFixture(partial = false, videoSize = 20) {
  const base = path.resolve('.tmp/research-downloads/tests'); await mkdir(base, { recursive: true });
  const root = await mkdtemp(path.join(base, 'case-'));
  const options = { runtimeRoot: root, adapterRoot: root, projectPath: async (id: string) => { if (id !== 'owned') throw new Error('项目不存在'); return root; } };
  let active = 0, maximum = 0, files = 0;
  const collector = async (input: string): Promise<Observation> => {
    const url = new URL(input);
    if (url.pathname.endsWith('/fail')) throw new Error('来源未返回媒体 https://example.com/?fixture-secret');
    const images = url.pathname.includes('images'), dy = url.hostname === 'v.douyin.com';
    return { version: 1, runId: randomUUID(), observedAt: new Date().toISOString(), status: 'partial', kind: 'note',
      source: dy ? 'douyin-original-share' : 'xhs-original-share', target: url.href,
      data: { id: dy ? images ? '1234567890123456789' : '2234567890123456789' : (images ? 'a' : 'b').repeat(24),
        title: `${dy ? '抖音' : '小红书'}${images ? '图文' : '视频'}`, text: '样本正文', mediaType: images ? 'normal' : 'video',
        images: images ? ['https://sns-webpic.xhscdn.com/1', 'https://sns-webpic.xhscdn.com/2'] : [],
        video: images ? null : { streams: [{ url: 'http://sns-video-v2.xhscdn.com/clip', codec: 'h264', sizeBytes: videoSize }] } },
      warnings: [], evidence: [{ url: url.origin + url.pathname, body: 'synthetic-media-page', sha256: 'fixture' }] };
  };
  const saver = async (url: string, destination: string, kind: 'video' | 'image') => {
    active++; maximum = Math.max(active, maximum);
    try {
      await new Promise(resolve => setTimeout(resolve, 5));
      if (partial && url.endsWith('/2')) throw new Error('第二张图片访问失败');
      const bytes = Buffer.from(kind === 'video' ? '0000ftypisom12345678' : 'RIFF0000WEBP12345678');
      const name = path.basename(destination) + (kind === 'video' ? '.mp4' : '.webp');
      await writeFile(path.join(path.dirname(destination), name), bytes); files++;
      return { name, mime: kind === 'video' ? 'video/mp4' : 'image/webp', bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
    } finally { active--; }
  };
  return { root, options, service: new SocialResearchWorkspace(options, undefined, saver, collector), counters: () => ({ maximum, files }) };
}
test('四类内容串行保存、保留图序，别名去重，失败不阻断其他作品，重开可读', async () => {
  const f = await downloadFixture();
  const input = ['https://xhslink.cn/o/images', 'https://v.douyin.com/video', 'https://v.douyin.com/images',
    'https://xhslink.cn/o/video', 'https://xhslink.cn/o/images?another-share=1', 'https://xhslink.cn/o/fail'].join('\n');
  const job = await f.service.start('owned', { source: 'downloads', input }); await f.service.wait(job.id);
  const saved = await new SocialResearchWorkspace(f.options).get('owned', job.id);
  assert.equal(saved.status, 'partial');
  assert.ok(saved.warnings.some(warning => warning.includes('原画')));
  assert.match(saved.message, /原画/);
  assert.deepEqual(saved.downloads?.map(item => item.status), ['downloaded', 'downloaded', 'downloaded', 'downloaded', 'duplicate', 'failed']);
  assert.equal(saved.downloads?.[0]?.files.length, 2);
  assert.equal(saved.downloads?.[0]?.files[1]?.name, 'xhs-' + 'a'.repeat(24) + '-2.webp');
  assert.deepEqual(f.counters(), { maximum: 1, files: 6 });
  assert.ok(!JSON.stringify(saved).includes('fixture-secret'));
  const material = JSON.parse(await readFile(path.join(f.root, 'research/collections', job.id, 'materials.json'), 'utf8'));
  assert.equal(material.items.length, 4);
});
test('图文只保存部分图片时明确标为部分，不覆盖成完整成功', async () => {
  const f = await downloadFixture(true);
  const job = await f.service.start('owned', { source: 'downloads', input: 'https://xhslink.cn/o/images' }); await f.service.wait(job.id);
  const saved = await f.service.get('owned', job.id);
  assert.equal(saved.status, 'partial'); assert.equal(saved.downloads?.[0]?.status, 'partial');
  assert.equal(saved.downloads?.[0]?.files.length, 1); assert.equal(saved.downloads?.[0]?.expectedFiles, 2);
});
test('可处理超过旧限制的视频，保存结果可重开', async () => {
  const f = await downloadFixture(false, 300_039_200);
  const job = await f.service.start('owned', { source: 'downloads', input: 'https://xhslink.cn/o/video' });
  await f.service.wait(job.id);
  const saved = await new SocialResearchWorkspace(f.options).get('owned', job.id);
  assert.equal(saved.status, 'complete'); assert.equal(saved.downloads?.[0]?.status, 'downloaded');
});
test('下载文件只属于当前项目、任务与登记文件，拒绝软链和非法索引', async () => {
  const f = await downloadFixture();
  const job = await f.service.start('owned', { source: 'downloads', input: 'https://xhslink.cn/o/video' }); await f.service.wait(job.id);
  const file = await f.service.downloadFile('owned', job.id, 0, 0); assert.equal(file.mime, 'video/mp4'); await file.handle.close();
  await assert.rejects(f.service.downloadFile('foreign', job.id, 0, 0), /项目不存在/);
  await assert.rejects(f.service.downloadFile('owned', job.id, 0, -1), /没有找到/);
  const source = path.join(f.root, 'research/collections', job.id, file.name);
  await rename(source, source + '.backup'); await symlink(source + '.backup', source);
  await assert.rejects(f.service.downloadFile('owned', job.id, 0, 0), /路径异常/);
});

test('失败后遗留的媒体与临时文件仍占批次配额，不能累积突破容量限制', async () => {
  const f = await downloadFixture(); let attempts = 0;
  const files: string[] = [];
  const service = new SocialResearchWorkspace(f.options, undefined, async (_url, destination) => {
    attempts++;
    for (const suffix of ['.part', '.mp4']) {
      const file = destination + suffix, handle = await open(file, 'wx');
      await handle.truncate(512 * 1024 ** 2); await handle.close(); files.push(file);
    }
    throw new Error('复制后清理临时文件失败');
  }, async input => {
    const id = new URL(input).pathname.slice(1).padStart(24, '0');
    return { version: 1, runId: randomUUID(), observedAt: new Date().toISOString(), status: 'partial', kind: 'note',
      source: 'xhs-original-share', target: input,
      data: { id, mediaType: 'video', video: { streams: [{ url: 'https://sns-video-v2.xhscdn.com/a' }] } }, warnings: [], evidence: [] };
  });
  const job = await service.start('owned', { source: 'downloads', input: Array.from({ length: 10 }, (_, i) => `https://xhslink.cn/${i + 1}`).join('\n') });
  await service.wait(job.id);
  assert.equal(attempts, 2);
  const sizes = await Promise.all(files.map(async file => (await stat(file)).size));
  assert.equal(sizes.reduce((a, b) => a + b, 0), 2 * 1024 ** 3);
  assert.equal((await service.get('owned', job.id)).status, 'failed');
});
