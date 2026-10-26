import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { WINDOWS_SAFE_IO, windowsSafeIO, windowsStat, storageLstat, storageIdentityPair, sameStorageIdentity } from './windows-safe-io.js';
import { KnowledgeLibrary } from './knowledge-library.js';
import { KnowledgeReaderStore } from './knowledge-reader-store.js';
import { KnowledgePageEditor } from './knowledge-page-editor.js';
import { KnowledgeCurrentCapture } from './knowledge-current-capture.js';
import { KnowledgeCurrentReader } from './knowledge-current-reader.js';
import { KnowledgeCompositeSaveService } from './knowledge-composite-save.js';
import { KnowledgeMaintenanceMover, maintenanceReplace } from './knowledge-maintenance-io.js';
import { OperationsFeedbackService } from './operations-feedback.js';
import { KnowledgeSaveService } from './knowledge-save-service.js';
import { writeInboxMark } from './knowledge-inbox-mark.js';
import { KnowledgeIntakeService } from './knowledge-intake-service.js';
import { KnowledgeIngestService } from './knowledge-ingest-service.js';
import type { KnowledgeIntakeProvider } from './knowledge-intake-types.js';
import type { KnowledgeIngestProvider } from './knowledge-ingest-types.js';
import type { KnowledgeWorkflowRules } from './knowledge-workflow-rules.js';
import { saveProjectTextContent, readProjectKnowledgeIntake, writeProjectKnowledgeIntake, readProjectKnowledgeIngest, writeProjectKnowledgeIngest } from './project-content-store.js';
import { randomUUID } from 'node:crypto';
import { EchoPipelineReviewService } from './echo-pipeline-review.js';
import { renameSync, writeFileSync } from 'node:fs';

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
  const [r, p, d, t] = await Promise.all([storageLstat(root), storageLstat(parent), storageLstat(destination), storageLstat(target)]);
  return { root, parent, destination, target, input: { root, rootIdentity: storageIdentityPair(r), parent, parentIdentity: storageIdentityPair(p), name: '页.md', identity: storageIdentityPair(t), before: sha('原文\r\n') }, destinationIdentity: storageIdentityPair(d) };
}

test('Windows 精确身份保留大于 2^53 的不同ID，兼容数字字段相同仍拒绝混同', async () => {
  const raw = await fs.lstat(path.resolve('package.json'), { bigint: true });
  const a = windowsStat({ ...raw, dev: 782947067n, ino: 9007199254740992n });
  const b = windowsStat({ ...raw, dev: 782947067n, ino: 9007199254740993n });
  assert.equal(a.ino, b.ino); assert.equal(a.isFile(), raw.isFile()); assert.equal(typeof a.size, 'number');
  assert.deepEqual(storageIdentityPair(a), ['782947067', '9007199254740992']);
  assert.deepEqual(storageIdentityPair(b), ['782947067', '9007199254740993']);
  assert.equal(sameStorageIdentity(a, b), false);
  assert.equal(sameStorageIdentity(a, JSON.parse(JSON.stringify(a))), true);
  assert.equal(sameStorageIdentity(a, { dev: a.dev, ino: a.ino }), false);
});

test('Windows helper Python 语法有效；非 Windows 明确拒绝执行', { skip: windows }, async () => {
  const check = spawnSync('/usr/bin/python3', ['-I', '-B', '-c', "import sys; compile(sys.stdin.read(),'windows-safe-io','exec')"], { input: WINDOWS_SAFE_IO, encoding: 'utf8' });
  assert.equal(check.status, 0, check.stderr);
  const f = await fixture();
  await assert.rejects(windowsSafeIO('/usr/bin/python3', { ...f.input, operation: 'replace', content: Buffer.from('新文').toString('base64') }), /windows_required/);
  assert.equal(await fs.readFile(f.target, 'utf8'), '原文\r\n');
});

