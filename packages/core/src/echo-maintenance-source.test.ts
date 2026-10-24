import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EchoMaintenanceSource } from './echo-maintenance-source.js';
import type { EchoMatrixAudit } from './echo-matrix-audit.js';

async function fixture() {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'maintenance-source-')));
  const root = path.join(temp, 'source'), app = path.join(temp, 'app');
  await fs.mkdir(path.join(root, 'config'), { recursive: true }); await fs.mkdir(path.join(root, 'docs'));
  const before = '\uFEFF# 规则\r\n## 沟通\r\n原规则\r\n';
  for (const file of ['AGENTS.md', 'CLAUDE.md']) await fs.writeFile(path.join(root, 'config', file), before);
  await fs.writeFile(path.join(root, 'docs/obsidian-sync-map.yml'), 'fixture-map');
  const audit = async (seen: string): Promise<EchoMatrixAudit> => {
    assert.equal(seen, root);
    return { state: 'passed', checkedRules: 1, issues: [], sources: [], coverage: 'matrix-validation', routeConfig: { state: 'passed', approvedArticles: 1, mappings: 1, zones: 1, targetVerification: 'not_checked', issues: [], root: '/fixture/wiki', targets: [{ article: '规范/规则.md', zone: 'rules', sourceFile: 'config/AGENTS.md', section: '沟通' }] } };
  };
  return { temp, root, app, before, audit, service: new EchoMaintenanceSource(app, audit) };
}
test('默认未连接，显式登记只读固定文件，不修改来源', async () => {
  const f = await fixture(); assert.equal((await f.service.status()).configured, false);
  await assert.rejects(f.service.root(), { code: 'MAINTENANCE_NOT_CONFIGURED' });
  assert.equal((await f.service.setRoot({ root: f.root })).root, f.root);
  const context = await f.service.context({ sourceFile: 'config/AGENTS.md' }); assert.equal(context.content, f.before);
  await assert.rejects(f.service.context({ sourceFile: '.env' }), { code: 'MAINTENANCE_SOURCE_INVALID' });
  await f.service.disconnect(); assert.equal((await f.service.status()).configured, false);
  assert.equal(await fs.readFile(path.join(f.root, 'config/AGENTS.md'), 'utf8'), f.before);
});
test('精确候选持久恢复，真实来源应用后回验；映射变化不能误报可同步', async () => {
  const f = await fixture(); await f.service.setRoot({ root: f.root });
  const context = await f.service.context({ sourceFile: 'config/AGENTS.md' });
  const after = context.content.replace('原规则', '修改后的规则');
  const plan = await f.service.prepare({ sourceFile: context.sourceFile, expectedSourceSha256: context.sha256, proposedContent: after });
  assert.equal(plan.before.slice(0, plan.patch.start) + plan.patch.added + plan.before.slice(plan.patch.end), after);
  assert.equal(plan.targets.length, 1); assert.match(plan.handoffPrompt, /先给方案/);
  assert.equal(await fs.readFile(path.join(f.root, context.sourceFile), 'utf8'), f.before);
  const reopened = new EchoMaintenanceSource(f.app, f.audit);
  assert.equal((await reopened.reconcile({ planId: plan.id })).state, 'not_applied');
  // 模拟来源项目已完成：工作台服务本身从未写该文件。
  await fs.writeFile(path.join(f.root, context.sourceFile), after);
  assert.equal((await reopened.reconcile({ planId: plan.id })).state, 'ready_to_sync');
  await fs.appendFile(path.join(f.root, 'docs/obsidian-sync-map.yml'), 'changed');
  assert.equal((await reopened.reconcile({ planId: plan.id })).state, 'conflict');
});
test('过期来源、意外修改、断开、危险根和链接均拒绝', async () => {
  const f = await fixture(); await f.service.setRoot({ root: f.root });
  const c = await f.service.context({ sourceFile: 'config/CLAUDE.md' });
  await assert.rejects(f.service.prepare({ sourceFile: c.sourceFile, expectedSourceSha256: '0'.repeat(64), proposedContent: 'different' }), { code: 'MAINTENANCE_SOURCE_CHANGED' });
  const p = await f.service.prepare({ sourceFile: c.sourceFile, expectedSourceSha256: c.sha256, proposedContent: c.content + '新要求' });
  await fs.appendFile(path.join(f.root, c.sourceFile), '其它编辑'); assert.equal((await f.service.reconcile({ planId: p.id })).state, 'conflict');
  await f.service.disconnect(); await assert.rejects(f.service.reconcile({ planId: p.id }), { code: 'MAINTENANCE_NOT_CONFIGURED' });
  await assert.rejects(f.service.setRoot({ root: path.join(f.temp, '.credentials') }), { code: 'MAINTENANCE_ROOT_INVALID' });
  const link = path.join(f.temp, 'link'); await fs.symlink(f.root, link); await assert.rejects(f.service.setRoot({ root: link }), { code: 'MAINTENANCE_PATH_INVALID' });
});
