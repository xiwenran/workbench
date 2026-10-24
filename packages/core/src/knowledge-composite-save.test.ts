import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { KnowledgeLibrary } from './knowledge-library.js';
import { KnowledgeReaderStore } from './knowledge-reader-store.js';
import { KnowledgePageEditor } from './knowledge-page-editor.js';
import { KnowledgeCurrentCapture } from './knowledge-current-capture.js';
import { KnowledgeCompositeSaveService } from './knowledge-composite-save.js';
import { leaseKnowledgeTargets, reserveKnowledgeTargets } from './knowledge-target-lock.js';

async function fixture() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'composite-save-')));
  const vault = path.join(root, 'vault'), app = path.join(root, 'app'); await fs.mkdir(path.join(vault, '允许'), { recursive: true });
  const original = '# 页面\n<!-- sync:start section="current" -->\n旧状态\n<!-- sync:end -->\n旧正文\n<!-- sync:start section="mapped" -->\n映射正文\n<!-- sync:end -->\n';
  const content = original.replace('旧状态', '新状态').replace('旧正文', '新正文');
  const target = path.join(vault, '允许/页.md'); await fs.writeFile(target, original);
  const library = new KnowledgeLibrary(app); await library.register({ root: vault, allowedDirectories: ['允许'], enabled: true, readonly: true });
  const reader = new KnowledgeReaderStore(library, app), editor = new KnowledgePageEditor(library, reader, app, '/usr/bin/python3');
  const capture = new KnowledgeCurrentCapture(app, path.join(os.homedir(), 'Echo'));
  const snapshot = await reader.snapshot('允许/页.md'); const { document, state } = snapshot;
  await reader.mutate({ path: document.path, expectedDocumentId: state.documentId, expectedLibraryId: state.libraryId, expectedRevision: state.revision, action: 'draft', value: { content, baseSha256: document.sha256 } });
  const input = { path: document.path, expectedSourceSha256: document.sha256, expectedDocumentId: state.documentId, expectedLibraryId: state.libraryId };
  const service = () => new KnowledgeCompositeSaveService(library, reader, editor, capture, app);
  return { root, app, library, reader, editor, capture, service, input, target, original, content };
}
const confirmation = (p: { previewId: string; previewHash: string }) => ({ previewId: p.previewId, expectedPreviewHash: p.previewHash, confirmed: true });

test('同页混合保存一次确认，版本序列、备份及私有可重入锁', async () => {
  const f = await fixture(); const service = f.service(); const preview = await service.prepare(f.input);
  assert.equal(preview.steps.length, 2); assert.equal(preview.expectedVersions.length, 3); assert.equal(preview.content, f.content);
  assert.equal(await fs.readFile(f.target, 'utf8'), f.original);
  assert.equal(await fs.readFile(preview.backupPath, 'utf8'), f.original);
  const saved = await service.confirm(confirmation(preview)); assert.equal(saved.status, 'saved'); assert.deepEqual(saved.steps.map(s => s.status), ['saved', 'saved']);
  assert.equal(await fs.readFile(f.target, 'utf8'), f.content); assert.equal((await f.reader.snapshot(f.input.path)).state.draft, undefined);
  const lock = leaseKnowledgeTargets(['/target']); assert.ok(lock); assert.equal(reserveKnowledgeTargets(['/target']), null); assert.ok(reserveKnowledgeTargets(['/target'], lock.lease)); lock.release(); assert.equal(reserveKnowledgeTargets(['/target'], lock.lease), null);
});

test('第二步失败后重开只续当前区，保留全文草稿，不重复普通正文写入', async () => {
  const f = await fixture(); const first = f.service(); const preview = await first.prepare(f.input);
  const real = f.capture.confirm.bind(f.capture); let currentCalls = 0; let ordinaryCalls = 0;
  const ordinary = f.editor.confirmComposite.bind(f.editor); f.editor.confirmComposite = async (...args) => { ordinaryCalls++; return ordinary(...args); };
  f.capture.confirm = async (...args) => { currentCalls++; if (currentCalls === 1) throw new Error('第二步故障'); return real(...args); };
  const partial = await first.confirm(confirmation(preview)); assert.equal(partial.status, 'partial'); assert.deepEqual(partial.steps.map(s => s.status), ['saved', 'failed']);
  assert.equal((await f.reader.snapshot(f.input.path)).state.draft?.content, f.content);
  const reopened = f.service(); assert.equal((await reopened.status(preview.previewId)).status, 'partial');
  const pending = await reopened.pending({ path: f.input.path, expectedDocumentId: f.input.expectedDocumentId, expectedLibraryId: f.input.expectedLibraryId });
  assert.equal(pending?.previewId, preview.previewId);
  assert.equal((await reopened.prepare(f.input)).previewId, preview.previewId);
  const done = await reopened.confirm(confirmation(preview)); assert.equal(done.status, 'saved'); assert.equal(ordinaryCalls, 1); assert.equal(currentCalls, 2);
  assert.equal((await reopened.confirm(confirmation(preview))).status, 'saved'); assert.equal(currentCalls, 2);
});

