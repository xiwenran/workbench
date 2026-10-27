import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, symlink, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PublishingAssistanceService } from './publishing-assistance.js';
import { IntegrationSettingsService, validateIntegrationSettings } from './integration-settings.js';
import { SettingsStore } from './settings-store.js';
import { allowedSettingsView, normalizeAssistedSettingsPatch, settingsAssistanceHash } from './settings-assistance-schema.js';

async function fixture() {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'assistance-'))), project = path.join(root, 'project'); await mkdir(project);
  const store = new SettingsStore({ appDataDir: path.join(root, 'settings') }); const settings = new IntegrationSettingsService(store);
  const calls: string[] = [];
  const service = new PublishingAssistanceService({ dataRoot: path.join(root, 'data'), projectRoot: async () => project,
    publishing: { view: async (projectId: string) => ({ version: 1, projectId, projectRoot: project, revision: 0, bindings: [], tasks: [], connection: { address: 'synthetic-secret-address', apiKeyConfigured: true, sessionOnly: true }, schedulerRunning: false, schedulerError: undefined, accountStates: [] }) },
    readSettings: async () => validateIntegrationSettings((await store.load()).integrations ?? {}),
    applySettings: async (...args) => { calls.push('apply'); return settings.applyAssisted(...args); }
  });
  return { root, project, store, settings, calls, service };
}
test('AI 建议与上下文不改真实设置，不包含凭据或控制字段', async () => {
  const { service, calls, store } = await fixture();
  const before = await store.load();
  await service.suggest('p', 'account', { name: '示例', channel: 'bitbrowser', accountId: 'a', connectionId: 'b' });
  await service.suggest('p', 'task', { title: '草稿' });
  await service.suggest('p', 'settings', { ai: { model: 'example' } }, 'rongjing');
  assert.deepEqual(await store.load(), before); assert.deepEqual(calls, []);
  const context = JSON.stringify(await service.context('p'));
  for (const key of ['apiKey', 'appSecret', 'appToken', 'capabilities', 'isMasterPublisher', 'synthetic-secret-address']) assert.equal(context.includes(key), false);
  const projected = allowedSettingsView('rongjing', { ai: { model: 'x', apiKey: 'secret' }, capabilities: { restore: true } });
  assert.deepEqual(projected, { ai: { model: 'x' } });
});
test('未知字段、授权字段、越界素材和无时区排期被拒绝', async () => {
  const { service, root, project } = await fixture();
  for (const [kind, value, target] of [
    ['task', { rightsConfirmed: true }], ['task', { review: {} }], ['account', { enabled: true }], ['account', { verifiedAt: 'today' }],
    ['settings', { schedule: { isMasterPublisher: true } }, 'zhifa'], ['settings', { ai: { apiKey: 'secret' } }, 'rongjing'],
    ['settings', { ai: { baseUrl: 'https://example.test/?token=secret' } }, 'rongjing'], ['task', { scheduledAt: '2026-10-27T10:00:00' }]
  ] as const) await assert.rejects(service.suggest('p', kind, value, target));
  const outside = path.join(root, 'outside.png'); await writeFile(outside, 'fixture');
  const linked = path.join(project, 'linked.png'); await symlink(outside, linked);
  await assert.rejects(service.suggest('p', 'task', { images: [outside] }));
  await assert.rejects(service.suggest('p', 'task', { images: [linked] }));
  await assert.rejects(service.suggest('../p', 'task', { title: 'x' }));
});
test('用户确认应用仅更新白名单字段；重复与旧设置建议被拒绝', async () => {
  const { service, settings, store } = await fixture();
  await settings.update('zhifa', { schedule: { isMasterPublisher: true } });
  const proposal = await service.suggest('p', 'settings', { ai: { model: 'new-model' } }, 'rongjing');
  await assert.rejects(service.applySettingsSuggestion('other', proposal.id, proposal.digest));
  await assert.rejects(service.applySettingsSuggestion('p', proposal.id, '0'.repeat(64)));
  await service.applySettingsSuggestion('p', proposal.id, proposal.digest);
  assert.equal((await service.list('p')).proposals[0]?.applied, true);
  assert.equal((await store.load()).integrations?.rongjing.ai.model, 'new-model');
  assert.equal((await store.load()).integrations?.zhifa.schedule.isMasterPublisher, true);
  await assert.rejects(service.applySettingsSuggestion('p', proposal.id, proposal.digest));
  const stale = await service.suggest('p', 'settings', { cache: { retentionDays: 60 } }, 'rongjing');
  await settings.update('rongjing', { ai: { model: 'changed' } });
  await assert.rejects(service.applySettingsSuggestion('p', stale.id, stale.digest), /已变化/);
});
test('损坏 JSON、篡改、数量上限与跨进程占用不被吞掉', async () => {
  const { service, root } = await fixture();
  const p = await service.suggest('p', 'task', { title: 'a' });
  const file = path.join(root, 'data', 'publishing-assistance', settingsAssistanceHash('p') + '.json');
  const original = await readFile(file, 'utf8');
  await writeFile(file, '{'); await assert.rejects(service.list('p'), /JSON/);
  await writeFile(file, original.replace('"title":"a"', '"title":"b"')); await assert.rejects(service.list('p'), /损坏/);
  await writeFile(file, original); await writeFile(file + '.lock', 'fixture'); await assert.rejects(service.suggest('p', 'task', { title: 'x' }), /占用/);
  // A separate project demonstrates the bounded proposal history without changing the occupied record.
  for (let i = 0; i < 20; i++) await service.suggest('q', 'task', { title: String(i) });
  await assert.rejects(service.suggest('q', 'task', { title: 'overflow' }), /上限/);
  assert.equal((await service.list('p')).proposals[0]?.id, p.id);
});
test('设置 schema 拒绝本机路径、秘密和递归未知字段', () => {
  const credentialUrl = new URL('https://example.test'); credentialUrl.username = 'fixture'; credentialUrl.password = 'fixture';
  for (const patch of [{ aiWriting: { apiBaseUrl: credentialUrl.href } }, { feishu: { tables: { xiaohongshu: { appToken: 'x' } } } }, { defaultMusic: { id: '/tmp/music', text: 'x' } }, { yixiaoer: { clientId: '/tmp/secret' } }]) assert.throws(() => normalizeAssistedSettingsPatch('zhifa', patch));
});

test('应用或忽略释放待处理名额，历史保留且忽略后不能应用', async () => {
  const { service } = await fixture();
  for (let i = 0; i < 20; i++) {
    const proposal = await service.suggest('p', 'settings', { ai: { model: 'model-' + i } }, 'rongjing');
    if (i % 2) await service.applySettingsSuggestion('p', proposal.id, proposal.digest);
    else {
      await assert.rejects(service.dismiss('p', proposal.id, '0'.repeat(64)));
      await service.dismiss('p', proposal.id, proposal.digest);
      await assert.rejects(service.applySettingsSuggestion('p', proposal.id, proposal.digest), /失效/);
      await assert.rejects(service.dismiss('p', proposal.id, proposal.digest), /失效/);
    }
  }
  for (let i = 0; i < 20; i++) await service.suggest('p', 'task', { title: String(i) });
  await assert.rejects(service.suggest('p', 'task', { title: 'overflow' }), /待处理建议上限/);
  const history = (await service.list('p')).proposals;
  assert.equal(history.length, 40);
  assert.equal(history.filter(p => p.applied).length, 10);
  assert.equal(history.filter(p => p.dismissed).length, 10);
});