test('Windows 身份域只读诊断：同目录 Node number/bigint、Python stat、Win32 64/128 位', { skip: !windows }, async t => {
  const f = await fixture(); const stat = await fs.stat(f.parent), exact = await fs.stat(f.parent, { bigint: true });
  const native = await windowsSafeIO(python(), { operation: 'identity_diagnostic', parent: f.parent });
  t.diagnostic(JSON.stringify({ nodeNumber: [stat.dev, stat.ino], nodeBigInt: [String(exact.dev), String(exact.ino)], ...native }));
  assert.deepEqual(native.win32Info, [String(exact.dev), String(exact.ino)]);
});

test('Windows 旧数字身份缓存需要重新登记，禁止从失精number反推新身份', { skip: !windows }, async () => {
  const f = await fixture(), app = path.join(f.root, 'app'), library = new KnowledgeLibrary(app, python());
  const selection = { root: f.root, allowedDirectories: ['资料'], enabled: true, readonly: true };
  await library.register(selection);
  const metadata = path.join(app, 'knowledge-library.json'); const cached = JSON.parse(await fs.readFile(metadata, 'utf8'));
  cached.libraries[0].rootIdentity = { dev: 782947067, ino: Number.MAX_SAFE_INTEGER + 1 };
  await fs.writeFile(metadata, JSON.stringify(cached));
  const stale = await library.status(); assert.equal(stale.health.ok, false); assert.equal(stale.health.code, 'WINDOWS_IDENTITY_REFRESH_REQUIRED');
  await assert.rejects(library.read('资料/页.md'), /重新选择/);
  const refreshed = await library.register(selection);
  assert.equal(refreshed.health.ok, true); assert.deepEqual(refreshed.connection?.rootIdentity?.win32, f.input.rootIdentity);
  assert.equal((await library.read('资料/页.md')).content, '原文\r\n');
});

test('Windows 阅读索引保留精确身份，旧数字文档拒绝后重新连接隔离原草稿', { skip: !windows }, async () => {
  const f = await fixture(), app = path.join(f.root, 'app'), library = new KnowledgeLibrary(app, python());
  const selection = { root: f.root, allowedDirectories: ['资料'], readonly: true, enabled: true };
  await library.register(selection); const reader = new KnowledgeReaderStore(library, app);
  const first = await reader.snapshot('资料/页.md');
  await reader.mutate({ path: first.document.path, expectedDocumentId: first.state.documentId, expectedLibraryId: first.state.libraryId, expectedRevision: first.state.revision, action: 'draft', value: { content: '保留的旧草稿', baseSha256: first.document.sha256 } });
  const indexFile = path.join(app, 'knowledge-reader/index.json'); const index = JSON.parse(await fs.readFile(indexFile, 'utf8'));
  assert.deepEqual(index.documents[0].win32, f.input.identity); assert.deepEqual(index.libraries[0].rootIdentity.win32, f.input.rootIdentity);
  delete index.documents[0].win32; await fs.writeFile(indexFile, JSON.stringify(index));
  const draftFile = path.join(app, 'knowledge-reader', first.state.documentId + '.json'), before = await fs.readFile(draftFile);
  await assert.rejects(reader.snapshot(first.document.path), /旧数字记录/);
  await library.remove(); await library.register(selection);
  const current = await reader.snapshot(first.document.path); assert.notEqual(current.state.libraryId, first.state.libraryId); assert.equal(current.state.draft, undefined);
  assert.deepEqual(await fs.readFile(draftFile), before);
});