test('第二步已写但响应丢失只认领读回，不重写；相同请求并发仅执行一次', async () => {
  const f = await fixture(); const service = f.service(); const preview = await service.prepare(f.input);
  const real = f.capture.confirm.bind(f.capture); let calls = 0;
  f.capture.confirm = async (...args) => { calls++; await real(...args); throw new Error('写后响应丢失'); };
  const [a,b] = await Promise.all([service.confirm(confirmation(preview)), service.confirm(confirmation(preview))]);
  assert.equal(a.status, 'saved'); assert.equal(b.status, 'saved'); assert.equal(calls, 1);
  assert.equal((await f.service().confirm(confirmation(preview))).status, 'saved'); assert.equal(calls, 1);
});

test('部分成功后外部改动拒绝续写；生成映射区和草稿版本变化均受保护', async () => {
  const f = await fixture(); const service = f.service(); const preview = await service.prepare(f.input);
  f.capture.confirm = async () => { throw new Error('第二步故障'); };
  assert.equal((await service.confirm(confirmation(preview))).status, 'partial');
  await fs.appendFile(f.target, '外部正文');
  const result = await f.service().confirm(confirmation(preview)); assert.equal(result.status, 'source_changed'); assert.equal(result.steps[0]?.status, 'saved'); assert.match(await fs.readFile(f.target, 'utf8'), /外部正文$/);
  const second = await fixture(); const snapshot = await second.reader.snapshot(second.input.path);
  await second.reader.mutate({ path: second.input.path, expectedDocumentId: snapshot.state.documentId, expectedLibraryId: snapshot.state.libraryId, expectedRevision: snapshot.state.revision, action: 'draft', value: { content: second.content.replace('映射正文', '绕过映射'), baseSha256: second.input.expectedSourceSha256 } });
  await assert.rejects(second.service().prepare(second.input), /同步生成区/);
});

test('围栏中的 current 示例作为普通正文；真实 current 保留协议路径', async () => {
  const f = await fixture(); const original = '```md\n<!-- sync:start section="current" -->\n示例\n<!-- sync:end -->\n```\n' + f.original;
  await fs.writeFile(f.target, original); const snapshot = await f.reader.snapshot(f.input.path);
  const content = original.replace('旧状态', '新状态').replace('旧正文', '新正文').replace('示例', '普通示例');
  await f.reader.mutate({ path: f.input.path, expectedDocumentId: snapshot.state.documentId, expectedLibraryId: snapshot.state.libraryId, expectedRevision: snapshot.state.revision, action: 'draft', value: { content, baseSha256: snapshot.document.sha256 } });
  const service = f.service(); const p = await service.prepare({ ...f.input, expectedSourceSha256: snapshot.document.sha256 });
  assert.equal((await service.confirm(confirmation(p))).status, 'saved'); assert.equal(await fs.readFile(f.target, 'utf8'), content);
});

test('预览响应丢失可按页重找；相同内容重新保存的草稿版本使旧确认失败', async () => {
  const f = await fixture(); const service = f.service(); const p = await service.prepare(f.input);
  const pending = await f.service().pending({ path: f.input.path, expectedDocumentId: f.input.expectedDocumentId, expectedLibraryId: f.input.expectedLibraryId });
  assert.equal(pending?.previewId, p.previewId);
  const snapshot = await f.reader.snapshot(f.input.path);
  await f.reader.mutate({ path: f.input.path, expectedDocumentId: snapshot.state.documentId, expectedLibraryId: snapshot.state.libraryId, expectedRevision: snapshot.state.revision, action: 'draft', value: { content: f.content, baseSha256: f.input.expectedSourceSha256 } });
  const failed = await service.confirm(confirmation(p)); assert.equal(failed.status, 'partial'); assert.equal(failed.steps[0]?.status, 'failed'); assert.equal(await fs.readFile(f.target, 'utf8'), f.original);
});

test('相同字节的外部换文件仍使初始预览失效', async () => {
  const f = await fixture(); const service = f.service(); const p = await service.prepare(f.input);
  const replacement = path.join(f.root, 'replacement.md'); await fs.writeFile(replacement, f.original); await fs.rename(replacement, f.target);
  const result = await f.service().confirm(confirmation(p)); assert.equal(result.status, 'source_changed'); assert.equal(await fs.readFile(f.target, 'utf8'), f.original);
});

