import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { WINDOWS_SAFE_IO, windowsSafeIO } from './windows-safe-io.js';
import { KnowledgeLibrary } from './knowledge-library.js';
import { KnowledgeReaderStore } from './knowledge-reader-store.js';
import { KnowledgePageEditor } from './knowledge-page-editor.js';
import { KnowledgeCurrentCapture } from './knowledge-current-capture.js';
import { KnowledgeCurrentReader } from './knowledge-current-reader.js';
import { KnowledgeCompositeSaveService } from './knowledge-composite-save.js';
import { KnowledgeMaintenanceMover, maintenanceReplace } from './knowledge-maintenance-io.js';
import { OperationsFeedbackService } from './operations-feedback.js';

const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const windows = process.platform === 'win32';
const python = () => {
  const executable = process.env.WORKBENCH_TEST_PYTHON;
  assert.ok(executable && path.isAbsolute(executable), 'Windows CI 必须通过 WORKBENCH_TEST_PYTHON 指定绝对路径 Python');
  return executable;
};
async function fixture() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'workbench-windows-io-')));
  const parent = path.join(root, '资料'), destination = path.join(root, '归档');
  await fs.mkdir(parent); await fs.mkdir(destination);
  const target = path.join(parent, '页.md'); await fs.writeFile(target, '原文\r\n');
  const [r, p, d, t] = await Promise.all([fs.stat(root), fs.stat(parent), fs.stat(destination), fs.stat(target)]);
  return { root, parent, destination, target, input: { root, rootIdentity: [r.dev, r.ino], parent, parentIdentity: [p.dev, p.ino], name: '页.md', identity: [t.dev, t.ino], before: sha('原文\r\n') }, destinationIdentity: [d.dev, d.ino] };
}

test('Windows helper Python 语法有效；非 Windows 明确拒绝执行', { skip: windows }, async () => {
  const check = spawnSync('/usr/bin/python3', ['-I', '-B', '-c', "import sys; compile(sys.stdin.read(),'windows-safe-io','exec')"], { input: WINDOWS_SAFE_IO, encoding: 'utf8' });
  assert.equal(check.status, 0, check.stderr);
  const f = await fixture();
  await assert.rejects(windowsSafeIO('/usr/bin/python3', { ...f.input, operation: 'replace', content: Buffer.from('新文').toString('base64') }), /windows_required/);
  assert.equal(await fs.readFile(f.target, 'utf8'), '原文\r\n');
});

test('Windows 真机：原子更新、原始摘要和硬链接拒绝、独立读回', { skip: !windows }, async () => {
  const f = await fixture();
  await assert.rejects(windowsSafeIO(python(), { ...f.input, operation: 'replace', before: sha('错误版本'), content: Buffer.from('新文').toString('base64') }), /source_changed/);
  assert.equal(await fs.readFile(f.target, 'utf8'), '原文\r\n');
  await fs.link(f.target, path.join(f.parent, '硬链接.md'));
  await assert.rejects(windowsSafeIO(python(), { ...f.input, operation: 'read' }), /independent_file/);
  const g = await fixture(); const output = Buffer.from('新文\r\n完整结尾');
  await windowsSafeIO(python(), { ...g.input, operation: 'replace', content: output.toString('base64') });
  assert.deepEqual(await fs.readFile(g.target), output);
  const read = await windowsSafeIO(python(), { ...g.input, identity: undefined, operation: 'read' });
  assert.deepEqual(Buffer.from(String(read.content), 'base64'), output);
});

test('Windows 真机：目录 junction、父目录身份变化与库外目标拒绝', { skip: !windows }, async () => {
  const f = await fixture(), alias = path.join(f.root, 'junction');
  await fs.symlink(f.parent, alias, 'junction');
  await assert.rejects(windowsSafeIO(python(), { ...f.input, parent: alias, operation: 'read' }), /reparse/);
  await assert.rejects(windowsSafeIO(python(), { ...f.input, parentIdentity: [0, 0], operation: 'read' }), /parent_changed/);
  const outside = await fixture();
  await assert.rejects(windowsSafeIO(python(), { ...outside.input, root: f.root, rootIdentity: f.input.rootIdentity, operation: 'read' }), /outside_root/);
});

test('Windows 真机：归档持有父目录和源文件句柄，竞争目标不覆盖，成功保留文件身份', { skip: !windows }, async () => {
  const f = await fixture(); let started = false;
  const input = { ...f.input, operation: 'move', destinationParent: f.destination, destinationParentIdentity: f.destinationIdentity, destinationName: '归档.md' };
  await assert.rejects(windowsSafeIO(python(), input, { validated: async () => {
    await assert.rejects(fs.rename(f.parent, f.parent + '-swapped'));
    await assert.rejects(fs.rename(f.target, f.target + '-swapped'));
    await fs.writeFile(path.join(f.destination, '归档.md'), '其他人的目标');
  }, started: () => { started = true; } }));
  assert.equal(started, true); assert.equal(await fs.readFile(f.target, 'utf8'), '原文\r\n');
  assert.equal(await fs.readFile(path.join(f.destination, '归档.md'), 'utf8'), '其他人的目标');
  const g = await fixture();
  await windowsSafeIO(python(), { ...g.input, operation: 'move', destinationParent: g.destination, destinationParentIdentity: g.destinationIdentity, destinationName: '归档.md' }, { validated: async () => {} });
  await assert.rejects(fs.stat(g.target), { code: 'ENOENT' });
  const stat = await fs.stat(path.join(g.destination, '归档.md'));
  assert.deepEqual([stat.dev, stat.ino], g.input.identity);
});

