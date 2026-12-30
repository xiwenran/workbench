import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const EXPECTED_SKILLS = [
  'resources/agent-skills/workbench-notes/SKILL.md',
  'resources/agent-skills/workbench-publish/SKILL.md',
  'resources/agent-skills/topic-radar/SKILL.md',
  'resources/product-workspace/skills/baidu-netdisk/SKILL.md',
  'resources/product-workspace/skills/xiaohongshu-product-upload/SKILL.md',
  'resources/product-workspace/skills/xiaohongshu-shop-ops/SKILL.md',
];

async function collectSkillFiles() {
  const dirs = [
    path.join(repoRoot, 'resources/agent-skills'),
    path.join(repoRoot, 'resources/product-workspace/skills'),
  ];
  const found = [];
  for (const dir of dirs) {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const skillMd = path.join(dir, entry.name, 'SKILL.md');
      const stat = await fs.lstat(skillMd).catch(() => null);
      if (stat?.isFile()) {
        found.push(path.relative(repoRoot, skillMd).replaceAll('\\', '/'));
      }
    }
  }
  return found.sort();
}

function extractSetLiterals(source, variableName) {
  const regex = new RegExp(`(?:const|let)\\s+${variableName}\\s*=\\s*new Set\\(\\[([\\s\\S]*?)\\]\\)`);
  const match = source.match(regex);
  assert.ok(match, `未在脚本中提取到 ${variableName}`);
  return new Set([...match[1].matchAll(/'([^']+)'/g)].map(m => m[1]));
}

test('全部 6 项随包业务 Skill 存在且计数精确等于 6', async () => {
  const found = await collectSkillFiles();
  assert.equal(found.length, 6, `预期扫描到 6 份 SKILL.md，实际为 ${found.length}：${found.join(', ')}`);
  assert.deepEqual(found, [...EXPECTED_SKILLS].sort());
});

test('6 份 SKILL.md 符合基本技术文档排版约束（无中文双引号、无第二人称、无感叹号）', async () => {
  for (const rel of EXPECTED_SKILLS) {
    const content = await fs.readFile(path.join(repoRoot, rel), 'utf8');
    assert.ok(!/[“”]/.test(content), `${rel} 包含中文双引号 “”`);
    assert.ok(!/[你您]/.test(content), `${rel} 包含第二人称 你/您`);
    assert.ok(!/[！!]/.test(content.replace(/```[\s\S]*?```/g, '')), `${rel} 正文包含感叹号`);
  }
});

test('workbench-notes SKILL.md 示例子命令与脚本允许集一致且无 ai-background / wechat-runtime 残留', async () => {
  const [skillMd, scriptSrc] = await Promise.all([
    fs.readFile(path.join(repoRoot, 'resources/agent-skills/workbench-notes/SKILL.md'), 'utf8'),
    fs.readFile(path.join(repoRoot, 'scripts/workbench-notes.mjs'), 'utf8'),
  ]);
  const allowedActions = extractSetLiterals(scriptSrc, 'actions');
  assert.ok(!skillMd.includes('ai-background'), 'workbench-notes/SKILL.md 不应残留 ai-background');
  assert.ok(!skillMd.includes('wechat-runtime'), 'workbench-notes/SKILL.md 不应残留 wechat-runtime');
  assert.ok(skillMd.includes('bundled-node/bin/node'), 'workbench-notes/SKILL.md 应指向 bundled-node/bin/node');
  assert.ok(skillMd.includes('import-dir --directory <目录> --kind office --type ppt'), 'workbench-notes/SKILL.md 应包含 import-dir --type 参数');

  const cmds = [...skillMd.matchAll(/"\$NOTES_CLI"\s+([a-z0-9-]+)/g)].map(m => m[1]);
  assert.ok(cmds.length >= 8, `workbench-notes/SKILL.md 提取到的示例命令数偏少：${cmds.length}`);
  for (const cmd of cmds) {
    if (cmd === '--help') continue;
    assert.ok(allowedActions.has(cmd), `workbench-notes/SKILL.md 中的命令 ${cmd} 不在 scripts/workbench-notes.mjs 允许集内`);
  }
});

test('workbench-publish SKILL.md 示例子命令与脚本允许集一致且修复旧命名错误', async () => {
  const [skillMd, scriptSrc] = await Promise.all([
    fs.readFile(path.join(repoRoot, 'resources/agent-skills/workbench-publish/SKILL.md'), 'utf8'),
    fs.readFile(path.join(repoRoot, 'scripts/workbench-publish.mjs'), 'utf8'),
  ]);
  const publicationWrites = extractSetLiterals(scriptSrc, 'publicationWrites');
  const allowed = new Set([...extractSetLiterals(scriptSrc, 'allowed'), ...publicationWrites]);
  assert.ok(!skillMd.includes('upload-session'), 'workbench-publish/SKILL.md 不应残留 upload-session');
  assert.ok(!skillMd.includes('job --id'), 'workbench-publish/SKILL.md 不应残留 job --id');
  assert.ok(!skillMd.includes('wechat-runtime'), 'workbench-publish/SKILL.md 不应残留 wechat-runtime');
  assert.ok(skillMd.includes('register-source'), 'workbench-publish/SKILL.md 应包含 register-source');
  assert.ok(skillMd.includes('upload-start'), 'workbench-publish/SKILL.md 应包含 upload-start');
  assert.ok(skillMd.includes('job --job-id'), 'workbench-publish/SKILL.md 应包含 job --job-id');
  assert.ok(skillMd.includes('20 MB'), 'workbench-publish/SKILL.md 应注明单文件 20 MB 上限');

  const cmds = [...skillMd.matchAll(/"\$PUBLISH_CLI"\s+([a-z0-9-]+)/g)].map(m => m[1]);
  assert.ok(cmds.length >= 7, `workbench-publish/SKILL.md 提取到的示例命令数偏少：${cmds.length}`);
  for (const cmd of cmds) {
    if (cmd === '--help') continue;
    assert.ok(allowed.has(cmd), `workbench-publish/SKILL.md 中的命令 ${cmd} 不在 scripts/workbench-publish.mjs 允许集内`);
  }
});

test('topic-radar SKILL.md 示例子命令与脚本一致且支持 import 与主题分组规范', async () => {
  const [skillMd, pySrc] = await Promise.all([
    fs.readFile(path.join(repoRoot, 'resources/agent-skills/topic-radar/SKILL.md'), 'utf8'),
    fs.readFile(path.join(repoRoot, 'resources/agent-skills/topic-radar/scripts/yizhuan_radar_sync.py'), 'utf8'),
  ]);
  const pySubcommands = new Set([...pySrc.matchAll(/sub\.add_parser\(\s*["']([a-z0-9-]+)["']/g)].map(m => m[1]));
  assert.ok(pySubcommands.has('import'), 'topic-radar 脚本缺少 import 子命令');
  assert.ok(!skillMd.includes('赛道'), 'topic-radar/SKILL.md 不应残留「赛道」');
  assert.ok(skillMd.includes('import --file'), 'topic-radar/SKILL.md 应包含 import --file 示例');

  const cmds = [...skillMd.matchAll(/"\$RADAR_CLI"\s+([a-z0-9-]+)/g)].map(m => m[1]);
  assert.ok(cmds.length >= 5, `topic-radar/SKILL.md 提取到的示例命令数偏少：${cmds.length}`);
  for (const cmd of cmds) {
    assert.ok(pySubcommands.has(cmd), `topic-radar/SKILL.md 中的命令 ${cmd} 不在 yizhuan_radar_sync.py 允许集内`);
  }
});

test('千帆两项 Skill 与百度网盘 Skill 命令契约及跨平台端口配置一致', async () => {
  const [uploadPy, uploadSkill, uploadCfg, shopPy, shopSkill, shopCfg, netdiskSkill] = await Promise.all([
    fs.readFile(path.join(repoRoot, 'resources/product-workspace/skills/xiaohongshu-product-upload/scripts/upload.py'), 'utf8'),
    fs.readFile(path.join(repoRoot, 'resources/product-workspace/skills/xiaohongshu-product-upload/SKILL.md'), 'utf8'),
    fs.readFile(path.join(repoRoot, 'resources/product-workspace/skills/xiaohongshu-product-upload/config.example.json'), 'utf8'),
    fs.readFile(path.join(repoRoot, 'resources/product-workspace/skills/xiaohongshu-shop-ops/scripts/shop_ops.py'), 'utf8'),
    fs.readFile(path.join(repoRoot, 'resources/product-workspace/skills/xiaohongshu-shop-ops/SKILL.md'), 'utf8'),
    fs.readFile(path.join(repoRoot, 'resources/product-workspace/skills/xiaohongshu-shop-ops/config.example.json'), 'utf8'),
    fs.readFile(path.join(repoRoot, 'resources/product-workspace/skills/baidu-netdisk/SKILL.md'), 'utf8'),
  ]);

  // upload.py 命令集合
  const uploadChoicesMatch = uploadPy.match(/choices=\[([^\]]+)\]/);
  assert.ok(uploadChoicesMatch);
  const uploadChoices = new Set([...uploadChoicesMatch[1].matchAll(/'([^']+)'/g)].map(m => m[1]));
  for (const cmd of ['doctor', 'create', 'update', 'sku', 'promotion', 'prepare-main-change', 'control-status', 'acknowledge-stop', 'batch']) {
    assert.ok(uploadChoices.has(cmd), `upload.py 缺少命令 ${cmd}`);
    assert.ok(uploadSkill.includes(cmd), `xiaohongshu-product-upload/SKILL.md 未提及命令 ${cmd}`);
  }
  assert.ok(uploadPy.includes("os.name in ('posix', 'nt')"), 'upload.py 应支持 Windows 与 POSIX 锁');

  // shop_ops.py 命令集合
  const shopCmds = new Set([...shopPy.matchAll(/sub\.add_parser\(\s*'([a-z0-9-]+)'/g)].map(m => m[1]));
  for (const cmd of ['doctor', 'list-windows', 'orders-export', 'datacenter-export', 'category-decorate']) {
    assert.ok(shopCmds.has(cmd), `shop_ops.py 缺少命令 ${cmd}`);
    assert.ok(shopSkill.includes(cmd), `xiaohongshu-shop-ops/SKILL.md 未提及命令 ${cmd}`);
  }

  // 两份 config.example.json 的 bit_api 默认端口一致
  assert.equal(JSON.parse(uploadCfg).bit_api, JSON.parse(shopCfg).bit_api);
  assert.equal(JSON.parse(uploadCfg).bit_api, 'http://127.0.0.1:54345');

  // 百度网盘跨平台入口说明
  assert.ok(netdiskSkill.includes('--netdisk-upload'));
  assert.ok(netdiskSkill.includes('--mcp-baidu-netdisk'));
  assert.ok(netdiskSkill.includes('workbench-desktop.exe'));
});

test('本地桥 CLI 支持 candidate 通道路径并移除后端已删除发布子命令', async () => {
  const { defaultAppDataCandidates, runPublishingCli } = await import('./workbench-publish.mjs');
  const macCandidates = defaultAppDataCandidates('darwin', {}, '/Users/tester', 'candidate');
  assert.ok(
    macCandidates.some(p => p.includes('com.xili.contentworkbench.tauri-candidate') && p.endsWith('appData')),
    `macOS candidate 候选列表缺少 tauri-candidate/appData：${macCandidates.join(', ')}`,
  );
  const winCandidates = defaultAppDataCandidates('win32', { LOCALAPPDATA: 'C:\\Users\\tester\\AppData\\Local', APPDATA: 'C:\\Users\\tester\\AppData\\Roaming' }, 'C:\\Users\\tester', 'candidate');
  assert.ok(
    winCandidates[0]?.includes('AppData\\Local') && winCandidates[0]?.includes('com.xili.contentworkbench.tauri-candidate') && winCandidates[0]?.endsWith('appData'),
    `Windows candidate 候选列表首位应为 LOCALAPPDATA\\com.xili.contentworkbench.tauri-candidate\\appData：${winCandidates.join(', ')}`,
  );
  for (const removed of ['retry-preparation', 'approve-publication', 'start-publication']) {
    await assert.rejects(runPublishingCli([removed, '--confirm']), /不支持此发布命令/);
  }
});

test('最小公共桥客户端单源同步、无冗余跨技能副本且检测僵尸 PID', async () => {
  // 1. workbench-notes 目录不应再保留冗余的 workbench-publish.mjs 整文件拷贝
  const redundant = await fs.lstat(path.join(repoRoot, 'resources/agent-skills/workbench-notes/scripts/workbench-publish.mjs')).catch(() => null);
  assert.equal(redundant, null, 'workbench-notes/scripts/workbench-publish.mjs 冗余副本应已移除');

  // 2. 单源桥客户端与技能目录内副本字节一致
  const [srcBridge, notesBridge, pubBridge, srcNotes, skillNotes, srcPub, skillPub] = await Promise.all([
    fs.readFile(path.join(repoRoot, 'scripts/workbench-bridge-client.mjs'), 'utf8'),
    fs.readFile(path.join(repoRoot, 'resources/agent-skills/workbench-notes/scripts/workbench-bridge-client.mjs'), 'utf8'),
    fs.readFile(path.join(repoRoot, 'resources/agent-skills/workbench-publish/scripts/workbench-bridge-client.mjs'), 'utf8'),
    fs.readFile(path.join(repoRoot, 'scripts/workbench-notes.mjs'), 'utf8'),
    fs.readFile(path.join(repoRoot, 'resources/agent-skills/workbench-notes/scripts/workbench-notes.mjs'), 'utf8'),
    fs.readFile(path.join(repoRoot, 'scripts/workbench-publish.mjs'), 'utf8'),
    fs.readFile(path.join(repoRoot, 'resources/agent-skills/workbench-publish/scripts/workbench-publish.mjs'), 'utf8'),
  ]);
  const normalizeLf = text => text.replace(/\r\n/g, '\n');
  assert.equal(normalizeLf(notesBridge), normalizeLf(srcBridge), 'workbench-notes 的 workbench-bridge-client.mjs 须与真源一致');
  assert.equal(normalizeLf(pubBridge), normalizeLf(srcBridge), 'workbench-publish 的 workbench-bridge-client.mjs 须与真源一致');
  assert.equal(normalizeLf(skillNotes), normalizeLf(srcNotes), 'workbench-notes.mjs 副本须与真源一致');
  assert.equal(normalizeLf(skillPub), normalizeLf(srcPub), 'workbench-publish.mjs 副本须与真源一致');

  // 3. PID 存活检测对不存在的 PID 必须报僵尸握手文件提示
  const { assertBridgePidAlive } = await import('./workbench-bridge-client.mjs');
  assert.doesNotThrow(() => assertBridgePidAlive(process.pid));
  assert.throws(() => assertBridgePidAlive(99999999), /检测到上次异常退出的残留握手文件/);
});
