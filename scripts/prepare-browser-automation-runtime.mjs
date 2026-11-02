import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';

const versions = { '@playwright/mcp': '0.0.84', playwright: '1.65.0-alpha-2026-10-30', 'playwright-core': '1.65.0-alpha-2026-10-30' };

/** 上游 CLI 依赖完整包内资源，按固定依赖闭包复制，不下载另一个浏览器。 */
export async function prepareBrowserAutomationRuntime({ sourceRoot, resourceRoot }) {
  const require = createRequire(path.join(sourceRoot, 'package.json'));
  const roots = Object.entries(versions).map(([name, version]) => ({ name, version, source: path.dirname(require.resolve(`${name}/package.json`)) }));
  for (const { name, version, source } of roots) {
    const info = JSON.parse(await fs.readFile(path.join(source, 'package.json'), 'utf8'));
    if (info.name !== name || info.version !== version) throw new Error(`浏览器依赖版本不符：${name}`);
  }
  for (const { name, source } of roots) {
    const destination = path.join(resourceRoot, 'browser-automation/node_modules', name);
    await fs.mkdir(path.dirname(destination), { recursive: true });
    await fs.cp(source, destination, { recursive: true, dereference: false });
  }
  return { version: versions['@playwright/mcp'], cli: 'browser-automation/node_modules/@playwright/mcp/cli.js' };
}