test('Windows 项目草稿真实新建与完整追加、收件箱事务标记及恢复备份', { skip: !windows }, async () => {
  const f = await fixture(), app = path.join(f.root, 'app'), project = path.join(f.root, 'project'); await fs.mkdir(project);
  const library = new KnowledgeLibrary(app, python()); const registered = await library.register({ root: f.root, allowedDirectories: ['资料'], readonly: true, enabled: true }); const connection = registered.connection!;
  const item = await saveProjectTextContent(project, { title: '合成草稿', text: '# 新知识\n完整正文' });
  const saver = new KnowledgeSaveService(library, async () => ({ path: project }));
  const create = await saver.preview({ projectId: 'p', contentId: item.id, targetPath: '资料/新页.md', operation: 'create_only' });
  assert.equal((await saver.confirm({ previewId: create.previewId, expectedPreviewHash: create.previewHash, confirmed: true })).status, 'saved');
  assert.equal(await fs.readFile(path.join(f.parent, '新页.md'), 'utf8'), create.content);
  const append = await saver.preview({ projectId: 'p', contentId: item.id, targetPath: '资料/页.md', operation: 'append' });
  assert.equal((await saver.confirm({ previewId: append.previewId, expectedPreviewHash: append.previewHash, confirmed: true })).status, 'saved');
  assert.equal(await fs.readFile(f.target, 'utf8'), append.content);
  const original = await library.snapshotAppendTarget('资料/页.md', connection), content = original.content + '\r\n✅ 已处理\r\n', backup = path.join(original.parent, '.tuyan-inbox-' + randomUUID() + '.bak');
  const saved = await writeInboxMark(library, connection, original, content, backup, () => library.assertConnection(connection));
  assert.equal(saved.content, content); assert.deepEqual(await fs.readFile(backup), original.bytes);
});

test('Windows 分流沉淀状态精确绑定：旧记录、换对象与同对象新字节均拒绝覆盖', { skip: !windows }, async () => {
  const f = await fixture(), app = path.join(f.root, 'app'), project = path.join(f.root, 'project'); await fs.mkdir(project);
  const library = new KnowledgeLibrary(app, python()); await library.register({ root: f.root, allowedDirectories: ['资料'], readonly: true, enabled: true });
  const rules = { readIntakeRules: async () => ({ judgmentPrompt: '合成规则', sources: [] }), read: async () => ({ readable: true, sourcePath: 'fixture/rule', sha256: sha('rule'), bytes: 4 }), readCompanion: async () => ({ readable: true, sourcePath: 'fixture/companion', sha256: sha('companion'), bytes: 9 }) } as unknown as KnowledgeWorkflowRules;
  const intake = new KnowledgeIntakeService(library, rules, async () => ({ path: project }), {} as KnowledgeIntakeProvider);
  const run = await intake.snapshot({ projectId: 'p', sourceText: '合成参考资料完整正文', sourceUrl: null, intent: '整理资料', requestFeishuSuggestion: false, referencePaths: ['资料/页.md'] });
  const stored = await readProjectKnowledgeIntake(project, run.id); assert.ok(stored.projectIdentity.win32); assert.ok(stored.referenceIdentities['资料/页.md']!.root.win32);
  delete stored.projectIdentity.win32; await writeProjectKnowledgeIntake(project, run.id, stored, python());
  const metadata = path.join(project, 'content/items', run.id + '.json'), before = await fs.readFile(metadata);
  await assert.rejects(intake.get({ projectId: 'p', runId: run.id }), /旧数字记录/); assert.deepEqual(await fs.readFile(metadata), before);
  // Serialization happens after the writer has frozen the source ID and bytes.
  // Swap at this boundary: the later transaction must reject the new object.
  const exchanged = metadata + '.frozen', other = Buffer.from(JSON.stringify({ ...JSON.parse(before.toString('utf8')), external: '保留其他写者的新对象' }));
  const exchange = { ...stored, toJSON() { renameSync(metadata, exchanged); writeFileSync(metadata, other); return stored; } };
  await assert.rejects(writeProjectKnowledgeIntake(project, run.id, exchange, python()), /identity_changed/);
  assert.deepEqual(await fs.readFile(metadata), other); assert.deepEqual(await fs.readFile(exchanged), before);
  await assert.rejects(writeProjectKnowledgeIntake(project, run.id, stored), /运行资源不可用/);
  assert.deepEqual(await fs.readFile(metadata), other);
  const missingId = randomUUID(), missing = { ...stored, run: { ...stored.run, id: missingId }, context: { ...stored.context, binding: { ...stored.context.binding, runId: missingId } } };
  await assert.rejects(writeProjectKnowledgeIntake(project, missingId, missing, python()), /不可写入/);
  await assert.rejects(fs.stat(path.join(project, 'content/items', missingId + '.json')), { code: 'ENOENT' });
  await fs.writeFile(f.target, '- [x] 合成条目\n完整资料\n');
  const saver = new KnowledgeSaveService(library, async () => ({ path: project }));
  const ingest = new KnowledgeIngestService(library, saver, async () => ({ path: project }), {} as KnowledgeIngestProvider);
  const ingestion = await ingest.snapshot({ projectId: 'p', inboxPath: '资料/页.md', referencePaths: [] });
  const record = await readProjectKnowledgeIngest(project, ingestion.id); assert.ok(record.inboxIdentity.win32); assert.ok(record.inboxIdentity.parent.win32);
  delete record.inboxIdentity.win32; await writeProjectKnowledgeIngest(project, ingestion.id, record, python());
  const ingestionFile = path.join(project, 'content/items', ingestion.id + '.json'), prior = await fs.readFile(ingestionFile);
  await assert.rejects(ingest.get({ projectId: 'p', runId: ingestion.id }), /旧数字记录/); assert.deepEqual(await fs.readFile(ingestionFile), prior);
  // Preserve the file ID, but change bytes after the frozen read. The SHA gate
  // must reject this separate lost-update race without touching the new bytes.
  const edited = Buffer.from(JSON.stringify({ ...JSON.parse(prior.toString('utf8')), external: '保留同对象的新字节' }));
  const concurrent = { ...record, toJSON() { writeFileSync(ingestionFile, edited); return record; } };
  await assert.rejects(writeProjectKnowledgeIngest(project, ingestion.id, concurrent, python()), /source_changed/);
  assert.deepEqual(await fs.readFile(ingestionFile), edited);
});

