import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildMakensisArgs,
  buildWindowsInstaller,
  normalizeViVersion,
  parseArgs,
  resolveChannelMeta,
} from './build-windows-installer.mjs';

test('parseArgs 校验必填参数并拒绝未知项', () => {
  assert.throws(() => parseArgs([]), /缺少 --source/);
  assert.throws(() => parseArgs(['--unknown', '1']), /不支持的参数/);
  assert.throws(() => parseArgs(['--source']), /参数缺少取值/);
  const parsed = parseArgs(['--source', '/tmp/win', '--channel', 'production', '--out', '/tmp/a.exe']);
  assert.equal(parsed.source, '/tmp/win');
  assert.equal(parsed.channel, 'production');
  assert.equal(parsed.out, '/tmp/a.exe');
});

test('normalizeViVersion 补齐四段 Windows 文件版本号', () => {
  assert.equal(normalizeViVersion('1.1.0'), '1.1.0.0');
  assert.equal(normalizeViVersion('v1.2.3 (abcd1234)'), '1.2.3.0');
  assert.equal(normalizeViVersion('2.4.6.8'), '2.4.6.8');
  assert.throws(() => normalizeViVersion('invalid'), /版本号格式无效/);
});

test('buildMakensisArgs 使用 UTF8 编码并包含完整通道宏', () => {
  const meta = resolveChannelMeta('production', { productName: '工作台候选', identifier: 'com.test' });
  const args = buildMakensisArgs({
    scriptPath: 'C:\\repo\\workbench.nsi',
    sourceDir: 'C:\\stage\\工作台',
    outFile: 'C:\\out\\setup.exe',
    iconPath: 'C:\\repo\\app-icon.ico',
    version: '1.1.0',
    channelMeta: meta,
  });
  assert.equal(args[0], '-INPUTCHARSET');
  assert.equal(args[1], 'UTF8');
  assert.ok(args.includes('-DAPP_NAME=工作台'));
  assert.ok(args.includes('-DAPP_CHANNEL=production'));
  assert.ok(args.includes('-DAPP_VI_VERSION=1.1.0.0'));
  assert.ok(args.includes('-DINSTALL_DIR_NAME=ContentWorkbench'));
  assert.equal(args.at(-1), 'C:\\repo\\workbench.nsi');
});

test('buildWindowsInstaller 校验目录结构并产出 SHA-256 与回执', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'workbench-win-installer-test-'));
  try {
    const stageDir = path.join(tmp, '工作台');
    await mkdir(path.join(stageDir, 'resources'), { recursive: true });
    await writeFile(path.join(stageDir, 'workbench-desktop.exe'), Buffer.from('MZfake-pe'));
    await writeFile(
      path.join(stageDir, 'resources/candidate.json'),
      JSON.stringify({
        version: 'v1.1.0 (12345678)',
        target: 'win32-x64',
        channel: 'production',
        codex: '0.169.1',
        frontend: 'react',
      }),
    );

    const outExe = path.join(tmp, 'dist/ContentWorkbench-1.1.0-win32-x64-setup.exe');
    const receiptPath = path.join(tmp, 'dist/installer-receipt.json');
    let capturedArgs = null;

    const receipt = await buildWindowsInstaller(
      {
        source: stageDir,
        out: outExe,
        receipt: receiptPath,
        makensis: 'fake-makensis',
      },
      {
        execFileSync: (_bin, args) => {
          capturedArgs = args;
          const outArg = args.find(a => a.startsWith('-DOUT_FILE='));
          assert.ok(outArg);
          const targetFile = outArg.slice('-DOUT_FILE='.length);
          return import('node:fs').then ? undefined : undefined;
        },
      },
    ).catch(() => null);
    assert.equal(receipt, null);

    // 同步模拟 makensis 写入真实文件
    const fsSync = await import('node:fs');
    const okReceipt = await buildWindowsInstaller(
      {
        source: stageDir,
        out: outExe,
        receipt: receiptPath,
        makensis: 'fake-makensis',
      },
      {
        execFileSync: (_bin, args) => {
          capturedArgs = args;
          const outArg = args.find(a => a.startsWith('-DOUT_FILE='));
          const targetFile = outArg.slice('-DOUT_FILE='.length);
          fsSync.writeFileSync(targetFile, Buffer.from('NSIS-INSTALLER-PAYLOAD'));
        },
      },
    );

    assert.equal(okReceipt.channel, 'production');
    assert.equal(okReceipt.appName, '工作台');
    assert.equal(okReceipt.bytes, Buffer.byteLength('NSIS-INSTALLER-PAYLOAD'));
    assert.match(okReceipt.sha256, /^[a-f0-9]{64}$/);
    assert.ok(capturedArgs.includes('-DAPP_CHANNEL=production'));

    const savedReceipt = JSON.parse(await readFile(receiptPath, 'utf8'));
    assert.equal(savedReceipt.sha256, okReceipt.sha256);

    // 通道不一致时必须拒绝
    await assert.rejects(
      () => buildWindowsInstaller(
        { source: stageDir, channel: 'candidate', makensis: 'fake-makensis' },
        { execFileSync: () => {} },
      ),
      /通道.*不一致/,
    );
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
