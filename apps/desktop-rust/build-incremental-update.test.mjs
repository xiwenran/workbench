import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildIncrementalUpdate } from './build-incremental-update.mjs';

test('buildIncrementalUpdate generates overlay zip with agent-skills and valid manifest.json', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'workbench-inc-test-'));
  try {
    const rendererDir = path.join(root, 'web-dist');
    const outDir = path.join(root, 'out');
    await mkdir(path.join(rendererDir, 'assets'), { recursive: true });
    await writeFile(path.join(rendererDir, 'index.html'), '<html>ok</html>', 'utf8');
    await writeFile(path.join(rendererDir, 'assets', 'main.js'), 'console.log(1);', 'utf8');

    const { manifestPath, overlayZipPath, manifest } = await buildIncrementalUpdate({
      rendererDir,
      outDir,
      version: '1.1.0',
      commit: 'abcd1234',
      channel: 'release',
      minHostVersion: '1.1.0',
      notes: '测试增量包',
    });

    assert.equal(manifest.schemaVersion, 1);
    assert.equal(manifest.version, '1.1.0');
    assert.equal(manifest.commit, 'abcd1234');
    assert.equal(manifest.channel, 'release');
    assert.equal('minRuntimeCodex' in manifest, false);
    assert.equal(manifest.overlay.fileName, 'workbench-overlay-1.1.0-abcd1234.zip');
    assert.match(manifest.overlay.sha256, /^[a-f0-9]{64}$/);
    assert.match(manifest.overlay.rendererIndexSha256, /^[a-f0-9]{64}$/);
    assert.ok(manifest.overlay.size > 0);

    if (process.platform !== 'win32') {
      const listing = execFileSync('/usr/bin/unzip', ['-Z1', overlayZipPath], { encoding: 'utf8' });
      assert.ok(listing.includes('agent-skills/workbench-notes/SKILL.md'));
      assert.ok(listing.includes('agent-skills/workbench-publish/SKILL.md'));
      assert.ok(listing.includes('agent-skills/topic-radar/SKILL.md'));
      assert.ok(listing.includes('product-workspace/skills/baidu-netdisk/SKILL.md'));
    }

    const disk = JSON.parse(await readFile(manifestPath, 'utf8'));
    assert.deepEqual(disk, manifest);

    const skillsDir = path.join(root, 'skills');
    const agentSkillsDir = path.join(root, 'agent-skills');
    await mkdir(path.join(skillsDir, 'xiaohongshu-shop-ops', 'runtime', '__pycache__'), { recursive: true });
    await writeFile(path.join(skillsDir, 'xiaohongshu-shop-ops', 'SKILL.md'), 'name: xiaohongshu-shop-ops\n', 'utf8');
    await writeFile(path.join(skillsDir, 'xiaohongshu-shop-ops', 'runtime', '__pycache__', 'x.pyc'), 'pyc', 'utf8');
    await mkdir(path.join(agentSkillsDir, 'workbench-notes'), { recursive: true });
    await writeFile(path.join(agentSkillsDir, 'workbench-notes', 'SKILL.md'), 'name: workbench-notes\n', 'utf8');
    const withSkills = await buildIncrementalUpdate({
      rendererDir,
      outDir: path.join(root, 'out-with-skills'),
      version: '1.1.0',
      commit: 'ef567890',
      channel: 'main',
      productSkillsDir: skillsDir,
      agentSkillsDir,
    });
    assert.ok(withSkills.manifest.overlay.size > 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
