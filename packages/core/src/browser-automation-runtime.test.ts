import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { resolveBrowserAutomationLaunch } from './browser-automation-runtime.js';

test('浏览器安装资源缺失不回落到已安装的开发依赖，错版明确报错', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'browser-runtime-'));
  assert.equal(await resolveBrowserAutomationLaunch(root), undefined);
  const dir = path.join(root, 'browser-automation/node_modules/@playwright/mcp');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: '@playwright/mcp', version: '0.0.1' }));
  await assert.rejects(resolveBrowserAutomationLaunch(root), /版本不匹配/);
});
