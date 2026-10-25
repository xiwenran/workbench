import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { KnowledgeLibrary } from './knowledge-library.js';
import { KnowledgeReaderStore } from './knowledge-reader-store.js';
import { KnowledgeSaveService } from './knowledge-save-service.js';
import { EchoPipelineReviewService, type PipelineReviewResult } from './echo-pipeline-review.js';

const hash = (v: string) => createHash('sha256').update(v).digest('hex');
const source = { threadId: 'real-thread', turnId: 'real-turn', itemId: 'real-item' };
async function fixture() {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'pipeline-review-'))), vault = path.join(base, 'vault'), app = path.join(base, 'app'), project = path.join(base, 'project');
  await fs.mkdir(path.join(vault, '选题库'), { recursive: true }); await fs.mkdir(path.join(vault, '分享/草稿'), { recursive: true }); await fs.mkdir(project);
  const library = new KnowledgeLibrary(app); await library.register({ root: vault, allowedDirectories: ['选题库', '分享'], enabled: true, readonly: true });
  const connection = (await library.status()).connection!, reader = new KnowledgeReaderStore(library, app);
  let result: PipelineReviewResult = { command: 'content-draft', writes: false, libraryId: connection.id, authorizationRevision: connection.authorizationRevision, activationNonce: connection.activationNonce, sources: [], generatedDocuments: [{ kind: 'content-draft', markdown: '---\nobsidian_layer: topic\nstatus: drafting\n---\n\n# 实际文稿\n正文。\n', suggestedRelativePath: '分享/草稿/实际文稿.md', layer: 'topic', onlyCreate: true }] };
  const create = () => new EchoPipelineReviewService(app, library, reader, async given => { assert.deepEqual(given, source); return { projectId: 'project', projectPath: project, result }; });
  return { base, vault, app, project, library, reader, create, result: () => result, set: (next: Partial<PipelineReviewResult>) => { result = { ...result, ...next }; } };
}
test('选题只载入真实阅读草稿，原库字节不变；有现存草稿拒绝覆盖', async () => {
  const f = await fixture(), before = '---\nobsidian_layer: topic\nstatus: candidate\ntitle: 选题\n---\n\n# 正文保持\n', after = before.replace('status: candidate', 'status: selected');
  await fs.writeFile(path.join(f.vault, '选题库/页.md'), before);
  f.set({ command: 'topic-flow', generatedDocuments: [], sources: [{ path: '选题库/页.md', sha256: hash(before), bytes: Buffer.byteLength(before) }], transition: { path: '选题库/页.md', old_status: 'candidate', new_status: 'selected', applied: false, sourceSha256: hash(before), afterContent: after } });
  const service = f.create(), review = await service.prepare(source), handoff = await service.materialize(review.id);
  assert.equal(handoff.kind, 'topic'); assert.equal((await f.reader.snapshot('选题库/页.md')).state.draft?.content, after); assert.equal(await fs.readFile(path.join(f.vault, '选题库/页.md'), 'utf8'), before);
  await assert.rejects(f.reader.stagePipelineDraft('选题库/页.md', hash(before), after, (await f.library.status()).connection!), /已有工作台草稿/);
  assert.deepEqual(await f.create().materialize(review.id), handoff);
});
test('项目稿件真实保存后经原保存服务新建并读回；普通入口越层与换操作都被宿主拒绝', async () => {
  const f = await fixture(), service = f.create(), review = await service.prepare(source), handoff = await service.materialize(review.id);
  if (handoff.kind === 'topic') assert.fail('expected knowledge'); assert.equal(handoff.kind, 'knowledge');
  const file = path.join(f.project, 'content/items', `${handoff.contentId}.md`); assert.equal(await fs.readFile(file, 'utf8'), f.result().generatedDocuments![0]!.markdown);
  const saver = new KnowledgeSaveService(f.library, async () => ({ path: f.project }), Date.now, undefined, undefined, input => service.assertSaveTarget(input.projectId, input.contentId, input.targetPath, input.operation));
  const input = { projectId: 'project', contentId: handoff.contentId, targetPath: '分享/草稿/实际文稿.md', operation: 'create_only' as const };
  await assert.rejects(saver.preview({ ...input, targetPath: '分享/越层.md' }), /原命令新建/);
  await assert.rejects(service.assertSaveTarget('project', handoff.contentId, input.targetPath, 'append'), /原命令新建/);
  const preview = await saver.preview(input), saved = await saver.confirm({ previewId: preview.previewId, expectedPreviewHash: preview.previewHash, confirmed: true });
  assert.equal(saved.status, 'saved'); assert.equal(await fs.readFile(path.join(f.vault, input.targetPath), 'utf8'), saved.content);
});
test('项目成品保留来源清单；持久票据防重复，未知状态与撤权拒绝；发布日期缺失拒绝', async () => {
  const f = await fixture(); f.set({ command: 'usage-artifacts', generatedDocuments: [{ kind: 'usage', markdown: '# 可用案例\n实际案例。', layer: 'project', suggestedRelativePath: 'usage.md', onlyCreate: true }, { kind: 'manifest', markdown: '{"sources":[]}', layer: 'project', suggestedRelativePath: 'manifest.json', onlyCreate: true }] });
  const service = f.create(), review = await service.prepare(source), first = await service.materialize(review.id), second = await f.create().materialize(review.id); assert.deepEqual(first, second);
  if (first.kind === 'topic') assert.fail('expected artifact'); assert.equal(first.kind, 'artifact');
  assert.match(await fs.readFile(path.join(f.project, 'content/items', `${first.contentId}.md`), 'utf8'), /documentSha256/);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(f.project, 'content/pipeline-results', review.id, 'manifest.json'), 'utf8')), { sources: [] });
  assert.equal(await fs.readFile(path.join(f.project, 'content/pipeline-results', review.id, 'usage.md'), 'utf8'), '# 可用案例\n实际案例。');
  assert.equal((await fs.readdir(path.join(f.project, 'content/items'))).length, 2);
  const receipt = path.join(f.app, 'echo-pipeline-review', `${review.id}.json`), stored = JSON.parse(await fs.readFile(receipt, 'utf8')); stored.review.state = 'saving'; await fs.writeFile(receipt, JSON.stringify(stored));
  await assert.rejects(f.create().materialize(review.id), /尚未核实/);
  f.set({ command: 'publish-backfill', generatedDocuments: [{ kind: 'published', markdown: '---\npublished_at: ""\nurl: ""\n---\n正文', layer: 'published', suggestedRelativePath: '分享/已发布/记录.md', onlyCreate: true }] });
  await assert.rejects(f.create().prepare(source), /发布日期或网址/);
  await f.library.remove(); await assert.rejects(f.create().prepare(source), /授权已变化/);
});
