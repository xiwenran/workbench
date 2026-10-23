import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { verifyWindowsRongjingWorker } from './windows-rongjing-runtime.mjs';

async function fixture() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'rongjing-win-')));
  await fs.mkdir(path.join(root, '_internal/core'), { recursive: true });
  const exe = Buffer.alloc(128);
  exe.write('MZ'); exe.writeUInt32LE(64, 60); exe.write('PE\0\0', 64); exe.writeUInt16LE(0x8664, 68);
  const manifest = { schema: 1, protocol: 'tuyan-rongjing/1', mode: 'windows-python-onedir',
    entrypoint: 'tuyan-rongjing-worker.exe', platform: { system: 'win32', machine: 'x64' },
    source_head: 'a'.repeat(40), python_core_modules: ['core.image_processor', 'core.realism_filter',
      'core.collage_processor', 'core.diversifier', 'core.screen_detector', 'models.template_model', 'models.collage_model'],
    bundle_files: {} };
  for (const [name, data] of [['tuyan-rongjing-worker.exe', exe], ['_internal/python313.dll', Buffer.from('runtime fixture')]]) {
    await fs.writeFile(path.join(root, name), data);
    manifest.bundle_files[name] = { sha256: createHash('sha256').update(data).digest('hex') };
  }
  const save = () => fs.writeFile(path.join(root, 'worker-manifest.json'), JSON.stringify(manifest));
  await save();
  return { root, manifest, save };
}

test('Windows 完整组件复制后仍可校验，篡改和漏拷拒绝', async () => {
  const { root } = await fixture();
  await verifyWindowsRongjingWorker(root);
  const copy = root + '-copy';
  await fs.cp(root, copy, { recursive: true });
  await verifyWindowsRongjingWorker(copy);
  await fs.writeFile(path.join(copy, '_internal/python313.dll'), 'changed');
  await assert.rejects(verifyWindowsRongjingWorker(copy), /摘要不符/);
  const exeOnly = root + '-exe-only';
  await fs.mkdir(exeOnly);
  for (const name of ['worker-manifest.json', 'tuyan-rongjing-worker.exe']) await fs.copyFile(path.join(root, name), path.join(exeOnly, name));
  await assert.rejects(verifyWindowsRongjingWorker(exeOnly), /缺失或摘要不符/);
});

test('Windows 身份不能用于 Mac，旧编译包和自编译核心拒绝', async () => {
  const { root, manifest, save } = await fixture();
  await assert.rejects(verifyWindowsRongjingWorker(root, 'darwin-arm64'), /平台或目录/);
  manifest.mode = 'cython-core'; await save();
  await assert.rejects(verifyWindowsRongjingWorker(root), /身份不符/);
  manifest.mode = 'windows-python-onedir'; await save();
  await fs.writeFile(path.join(root, '_internal/core/realism_filter.cp313-win_amd64.pyd'), 'native');
  await assert.rejects(verifyWindowsRongjingWorker(root), /自编译核心/);
});
