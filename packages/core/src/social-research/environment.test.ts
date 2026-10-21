import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { androidToolJavaArgs, archivePath, environmentTarget, extractEnvironmentArchive, ResearchEnvironmentManager } from './environment.js';

test('采集环境明确区分 Mac 芯片、Windows x64 与不支持平台', () => {
  assert.equal(environmentTarget('darwin', 'arm64').image, 'arm64-v8a');
  assert.equal(environmentTarget('darwin', 'x64').pythonTarget, 'x86_64-apple-darwin');
  assert.equal(environmentTarget('win32', 'x64').image, 'x86_64');
  assert.throws(() => environmentTarget('win32', 'arm64'), /暂不支持/);
  assert.throws(() => environmentTarget('linux', 'x64'), /暂不支持/);
});
test('Android 管理器沿用官方启动参数，路径作为独立参数而非 shell 指令', () => {
  const tools = path.join(os.tmpdir(), 'SDK & tools');
  const args = androidToolJavaArgs(tools, 'avdmanager', path.join(os.tmpdir(), '设备 data'));
  assert.ok(args.includes(`-Dcom.android.sdkmanager.toolsdir=${tools}`));
  assert.ok(args.includes(path.join(tools, 'lib/avdmanager-classpath.jar')));
  assert.equal(args[args.length - 1], 'com.android.sdklib.tool.AvdManagerCli');
  const sdk = androidToolJavaArgs(tools, 'sdkmanager', os.tmpdir());
  assert.equal(sdk[sdk.length - 1], 'com.android.sdklib.tool.sdkmanager.SdkManagerCli');
});
test('组件解压拒绝路径逃逸及 ZIP 链接，普通文件正确展开', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'research-env-'));
  for (const name of ['../outside', '/outside', 'C:\\outside', '..\\outside']) assert.throws(() => archivePath(root, name), /越界/);
  const z = new JSZip(); z.file('cmdline-tools/bin/tool', 'test', { unixPermissions: 0o755 });
  const file = path.join(root, 'tools.zip'); await fs.writeFile(file, await z.generateAsync({ type: 'nodebuffer', platform: 'UNIX' }));
  await extractEnvironmentArchive(file, path.join(root, 'unpack'), 'zip');
  assert.equal(await fs.readFile(path.join(root, 'unpack/cmdline-tools/bin/tool'), 'utf8'), 'test');
  const link = new JSZip(); link.file('escape', '../outside', { unixPermissions: 0o120777 });
  await fs.writeFile(file, await link.generateAsync({ type: 'nodebuffer', platform: 'UNIX' }));
  await assert.rejects(extractEnvironmentArchive(file, path.join(root, 'links'), 'zip'), /链接/);
});
test('首次安装必须确认许可，目录切换不覆盖其他文件，配置重载有效', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'research-manager-'));
  const data = path.join(root, 'data'); await fs.mkdir(data);
  const manager = new ResearchEnvironmentManager(data, root);
  await assert.rejects(manager.install(false), /许可/);
  const occupied = path.join(root, 'occupied'); await fs.mkdir(occupied); await fs.writeFile(path.join(occupied, 'keep'), 'user data');
  await assert.rejects(manager.select(occupied), /非空/);
  assert.equal(await fs.readFile(path.join(occupied, 'keep'), 'utf8'), 'user data');
  await assert.rejects(manager.select(occupied, true), /没有可识别/);
  const empty = path.join(root, 'empty'); await fs.mkdir(empty); await manager.select(empty);
  const reloaded = new ResearchEnvironmentManager(data, root); await reloaded.initialize();
  assert.equal(reloaded.root, await fs.realpath(empty)); assert.equal((await reloaded.status()).configured, false);
  manager.dispose(); reloaded.dispose();
});

test('安装重试复用已锁定组件，拒绝其他电脑的组件清单', async () => {
  const data = await fs.mkdtemp(path.join(os.tmpdir(), 'research-lock-'));
  const manager = new ResearchEnvironmentManager(data, data);
  await fs.mkdir(manager.root, { recursive: true }); let calls = 0;
  const resolve = async () => { calls++; return { name: 'python.tar.gz', url: 'https://dl.google.com/android/repository/test.tar.gz', size: 1, checksum: '0'.repeat(64), algorithm: 'sha256', format: 'tar' }; };
  const first = await (manager as any).component('python.tar.gz', resolve);
  assert.deepEqual(await (manager as any).component('python.tar.gz', resolve), first); assert.equal(calls, 1);
  const file = path.join(manager.root, 'component-lock.json'); const lock = JSON.parse(await fs.readFile(file, 'utf8')); lock.target = 'other-platform'; await fs.writeFile(file, JSON.stringify(lock));
  await assert.rejects((manager as any).component('python.tar.gz', resolve), /不匹配/);
  manager.dispose();
});

test('环境状态显示所选磁盘空间，不把工作台内置盘空间冒充目标磁盘', async t => {
  const data = await fs.mkdtemp(path.join(os.tmpdir(), 'research-space-'));
  const manager = new ResearchEnvironmentManager(data, data);
  t.mock.method(fs, 'statfs', async (file: string) => ({ bavail: file === manager.root ? 20 : 3, bsize: 1024 ** 3 }));
  assert.equal((await manager.status()).freeBytes, 20 * 1024 ** 3);
  manager.dispose();
});

test('安装日志进度可读，已登记与未完成环境重开后状态明确', async () => {
  const data = await fs.mkdtemp(path.join(os.tmpdir(), 'research-progress-'));
  const manager = new ResearchEnvironmentManager(data, data);
  await fs.mkdir(manager.root, { recursive: true });
  await fs.writeFile(path.join(manager.root, 'environment-owner.json'), '{}');
  assert.match((await manager.status()).progress.message, /未完成/);
  manager.progress = { status: 'running', message: '准备镜像' };
  await (manager as any).command(process.execPath, ['-e', 'process.stdout.write("[====] 37% Downloading")', 'com.android.sdklib.tool.sdkmanager.SdkManagerCli'], process.env);
  assert.equal(manager.progress.percent, 37);
  assert.match(await fs.readFile(path.join(manager.root, 'setup.log'), 'utf8'), /37%/);
  await fs.writeFile(path.join(manager.root, 'platform-runtimes.json'), '{}');
  manager.progress = { status: 'idle', message: '尚未开始安装' };
  assert.match((await manager.status()).progress.message, /已登记/);
  manager.dispose();
});
