import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import JSZip from 'jszip';
import { createHash } from 'node:crypto';
import { desktopBuildMode } from './protection-config.mjs';
import { validateLightPackageProtection } from './package-desktop.mjs';
import { archiveRuntimeComponent, inventoryResources, packageRuntimeComponents, copyCatalogBase, componentMounts, baseResourcePaths, runtimeComponentBindings, verifyWindowsEchoSources, verifyWindowsVideoSources, verifyLightResources, digestBytes, readComponentCatalog } from './package-runtime-components.mjs';

const qa = path.resolve('.tmp/light-share-20261027/build/qa');
async function fixture() { await fs.mkdir(qa, { recursive: true }); return fs.mkdtemp(path.join(qa, 'fixture-')); }
async function write(root, name, bytes = 'fixture', mode = 0o644) { const file = path.join(root, name); await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, bytes, { mode }); }
const sourceCommit = 'a'.repeat(40);
test('旧 Mac 目录可继续读取，新目录可登记独立采集组件',async()=>{
 const root=await fixture(),mounts=componentMounts('darwin-arm64');
 const components=Object.entries(mounts).filter(([id])=>!['windows-git','social-research'].includes(id)).map(([id,paths])=>({id,label:id,version:'test',requires:[],mounts:paths,archive:{url:'https://components.example.test/'+id+'.zip',sha256:'a'.repeat(64),bytes:1},manifestSha256:'b'.repeat(64),...(id==='codex'?{bindings:{executable:paths[0]+'/entry'}}:id==='echo-runtime'?{bindings:{python:paths[0]+'/python',source:paths[0]+'/source'}}:id==='rongjing'?{bindings:{executable:paths[0]+'/worker'}}:{})}));
 const catalog={schemaVersion:1,target:'darwin-arm64',release:'test',sourceCommit,baseFiles:{},components};
 const file=path.join(root,'catalog.json');await fs.writeFile(file,JSON.stringify(catalog));
 assert.equal((await readComponentCatalog(file)).catalog.components.length,5);
 catalog.components.push({id:'social-research',label:'内容雷达采集',version:'test',requires:[],mounts:mounts['social-research'],archive:{url:'https://components.example.test/social.zip',sha256:'a'.repeat(64),bytes:1},manifestSha256:'b'.repeat(64)});
 await fs.writeFile(file,JSON.stringify(catalog));assert.equal((await readComponentCatalog(file)).catalog.components.length,6);
});
async function bindingFixture(resources, target) {
  const python = target === 'win32-x64' ? 'python/python.exe' : 'python/bin/python3';
  const executable = target === 'win32-x64' ? 'bin/codex.exe' : 'bin/codex';
  await write(resources, `echo/runtime/${target}/manifest.json`, JSON.stringify({ platform: target, python, source: 'source', files: { [python]: {}, 'source/entry.py': {} } }));
  await write(resources, `echo/runtime/${target}/${python}`, 'interpreter', 0o755);
  await write(resources, `echo/runtime/${target}/source/entry.py`);
  await write(resources, 'vendor/codex/manifest.json', JSON.stringify({ targets: { [target]: { executable, files: { [executable]: 'fixture' } } } }));
  await write(resources, `vendor/codex/${target}/${executable}`, 'codex', 0o755);
  await write(resources, `rongjing/${target}/tuyan-rongjing-worker${target === 'win32-x64' ? '.exe' : ''}`, 'worker', 0o755);
  if (target === 'win32-x64') await write(resources, 'git-runtime/win32-x64/usr/bin/bash.exe', 'bash', 0o755);
}

test('轻量构建强制新run与目录输入，保留完整构建默认行为', () => {
  const root = path.resolve('.');
  assert.equal(desktopBuildMode(root, []).lightMode, false);
  assert.throws(() => desktopBuildMode(root, ['win32', 'x64', '--light']), /run-id/);
  assert.throws(() => desktopBuildMode(root, ['win32', 'x64', '--light', '--run-id=fixture']), /component-catalog/);
  assert.throws(() => desktopBuildMode(root, ['darwin', 'arm64', '--light', '--run-id=fixture', '--component-catalog=/tmp/catalog.json']), /--protected/);
  assert.throws(() => validateLightPackageProtection({ lightMode: true, platform: 'darwin', protectedMode: false }), /--protected/);
  assert.doesNotThrow(() => validateLightPackageProtection({ lightMode: true, platform: 'darwin', protectedMode: true }));
  assert.doesNotThrow(() => validateLightPackageProtection({ lightMode: true, platform: 'win32', protectedMode: false }));
  const mode = desktopBuildMode(root, ['win32', 'x64', '--light', '--run-id=fixture', '--component-catalog=/tmp/catalog.json', `--source-root=${root}/.tmp/protection/fixture/work/source`, `--source-commit=${sourceCommit}`]);
  assert.equal(mode.lightMode, true); assert.equal(mode.protectedMode, false); assert.equal(mode.isolatedMode, true);
  assert.equal(mode.componentCatalog, '/tmp/catalog.json');
});