async function switchAwayAndBack(f: Awaited<ReturnType<typeof fixture>>) {
  const a = (await f.library.status()).connection!.id!;
  const bRoot = path.join(f.root, 'vault-b'); await fs.mkdir(path.join(bRoot, '允许'), { recursive: true });
  const b = await f.library.registerLibrary({ root: bRoot, allowedDirectories: ['允许'], enabled: true, readonly: true }, true);
  assert.notEqual(b.connection!.id, a); await f.library.activateLibrary(a);
}
const pendingInput = (f: Awaited<ReturnType<typeof fixture>>) => ({ path: f.input.path, expectedDocumentId: f.input.expectedDocumentId, expectedLibraryId: f.input.expectedLibraryId });

test('A→B→A 后未执行预览失效，pending不阻塞，新预览绑定新代际且旧确认失效', async () => {
  const f = await fixture(); const old = await f.service().prepare(f.input); await switchAwayAndBack(f);
  assert.equal(await f.service().pending(pendingInput(f)), null);
  const next = await f.service().prepare(f.input); assert.notEqual(next.previewId, old.previewId); assert.notEqual(next.previewHash, old.previewHash);
  await assert.rejects(f.service().confirm(confirmation(old)), /替代/);
  assert.equal(await fs.readFile(f.target, 'utf8'), f.original);
  assert.equal((await f.service().confirm(confirmation(next))).status, 'saved');
});

test('A→B→A 后部分成功只重新预览未完成current，新确认不重放已保存正文', async () => {
  const f = await fixture(); const old = await f.service().prepare(f.input);
  const ordinary = f.editor.confirmComposite.bind(f.editor); let writes = 0;
  f.editor.confirmComposite = async (...args) => { writes++; return ordinary(...args); };
  const real = f.capture.confirm.bind(f.capture); f.capture.confirm = async () => { throw new Error('第二步失败'); };
  assert.equal((await f.service().confirm(confirmation(old))).status, 'partial'); await switchAwayAndBack(f);
  assert.equal((await f.service().pending(pendingInput(f)))?.status, 'source_changed');
  const current = await f.reader.snapshot(f.input.path);
  const next = await f.service().prepare({ ...f.input, expectedSourceSha256: current.document.sha256 });
  assert.notEqual(next.previewId, old.previewId); assert.deepEqual(next.steps.map(s => s.type), ['current']); assert.equal(next.recovery?.completedSteps, 1);
  assert.equal(await fs.readFile(f.target, 'utf8'), f.original.replace('旧正文', '新正文'));
  f.capture.confirm = real; assert.equal((await f.service().confirm(confirmation(next))).status, 'saved'); assert.equal(writes, 1);
});

test('source_changed关闭旧预览后，以live全文重新预览保留外部区外追加，旧base修正版草稿仍可明确确认', async () => {
  const f = await fixture(); const old = await f.service().prepare(f.input);
  const real = f.capture.confirm.bind(f.capture); f.capture.confirm = async () => { throw new Error('第二步失败'); };
  assert.equal((await f.service().confirm(confirmation(old))).status, 'partial');
  await fs.appendFile(f.target, '外部追加\n'); assert.equal((await f.service().status(old.previewId)).status, 'source_changed');
  const current = await f.reader.snapshot(f.input.path);
  await f.reader.mutate({ path: f.input.path, expectedDocumentId: current.state.documentId, expectedLibraryId: current.state.libraryId, expectedRevision: current.state.revision, action: 'draft', value: { content: f.content + '外部追加\n', baseSha256: f.input.expectedSourceSha256 } });
  const before = await fs.readFile(f.target, 'utf8');
  const next = await f.service().prepare({ ...f.input, expectedSourceSha256: current.document.sha256 });
  assert.equal(next.originalContent, before); assert.equal(next.content, f.content + '外部追加\n'); assert.deepEqual(next.steps.map(s => s.type), ['current']);
  assert.equal(await fs.readFile(f.target, 'utf8'), before);
  f.capture.confirm = real; assert.equal((await f.service().confirm(confirmation(next))).status, 'saved'); assert.equal(await fs.readFile(f.target, 'utf8'), f.content + '外部追加\n');
});

test('外部同current区冲突及同字节换文件不可重新绑定，根与授权变化继续拒绝', async () => {
  for (const replacement of [false, true]) {
    const f = await fixture(); const old = await f.service().prepare(f.input); f.capture.confirm = async () => { throw new Error('第二步失败'); };
    assert.equal((await f.service().confirm(confirmation(old))).status, 'partial');
    const live = await fs.readFile(f.target, 'utf8');
    if (replacement) { const nextFile = path.join(f.root, 'replaced.md'); await fs.writeFile(nextFile, live); await fs.rename(nextFile, f.target); }
    else await fs.writeFile(f.target, live.replace('旧状态', '外部当前区修改'));
    const current = await f.reader.snapshot(f.input.path);
    await assert.rejects(f.service().prepare({ ...f.input, expectedSourceSha256: current.document.sha256 }), replacement ? /身份已更换/ : /当前信息区已被外部修改/);
  }
  const f = await fixture(); await f.service().prepare(f.input);
  await f.library.register({ root: path.dirname(path.dirname(f.target)), allowedDirectories: ['允许'], enabled: true, readonly: true });
  await assert.rejects(f.service().prepare(f.input), /页面身份已变|根目录或授权已变化/);
});