test('Windows 真机：反馈版本并发拒绝，附件排他创建和摘要核对', { skip: !windows }, async () => {
  const f = await fixture();
  await windowsSafeIO(python(), { operation: 'feedback', parent: f.root, action: 'write', expected: null, content: '{"version":1}' });
  const result = await windowsSafeIO(python(), { operation: 'feedback', parent: f.root, action: 'read' });
  assert.equal(result.content, '{"version":1}');
  await assert.rejects(windowsSafeIO(python(), { operation: 'feedback', parent: f.root, action: 'write', expected: null, content: '{}' }), /记录已被另一处更新/);
  const copy = { operation: 'copy', root: f.root, rootIdentity: f.input.rootIdentity, parent: f.destination, parentIdentity: f.destinationIdentity, name: '附件.md', sourceRoot: f.root, sourceRootIdentity: f.input.rootIdentity, sourceParent: f.parent, sourceParentIdentity: f.input.parentIdentity, sourceName: f.input.name, identity: f.input.identity, before: f.input.before };
  await windowsSafeIO(python(), copy);
  assert.equal(await fs.readFile(path.join(f.destination, '附件.md'), 'utf8'), '原文\r\n');
  await assert.rejects(windowsSafeIO(python(), copy));
  assert.equal(await fs.readFile(f.target, 'utf8'), '原文\r\n');
});

test('Windows 真机：知识库阅读、草稿正文保存、当前区原流程计算、维护更新和归档完整路由', { skip: !windows }, async () => {
  const f = await fixture(), app = path.join(f.root, 'app'); await fs.mkdir(app);
  const original = '# 页\r\n<!-- sync:start section="current" -->\r\n旧状态\r\n<!-- sync:end -->\r\n普通正文'; await fs.writeFile(f.target, original);
  const library = new KnowledgeLibrary(app, python());
  const registered = await library.register({ root: f.root, allowedDirectories: ['资料', '归档'], enabled: true, readonly: true }); const connection = registered.connection!;
  const reader = new KnowledgeReaderStore(library, app), editor = new KnowledgePageEditor(library, reader, app, python());
  const doc = await reader.snapshot('资料/页.md');
  await reader.mutate({ path: doc.document.path, expectedDocumentId: doc.state.documentId, expectedLibraryId: doc.state.libraryId, expectedRevision: doc.state.revision, action: 'draft', value: { content: original.replace('普通正文', '新正文'), baseSha256: doc.document.sha256 } });
  const preview = await editor.preview({ path: doc.document.path, expectedDocumentId: doc.state.documentId, expectedLibraryId: doc.state.libraryId, expectedSourceSha256: doc.document.sha256 });
  await editor.confirm({ previewId: preview.previewId, expectedPreviewHash: preview.previewHash, confirmed: true });
  assert.equal(await fs.readFile(f.target, 'utf8'), original.replace('普通正文', '新正文'));
  const capture = new KnowledgeCurrentCapture(app, path.resolve('resources/echo-runtime-sources'), [python()]);
  const live = await library.snapshotAppendTarget('资料/页.md', connection);
  const current = await capture.previewZone(live.bytes, '新状态', '页.md', 'current');
  await capture.confirm(current, live.parent, () => library.assertConnection(connection), live.parentIdentity);
  assert.equal(await fs.readFile(f.target, 'utf8'), original.replace('普通正文', '新正文').replace('旧状态', '新状态'));
  const currentReader = new KnowledgeCurrentReader(library, app, path.resolve('resources/echo-runtime-sources'), [python()]);
  const currentRead = await currentReader.read({ path: '资料/页.md' }, connection); assert.equal(currentRead.status, 'ok'); assert.equal(currentRead.content.trim(), '新状态');
  const mixed = await reader.snapshot('资料/页.md');
  const mixedContent = mixed.document.content.replace('新状态', '组合新状态').replace('新正文', '组合新正文');
  await reader.mutate({ path: mixed.document.path, expectedDocumentId: mixed.state.documentId, expectedLibraryId: mixed.state.libraryId, expectedRevision: mixed.state.revision, action: 'draft', value: { content: mixedContent, baseSha256: mixed.document.sha256 } });
  const composite = new KnowledgeCompositeSaveService(library, reader, editor, capture, app);
  const mixedPreview = await composite.prepare({ path: mixed.document.path, expectedDocumentId: mixed.state.documentId, expectedLibraryId: mixed.state.libraryId, expectedSourceSha256: mixed.document.sha256 });
  const mixedSaved = await composite.confirm({ previewId: mixedPreview.previewId, expectedPreviewHash: mixedPreview.previewHash, confirmed: true });
  assert.equal(mixedSaved.status, 'saved'); assert.equal(await fs.readFile(f.target, 'utf8'), mixedContent);
  const beforeMaintenance = await library.snapshotAppendTarget('资料/页.md', connection);
  await maintenanceReplace(library, connection, beforeMaintenance, Buffer.from(beforeMaintenance.content + '\r\n维护追加'), () => library.assertConnection(connection), () => {});
  const source = await library.snapshotAppendTarget('资料/页.md', connection), target = await library.validateCreateTarget('归档/页.md', connection);
  await new KnowledgeMaintenanceMover([python()]).move(library, connection, source, target, async () => { await library.assertConnection(connection); const live = await library.snapshotAppendTarget(source.path, connection); assert.deepEqual(live.bytes, source.bytes); }, () => {});
  assert.deepEqual(await fs.readFile(target.target), source.bytes); await assert.rejects(fs.stat(source.target), { code: 'ENOENT' });
  const feedback = new OperationsFeedbackService({ projectPath: async () => f.root, storagePython: python() });
  const account = await feedback.addAccount('project', { platform: 'xhs', name: '测试账号', platformAccountId: 'win-test' });
  assert.equal(account.platformAccountId, 'win-test');
});