test('流式组件ZIP保留权限、framework相对链接及精确manifest', async () => {
  const root = await fixture(), resources = path.join(root, 'resources'); await fs.mkdir(resources);
  const bytes = Buffer.alloc(2 * 1024 * 1024, 97);
  await write(resources, 'rongjing/darwin-arm64/framework/Versions/3/Python', bytes, 0o755);
  await fs.symlink('Versions/3/Python', path.join(resources, 'rongjing/darwin-arm64/framework/Python'));
  const archive = path.join(root, 'component.zip');
  const result = await archiveRuntimeComponent({ resourceRoot: resources, mounts: ['rongjing/darwin-arm64'], id: 'rongjing', target: 'darwin-arm64', sourceCommit, archive });
  const zip = await JSZip.loadAsync(await fs.readFile(archive));
  const manifest = await zip.file('component-manifest.json').async('nodebuffer');
  assert.equal(digestBytes(manifest), result.manifestSha256);
  assert.equal(zip.file('rongjing/darwin-arm64/framework/Python').unixPermissions & 0o170000, 0o120000);
  assert.equal(zip.file('rongjing/darwin-arm64/framework/Versions/3/Python').unixPermissions & 0o777, 0o755);
  assert.equal(digestBytes(await zip.file('rongjing/darwin-arm64/framework/Versions/3/Python').async('nodebuffer')), createHash('sha256').update(bytes).digest('hex'));
  await assert.rejects(archiveRuntimeComponent({ resourceRoot: resources, mounts: ['rongjing/darwin-arm64'], id: 'rongjing', target: 'darwin-arm64', sourceCommit, archive }), /EEXIST/);
});

test('跨组件链接、Windows链接与穿越mount均拒绝', async () => {
  const root = await fixture(); await write(root, 'one/file'); await write(root, 'two/file');
  await fs.symlink('../two/file', path.join(root, 'one/escape'));
  await assert.rejects(inventoryResources(root, ['one'], 'darwin-arm64'), /范围/);
  await fs.symlink('file', path.join(root, 'two/link'));
  await assert.rejects(inventoryResources(root, ['two'], 'win32-x64'), /组件文件/);
  await assert.rejects(inventoryResources(root, ['../escape'], 'darwin-arm64'), /组件文件/);
});

test('Windows六组件目录、轻包基文件和编译摘要一致；篡改、缺能力和混包拒绝', async () => {
  const root = await fixture(), resources = path.join(root, 'resources'); await fs.mkdir(resources);
  const definitions = componentMounts('win32-x64');
  for (const mounts of Object.values(definitions)) for (const mount of mounts) await write(resources, `${mount}/fixture`, 'component', 0o755);
  for (const relative of baseResourcePaths) await write(resources, relative.includes('.') || /\/(?:LICENSE|NOTICE)$/.test(relative) ? relative : `${relative}/fixture`, 'static');
  await bindingFixture(resources, 'win32-x64');
  const output = path.join(root, 'catalog');
  const packaged = await packageRuntimeComponents({ resourceRoot: resources, output, target: 'win32-x64', sourceCommit, release: 'fixture', urls: Object.fromEntries(Object.keys(definitions).map(id => [id, `https://components.invalid/${id}.zip`])) });
  const { catalog } = await readComponentCatalog(packaged.catalogFile);
  assert.equal(catalog.components.length, 6); assert.deepEqual(catalog.components.find(c => c.id === 'video').requires, ['echo-runtime']);
  assert.deepEqual(Object.fromEntries(catalog.components.map(c => [c.id, c.label])), { codex: 'AI 引擎', 'echo-runtime': '任务规则与知识库', 'windows-git': 'Windows 执行工具', rongjing: '图文合成', video: '视频制作', 'computer-use': '电脑操作' });
  assert.equal(Object.keys(catalog.baseFiles).length, baseResourcePaths.length);
  assert.deepEqual(catalog.components.find(c => c.id === 'echo-runtime').bindings, { python: 'echo/runtime/win32-x64/python/python.exe', source: 'echo/runtime/win32-x64/source' });
  assert.deepEqual(catalog.components.find(c => c.id === 'rongjing').bindings, { executable: 'rongjing/win32-x64/tuyan-rongjing-worker.exe' });
  assert.deepEqual(catalog.components.find(c => c.id === 'windows-git').bindings, { bash: 'git-runtime/win32-x64/usr/bin/bash.exe' });
  assert.deepEqual(catalog.components.find(c => c.id === 'codex').bindings, { executable: 'vendor/codex/win32-x64/bin/codex.exe' });
  const light = path.join(root, 'light');
  const anchor = await copyCatalogBase({ catalogFile: packaged.catalogFile, destination: light, target: 'win32-x64' });
  assert.equal(anchor.sourceCommit, sourceCommit);
  const info = { distributionMode: 'light', codexTarget: 'win32-x64', sourceCommit: 'b'.repeat(40), channel: 'candidate', runtimeComponents: { ...anchor, channel: 'candidate' } };
  await verifyLightResources(light, info);
  await assert.rejects(verifyLightResources(light, { ...info, runtimeComponents: { ...info.runtimeComponents, sourceCommit: 'c'.repeat(40) } }), /源码提交/);
  await assert.rejects(verifyLightResources(light, { ...info, runtimeComponents: { ...info.runtimeComponents, sourceCommit: undefined } }), /可信锚/);
  await assert.rejects(verifyLightResources(light, { ...info, runtimeComponents: { ...info.runtimeComponents, catalogSha256: '0'.repeat(64) } }), /摘要/);
  await assert.rejects(readComponentCatalog(packaged.catalogFile, { target: 'darwin-arm64' }), /平台/);
  const incomplete = path.join(root, 'incomplete.json'); await fs.writeFile(incomplete, JSON.stringify({ ...catalog, components: [] }));
  await assert.rejects(readComponentCatalog(incomplete), /全部/);
  await write(light, 'vendor/codex/win32-x64/extra', 'unknown');
  await assert.rejects(verifyLightResources(light, info), /闭包/);
  await fs.writeFile(path.join(output, 'base/vendor/codex/NOTICE'), 'tampered');
  await assert.rejects(copyCatalogBase({ catalogFile: packaged.catalogFile, destination: path.join(root, 'bad'), target: 'win32-x64' }), /摘要/);
  await write(resources, 'computer-use/darwin-arm64/leftover', 'other target');
  await assert.rejects(packageRuntimeComponents({ resourceRoot: resources, output: path.join(root, 'other-target'), target: 'win32-x64', sourceCommit, release: 'fixture', urls: Object.fromEntries(Object.keys(definitions).map(id => [id, `https://components.invalid/${id}.zip`])) }), /未声明/);
});