test('Windows 管线审阅项目绑定持久化精确身份，旧数字票据在宿主保存前拒绝', { skip: !windows }, async () => {
  const f = await fixture(), app = path.join(f.root, 'app'), project = path.join(f.root, 'project'); await fs.mkdir(project);
  const library = new KnowledgeLibrary(app, python()); const registered = await library.register({ root: f.root, allowedDirectories: ['资料'], readonly: true, enabled: true }); const connection = registered.connection!;
  const service = new EchoPipelineReviewService(app, library, new KnowledgeReaderStore(library, app), async () => ({ projectId: 'p', projectPath: project, result: { command: 'draft', writes: false, libraryId: connection.id, authorizationRevision: connection.authorizationRevision, activationNonce: connection.activationNonce, generatedDocuments: [{ kind: 'draft', markdown: '# 合成文稿\n正文', suggestedRelativePath: '资料/合成文稿.md', layer: 'raw', onlyCreate: true }] } }));
  const review = await service.prepare({ threadId: 'fixture-thread', turnId: 'fixture-turn', itemId: 'fixture-item' });
  const file = path.join(app, 'echo-pipeline-review', review.id + '.json'), stored = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.deepEqual(stored.binding.projectIdentity.win32, storageIdentityPair(await storageLstat(project)));
  delete stored.binding.projectIdentity.win32; await fs.writeFile(file, JSON.stringify(stored));
  const before = await fs.readFile(file);
  await assert.rejects(service.assertSaveTarget('p', review.id, '资料/合成文稿.md', 'create_only'), /旧数字身份记录/);
  assert.deepEqual(await fs.readFile(file), before);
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
  const saved = await storageLstat(g.target); assert.deepEqual(storageIdentityPair(saved), g.input.identity);
  const read = await windowsSafeIO(python(), { ...g.input, identity: undefined, operation: 'read' });
  assert.deepEqual(Buffer.from(String(read.content), 'base64'), output);
  assert.deepEqual(read.identity, g.input.identity);
});

