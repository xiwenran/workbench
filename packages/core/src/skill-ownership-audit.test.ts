import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { SkillOwnershipAuditor } from './skill-ownership-audit.js';
import type { NativeSkill } from './conversation-types.js';

const python = process.env.SKILL_AUDIT_TEST_PYTHON ?? null;
const checked = (name: string, key = name): NativeSkill => ({ name, description: '', path: `/fixture/${key}/SKILL.md`, enabled: true, identity: {status: 'checked', sourceKey: key, contentHash: key} });
async function fixture(text: string) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'skill-ownership-')));
  const file = path.join(root, 'config/skill-end-registry.yml');
  await fs.mkdir(path.dirname(file)); await fs.writeFile(file, text);
  return { root, file, auditor: new SkillOwnershipAuditor(async () => root, python) };
}

test('ownership audit returns explicit disconnected and missing results without borrowing a source', async () => {
  const disconnected = new SkillOwnershipAuditor(async () => { throw Object.assign(new Error('private path'), {code:'MAINTENANCE_NOT_CONFIGURED'}); }, null);
  assert.equal((await disconnected.audit([])).state, 'not_connected');
  assert.ok(!JSON.stringify(await disconnected.audit([])).includes('private path'));
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'skill-missing-')));
  assert.equal((await new SkillOwnershipAuditor(async () => root, null).audit([])).state, 'missing');
});

test('ownership audit compares declaration, actual identity, duplicates and enabled state independently', {skip: !python}, async () => {
  const f = await fixture('version: 1\nskills:\n - {name: supported, ends: [codex]}\n - {name: other, ends: [claude]}\n - {name: absent, ends: [codex]}\n - {name: detached, ends: []}\n');
  const result = await f.auditor.audit([checked('supported'), checked('other'), checked('detached'), checked('undeclared'), checked('conflict','a'), checked('conflict','b'), {...checked('unknown'), identity: {status:'unchecked',reason:'missing'}}, checked('duplicate','same'), {...checked('duplicate','same'),path:'/fixture/alias/SKILL.md'}]);
  assert.equal(result.state, 'checked'); assert.match(result.sha256!, /^[a-f0-9]{64}$/); assert.ok(result.fileIdentity);
  assert.deepEqual(Object.fromEntries(result.candidates.map(c => [c.name,c.state])), {supported:'supported',other:'other_end',absent:'not_discovered',detached:'other_end',undeclared:'undeclared',conflict:'source_conflict',unknown:'unverified',duplicate:'duplicate_source'});
  assert.equal(result.candidates.find(c => c.name === 'other')?.sources[0].enabled, true);
});

test('ownership audit rejects duplicate keys, aliases, invalid ends, unsafe paths and missing parser', {skip: !python}, async () => {
  for (const text of ['version: 1\nversion: 1\nskills: []', 'version: 1\nskills: &rows []\nother: *rows', 'version: 1\nskills: [{name: demo, ends: [codex, codex]}]', 'version: 1\nskills: [{name: demo, ends: [unknown]}]', 'version: 1\nskills: [{name: demo, ends: []}, {name: demo, ends: []}]']) {
    const f = await fixture(text); assert.equal((await f.auditor.audit([])).state, 'unavailable');
  }
  const f = await fixture('version: 1\nskills: []');
  assert.equal((await new SkillOwnershipAuditor(async () => f.root, null).audit([])).state, 'unavailable');
  assert.equal((await new SkillOwnershipAuditor(async () => f.root + '/..', python).audit([])).state, 'unavailable');
  const link = path.join(f.root, 'linked'); await fs.symlink(f.root, link);
  assert.equal((await new SkillOwnershipAuditor(async () => link, python).audit([])).state, 'unavailable');
  await fs.writeFile(f.file, 'x'.repeat(256 * 1024 + 1)); assert.equal((await f.auditor.audit([])).state, 'unavailable');
});