test('Mac绑定从实际manifest读取，缺失入口立即失败', async () => {
  const root = await fixture(); await bindingFixture(root, 'darwin-arm64');
  assert.deepEqual(await runtimeComponentBindings(root, 'darwin-arm64'), {
    codex: { executable: 'vendor/codex/darwin-arm64/bin/codex' },
    'echo-runtime': { python: 'echo/runtime/darwin-arm64/python/bin/python3', source: 'echo/runtime/darwin-arm64/source' },
    rongjing: { executable: 'rongjing/darwin-arm64/tuyan-rongjing-worker' },
  });
  await fs.rename(path.join(root, 'rongjing/darwin-arm64/tuyan-rongjing-worker'), path.join(root, 'rongjing/darwin-arm64/missing-worker'));
  await assert.rejects(runtimeComponentBindings(root, 'darwin-arm64'), { code: 'ENOENT' });
});

test('Windows Echo构建校验在Mac读取无Unix执行位PE，仍拒绝摘要漂移与额外文件', async () => {
  const root = await fixture(), mount = 'echo/runtime/win32-x64';
  const python = Buffer.from('PE fixture'), source = Buffer.from('source fixture');
  await write(root, `${mount}/python/python.exe`, python, 0o644);
  await write(root, `${mount}/source/entry.py`, source);
  const manifest = { schemaVersion: 1, platform: 'win32-x64', version: 'fixture', python: 'python/python.exe', source: 'source', capabilities: ['knowledge-current'], files: { 'python/python.exe': { sha256: digestBytes(python) }, 'source/entry.py': { sha256: digestBytes(source) } } };
  const bytes = Buffer.from(JSON.stringify(manifest)); await write(root, `${mount}/manifest.json`, bytes);
  const expected = digestBytes(bytes);
  assert.equal(await verifyWindowsEchoSources(root, expected), expected);
  await assert.rejects(verifyWindowsEchoSources(root, '0'.repeat(64)), /已核验版本/);
  await fs.writeFile(path.join(root, mount, 'source/entry.py'), 'tampered');
  await assert.rejects(verifyWindowsEchoSources(root, expected), /内容校验/);
  await fs.writeFile(path.join(root, mount, 'source/entry.py'), source);
  await write(root, `${mount}/extra.py`, 'extra');
  await assert.rejects(verifyWindowsEchoSources(root, expected), /实际文件/);
});

test('Windows视频构建校验拒绝目标错配和固定lock摘要漂移', async () => {
  const root = await fixture();
  await write(root, 'video/runtime-manifest.json', JSON.stringify({ version: 1, target: 'darwin-arm64', available: true, files: {} }));
  await assert.rejects(verifyWindowsVideoSources(root), /固定依赖/);
  await fs.writeFile(path.join(root, 'video/runtime-manifest.json'), JSON.stringify({ version: 1, target: 'win32-x64', available: true, lockSha256: '0'.repeat(64), files: {} }));
  await assert.rejects(verifyWindowsVideoSources(root), /固定依赖/);
});