test('手动合并current冲突后明确终止旧链，仅备份与标账本，新预览不再捞祖先', async () => {
  const f = await fixture(); const old = await f.service().prepare(f.input);
  const real = f.capture.confirm.bind(f.capture); f.capture.confirm = async () => { throw new Error('第二步失败'); };
  assert.equal((await f.service().confirm(confirmation(old))).status, 'partial');
  await switchAwayAndBack(f); const mid = await f.reader.snapshot(f.input.path);
  const descendant = await f.service().prepare({ ...f.input, expectedSourceSha256: mid.document.sha256 });
  assert.equal((await f.service().confirm(confirmation(descendant))).status, 'partial');
  await fs.writeFile(f.target, (await fs.readFile(f.target, 'utf8')).replace('旧状态', '外部当前区'));
  const live = await f.reader.snapshot(f.input.path); const merged = live.document.content.replace('外部当前区', '人工合并的当前区');
  await f.reader.mutate({ path: f.input.path, expectedDocumentId: live.state.documentId, expectedLibraryId: live.state.libraryId, expectedRevision: live.state.revision, action: 'draft', value: { content: merged, baseSha256: live.document.sha256 } });
  await assert.rejects(f.service().prepare({ ...f.input, expectedSourceSha256: live.document.sha256 }), /当前信息区已被外部修改/);
  const before = await fs.readFile(f.target, 'utf8'); const draftBefore = (await f.reader.snapshot(f.input.path)).state.draft;
  await assert.rejects(f.service().abandon({ ...confirmation(descendant), confirmed: false }), /明确确认/);
  const result = await f.service().abandon(confirmation(descendant)); assert.equal(result.status, 'abandoned'); assert.equal(result.draftNeedsRebase, false);
  assert.deepEqual(new Set(result.abandonedPreviewIds), new Set([old.previewId, descendant.previewId]));
  assert.equal(await fs.readFile(f.target, 'utf8'), before); assert.deepEqual((await f.reader.snapshot(f.input.path)).state.draft, draftBefore);
  const backup = JSON.parse(await fs.readFile(result.draftBackupPath, 'utf8')); assert.deepEqual(backup.current.state.draft, draftBefore);
  assert.equal(await f.service().pending(pendingInput(f)), null); assert.equal((await f.service().status(old.previewId)).status, 'abandoned');
  await assert.rejects(f.service().confirm(confirmation(descendant)), /明确终止/);
  const next = await f.service().prepare({ ...f.input, expectedSourceSha256: live.document.sha256 }); assert.notEqual(next.previewId, descendant.previewId); assert.equal(next.content, merged);
  f.capture.confirm = real; assert.equal((await f.service().confirm(confirmation(next))).status, 'saved'); assert.equal(await fs.readFile(f.target, 'utf8'), merged);
  const oldStatus = await f.service().status(old.previewId); assert.equal(oldStatus.steps[0]?.status, 'saved');
});

test('终止旧base草稿只返回原文草稿对照，备份不丢，需显式重建后才可新预览', async () => {
  const f = await fixture(); const old = await f.service().prepare(f.input); f.capture.confirm = async () => { throw new Error('第二步失败'); };
  assert.equal((await f.service().confirm(confirmation(old))).status, 'partial');
  await fs.appendFile(f.target, '外部新增\n'); const before = await f.reader.snapshot(f.input.path);
  const result = await f.service().abandon(confirmation(old)); assert.equal(result.draftNeedsRebase, true);
  assert.equal(result.current.document.content, before.document.content); assert.equal(result.current.state.draft?.content, f.content);
  assert.deepEqual((await f.reader.snapshot(f.input.path)).state.draft, before.state.draft);
  const repeat = await f.service().abandon(confirmation(old)); assert.equal(repeat.draftBackupPath, result.draftBackupPath);
  await assert.rejects(f.service().prepare({ ...f.input, expectedSourceSha256: before.document.sha256 }), /原文已更新或草稿未保存/);
  const current = await f.reader.snapshot(f.input.path);
  await f.reader.mutate({ path: f.input.path, expectedDocumentId: current.state.documentId, expectedLibraryId: current.state.libraryId, expectedRevision: current.state.revision, action: 'draft', value: { content: current.document.content.replace('旧状态', '用户重新建立的当前区'), baseSha256: current.document.sha256 } });
  const next = await f.service().prepare({ ...f.input, expectedSourceSha256: current.document.sha256 }); assert.equal(next.content.includes('外部新增'), true);
});
