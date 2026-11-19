import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { createPackage } from '@electron/asar';
import { createShare, shareInfo } from './share-desktop.mjs';
import { checkEchoShareEntry } from './verify-echo-share.mjs';

test('对外分享排除两项专用技能，保留个人飞书与其他 X 能力', async () => {
  for (const name of ['team-feishu', 'x-topic-reply-ops']) {
    await assert.rejects(checkEchoShareEntry('skills\\\\' + name + '\\\\SKILL.md'), /个人版专用技能/);
    await assert.rejects(checkEchoShareEntry('renamed/SKILL.md', () => Buffer.from('---\nname: "' + name + '"\n---\n')), /个人版专用技能/);
  }
  for (const name of ['lark-doc', 'x-public-research']) await checkEchoShareEntry('skills/' + name + '/SKILL.md', () => Buffer.from('正文'));
  const zip = new JSZip();
  zip.file('skills/team-feishu/SKILL.md', 'fixture');
  await assert.rejects(checkEchoShareEntry('echo-share/portable.zip', () => zip.generateAsync({type:'nodebuffer'})), /个人版专用技能/);
});

test('目录与 ASAR 中的专用技能都会在生成分享输出前被拦住', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'echo-share-policy-'));
  t.after(() => fs.rm(root, {recursive: true, force: true}));
  const app = path.join(root, 'mock');
  const res = path.join(app, 'resources');
  const unpacked = path.join(res, 'app');
  const skill = path.join(unpacked, 'skills', 'renamed');
  await fs.mkdir(skill, {recursive: true});
  await fs.writeFile(path.join(skill, 'SKILL.md'), '---\nname: x-topic-reply-ops\n---\n');
  await fs.writeFile(path.join(unpacked, 'build-info.json'), JSON.stringify({version:'1.1.0',commit:'1234567',codexTarget:'win32-x64'}));
  await fs.writeFile(path.join(app, 'Tuyan.exe'), 'fixture');
  const out = path.join(root, 'out');
  await assert.rejects(createShare(app, out, 'win32'), /个人版专用技能/);
  await assert.rejects(fs.access(out), {code:'ENOENT'});
  await createPackage(unpacked, path.join(res, 'app.asar'));
  await assert.rejects(shareInfo(app, 'win32'), /个人版专用技能/);
});
