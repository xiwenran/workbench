import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import JSZip from 'jszip';
import { createShare, shareInfo } from './share-desktop.mjs';

test('Windows 分享包包含说明与校验值，不混入个人数据，目标平台必须一致', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'desktop-share-'));
  const app = path.join(root, '工作台-win32-x64'); const resources = path.join(app, 'resources/app');
  await fs.mkdir(resources, { recursive: true }); await fs.writeFile(path.join(app, 'Tuyan.exe'), 'synthetic executable');
  await fs.writeFile(path.join(resources, 'build-info.json'), JSON.stringify({ version: '1.1.0', commit: '1234567', codexTarget: 'win32-x64' }));
  await assert.rejects(shareInfo(app, 'darwin'));
  const output = path.join(root, 'share'); const receipt = await createShare(app, output, 'win32');
  const zip = await JSZip.loadAsync(await fs.readFile(path.join(output, receipt.zip)));
  assert.ok(zip.file('工作台-win32-x64/Tuyan.exe')); assert.ok(zip.file('使用说明.txt')); assert.match(await fs.readFile(path.join(output, '使用说明.txt'), 'utf8'), /Windows.*实机/);
  assert.equal(receipt.includesPersonalData, false); assert.match(receipt.sha256, /^[a-f0-9]{64}$/);
  await fs.writeFile(path.join(resources, 'build-info.json'), JSON.stringify({ version: '1.1.0', commit: '1234567', codexTarget: 'win32-x64', distributionMode: 'light' }));
  const light = await createShare(app, path.join(root, 'light-share'), 'win32');
  const lightZip = await JSZip.loadAsync(await fs.readFile(path.join(root, 'light-share', light.zip)));
  const lightGuide = await lightZip.file('使用说明.txt').async('string');
  assert.match(lightGuide, /首次使用会自动下载并校验/); assert.ok(!lightGuide.includes('常用运行组件已随包提供'));
  await fs.writeFile(path.join(resources, 'auth.json'), 'synthetic personal data');
  await assert.rejects(createShare(app, path.join(root, 'unsafe'), 'win32'), /个人运行数据/);
  await assert.rejects(createShare(app, path.join(app, 'output'), 'win32'), /应用目录内/);
});

test('分享前拒绝会话、Cookie、令牌文件，即使构建身份有效', async () => {
  for (const name of ['session.json', 'sessions.jsonl', 'tokens.json', 'cookies.sqlite']) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'desktop-share-private-'));
    const app = path.join(root, 'app'), resources = path.join(app, 'resources/app');
    await fs.mkdir(resources, { recursive: true }); await fs.writeFile(path.join(app, 'Tuyan.exe'), 'test');
    await fs.writeFile(path.join(resources, 'build-info.json'), JSON.stringify({ version: '1.1.0', commit: '1234567', codexTarget: 'win32-x64' }));
    await fs.writeFile(path.join(resources, name), 'synthetic private data');
    await assert.rejects(createShare(app, path.join(root, 'out'), 'win32'), /个人运行数据/);
  }
});
