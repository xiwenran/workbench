import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { prepareDesktopProfile, applyDesktopProfile, desktopBuildChannel, desktopIdentity, desktopServiceEnvironment } from '../src/desktop-profile.js';

async function fixture() {
  const parent = path.resolve('.tmp/daily-isolation-20261025/isolation');
  await fs.mkdir(parent, { recursive: true });
  const root = await fs.realpath(await fs.mkdtemp(path.join(parent, 'profile-')));
  return { isPackaged: false, home: root, systemAppData: path.join(root, 'system'), documents: path.join(root, 'documents'), platform: 'darwin' };
}

test('源码固定开发身份；打包身份来自包内通道，缺失或非法值拒绝', async () => {
  const input = await fixture();
  const dev = await prepareDesktopProfile({ ...input, buildInfo: { channel: 'production' } });
  assert.equal(dev.channel, 'development');
  assert.equal(dev.name, '工作台开发');
  const candidate = await prepareDesktopProfile({ ...input, isPackaged: true, buildInfo: { channel: 'candidate' } });
  const production = await prepareDesktopProfile({ ...input, isPackaged: true, buildInfo: { channel: 'production' } });
  assert.equal(production.appData, path.join(input.home, '.config/content-workbench'));
  assert.equal(production.projectsRoot, path.join(input.documents, '内容工作台'));
  assert.equal(production.userData, path.join(input.systemAppData, '工作台'));
  for (const key of ['userData', 'sessionData', 'appData', 'codexHome', 'projectsRoot', 'serviceHome'] as const) {
    assert.notEqual(dev[key], production[key]);
    assert.notEqual(candidate[key], production[key]);
    assert.notEqual(candidate[key], dev[key]);
  }
  for (const channel of [undefined, 'development', 'other']) await assert.rejects(prepareDesktopProfile({ ...input, isPackaged: true, buildInfo: { channel } }), /固定通道/);
  const calls: unknown[] = [];
  applyDesktopProfile({ setName: value => calls.push(['name', value]), setPath: (key, value) => calls.push([key, value]), setAppUserModelId: value => calls.push(['id', value]) }, dev);
  assert.deepEqual(calls, [['name', dev.name], ['userData', dev.userData], ['sessionData', dev.sessionData], ['id', dev.appId]]);
  const inherited = { HOME: '/fixture/daily', APPDATA: '/fixture/daily/AppData', GH_TOKEN: 'fixture-secret', LARK_CONFIG: '/fixture/daily/lark', CONTENT_WORKBENCH_CODEX_HOME: '/fixture/daily/codex', PATH: '/usr/bin', LANG: 'zh_CN.UTF-8', SystemRoot: 'C:\\Windows' };
  const environment = desktopServiceEnvironment(candidate, inherited);
  assert.equal(environment.HOME, candidate.serviceHome);
  assert.equal(environment.XDG_CONFIG_HOME, path.join(candidate.serviceHome, '.config'));
  assert.equal(environment.APPDATA, path.join(candidate.serviceHome, 'AppData/Roaming'));
  assert.equal(environment.PATH, inherited.PATH);
  assert.equal(environment.SystemRoot, inherited.SystemRoot);
  assert.equal(environment.GH_TOKEN, undefined);
  assert.equal(environment.LARK_CONFIG, undefined);
  assert.equal(environment.CONTENT_WORKBENCH_CODEX_HOME, undefined);
  assert.deepEqual(desktopServiceEnvironment(production, inherited), inherited);
});

test('候选拒绝正式目录别名、祖先目录和链接，验证失败不创建隔离子目录', async () => {
  const input = await fixture();
  const formal = path.join(input.home, '.config/content-workbench');
  await fs.mkdir(formal, { recursive: true });
  const candidate = path.join(input.systemAppData, '工作台候选');
  await fs.mkdir(input.systemAppData);
  await fs.symlink(formal, candidate);
  await assert.rejects(prepareDesktopProfile({ ...input, isPackaged: true, buildInfo: { channel: 'candidate' } }), /重叠|别名/);
  await assert.rejects(fs.access(path.join(formal, 'appData')), { code: 'ENOENT' });
  const other = await fixture();
  const checkInput = { ...other, isPackaged: true, buildInfo: { channel: 'candidate', protection: 'phase1' } };
  await assert.rejects(prepareDesktopProfile({ ...checkInput, protectionCheckRoot: other.home }), /重叠/);
  await assert.rejects(prepareDesktopProfile({ ...checkInput, protectionCheckRoot: '/' }), /绝对路径/);
  const safe = path.join(other.home, 'check');
  await fs.mkdir(safe);
  await fs.symlink(path.join(other.home, 'alias-target'), path.join(safe, 'appData'));
  await fs.mkdir(path.join(other.home, 'alias-target'));
  await assert.rejects(prepareDesktopProfile({ ...checkInput, protectionCheckRoot: safe }), /别名/);
  await assert.rejects(fs.access(path.join(safe, 'userData')), { code: 'ENOENT' });
});

test('已有保护检查根可继续使用独立目录，正式包拒绝检查根覆盖', async () => {
  const input = await fixture();
  const checkRoot = path.join(input.home, 'runtime-check');
  const profile = await prepareDesktopProfile({ ...input, isPackaged: true, buildInfo: { channel: 'candidate', protection: 'phase1', runId: 'test' }, protectionCheckRoot: checkRoot });
  assert.equal(profile.codexHome, path.join(checkRoot, 'appData/codex'));
  assert.equal(profile.projectsRoot, path.join(checkRoot, 'projects'));
  await assert.rejects(prepareDesktopProfile({ ...input, isPackaged: true, buildInfo: { channel: 'production' }, protectionCheckRoot: checkRoot }), /保护候选包/);
});

test('构建通道须明确 CLI 选择，候选是默认值，名称与标识分开', () => {
  assert.deepEqual(desktopBuildChannel(['--protected', '--run-id=fixture']), { channel: 'candidate', argv: ['--protected', '--run-id=fixture'] });
  assert.deepEqual(desktopBuildChannel(['darwin', '--channel=production']), { channel: 'production', argv: ['darwin'] });
  for (const args of [['--channel=development'], ['--channel=production', '--channel=candidate']]) assert.throws(() => desktopBuildChannel(args));
  assert.equal(desktopIdentity('production').appId, 'com.xili.contentworkbench');
  assert.equal(desktopIdentity('candidate').appId, 'com.xili.contentworkbench.candidate');
});