test('Windows 真机：事务关闭文件句柄后仍阻止原页改名交换，提交前仅可读旧完整内容', { skip: !windows }, async () => {
  const f = await fixture(), content = Buffer.from('完整新文\r\n长于原文的部分'); let checked = false;
  const result = await windowsSafeIO(python(), { ...f.input, operation: 'replace', content: content.toString('base64') }, { validated: async () => {
    checked = true;
    // This callback runs after the child CLOSED its file handle. Refusal must
    // come from the pending transaction, not a sharing flag or byte-range lock.
    await assert.rejects(fs.rename(f.target, f.target + '.exchanged'));
    await assert.rejects(fs.writeFile(f.target, '未经核对的替代对象'));
    assert.equal(await fs.readFile(f.target, 'utf8'), '原文\r\n');
  } });
  assert.equal(checked, true); assert.equal(result.durability, 'ntfs_transaction_commit');
  assert.deepEqual(await fs.readFile(f.target), content);
  await assert.rejects(fs.stat(f.target + '.exchanged'), { code: 'ENOENT' });
});

test('Windows 真机：新回执名由事务保留，外部同名创建被拒；更新回执不能交换源对象', { skip: !windows }, async () => {
  const f = await fixture(), target = path.join(f.parent, '回执.json');
  const input = { operation: 'durable_record', root: f.root, rootIdentity: f.input.rootIdentity, parent: f.parent, parentIdentity: f.input.parentIdentity, name: '回执.json', first: true, content: Buffer.from('{"阶段":"准备"}').toString('base64') };
  await windowsSafeIO(python(), input, { validated: async () => {
    await assert.rejects(fs.writeFile(target, '外部竞争对象', { flag: 'wx' }));
    assert.ok(!(await fs.readdir(f.parent)).includes('回执.json'));
  } });
  assert.equal(await fs.readFile(target, 'utf8'), '{"阶段":"准备"}');
  await assert.rejects(windowsSafeIO(python(), input));
  await windowsSafeIO(python(), { ...input, first: false, content: Buffer.from('{"阶段":"完成"}').toString('base64') }, { validated: async () => {
    await assert.rejects(fs.rename(target, target + '.exchanged'));
    await assert.rejects(fs.writeFile(target, '替代回执'));
    assert.equal(await fs.readFile(target, 'utf8'), '{"阶段":"准备"}');
  } });
  assert.equal(await fs.readFile(target, 'utf8'), '{"阶段":"完成"}');
});

test('Windows 真机：提交确认异常触发回滚，旧完整字节保留且新回执未出现', { skip: !windows }, async () => {
  const f = await fixture();
  await assert.rejects(windowsSafeIO(python(), { ...f.input, operation: 'replace', content: Buffer.from('尚未提交的新内容').toString('base64') }, { validated: async () => { throw new Error('测试中止提交'); } }), /测试中止提交/);
  assert.equal(await fs.readFile(f.target, 'utf8'), '原文\r\n');
  const target = path.join(f.parent, '中止回执.json');
  await assert.rejects(windowsSafeIO(python(), { operation: 'durable_record', parent: f.parent, parentIdentity: f.input.parentIdentity, name: path.basename(target), first: true, content: Buffer.from('{}').toString('base64') }, { validated: async () => { throw new Error('测试中止回执'); } }), /测试中止回执/);
  await assert.rejects(fs.stat(target), { code: 'ENOENT' });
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
  const stat = await storageLstat(path.join(g.destination, '归档.md'));
  assert.deepEqual(storageIdentityPair(stat), g.input.identity);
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
  assert.deepEqual(connection.rootIdentity?.win32, f.input.rootIdentity);
  assert.deepEqual((await new KnowledgeLibrary(app, python()).status()).connection?.rootIdentity?.win32, f.input.rootIdentity);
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
