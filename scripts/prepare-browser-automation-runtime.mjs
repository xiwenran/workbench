import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';

const versions = { '@playwright/mcp': '0.0.84', playwright: '1.65.0-alpha-2026-10-30', 'playwright-core': '1.65.0-alpha-2026-10-30' };

async function browserAutomationSources(sourceRoot) {
  const require = createRequire(path.join(sourceRoot, 'package.json'));
  const roots = Object.entries(versions).map(([name, version]) => ({ name, version, source: path.dirname(require.resolve(`${name}/package.json`)) }));
  for (const { name, version, source } of roots) {
    const info = JSON.parse(await fs.readFile(path.join(source, 'package.json'), 'utf8'));
    if (info.name !== name || info.version !== version) throw new Error(`浏览器依赖版本不符：${name}`);
  }
  return roots;
}

/** 上游 CLI 依赖完整包内资源，按固定依赖闭包复制，不下载另一个浏览器。 */
export async function prepareBrowserAutomationRuntime({ sourceRoot, resourceRoot }) {
  const roots = await browserAutomationSources(sourceRoot);
  for (const { name, source } of roots) {
    const destination = path.join(resourceRoot, 'browser-automation/node_modules', name);
    await fs.mkdir(path.dirname(destination), { recursive: true });
    await fs.cp(source, destination, { recursive: true, dereference: false });
  }
  return { version: versions['@playwright/mcp'], cli: 'browser-automation/node_modules/@playwright/mcp/cli.js' };
}

export async function verifyBrowserAutomationRuntime({ sourceRoot, resourceRoot }) {
  const root = path.join(resourceRoot, 'browser-automation');
  const modules = path.join(root, 'node_modules');
  const files = [];
  async function checkDirectory(directory, names) {
    const info = await fs.lstat(directory);
    if (!info.isDirectory() || JSON.stringify((await fs.readdir(directory)).sort()) !== JSON.stringify([...names].sort())) {
      throw new Error('浏览器运行组件目录不符：' + path.relative(root, directory));
    }
  }
  async function checkPackage(source, destination) {
    const entries = await fs.readdir(source, { withFileTypes: true });
    await checkDirectory(destination, entries.map(entry => entry.name));
    for (const entry of entries) {
      const before = path.join(source, entry.name);
      const after = path.join(destination, entry.name);
      if (entry.isDirectory()) {
        await checkPackage(before, after);
      } else {
        if (!entry.isFile() || !(await fs.lstat(after)).isFile() || !(await fs.readFile(before)).equals(await fs.readFile(after))) {
          throw new Error('浏览器运行组件文件不符：' + path.relative(root, after));
        }
        files.push(path.relative(resourceRoot, after));
      }
    }
  }
  await checkDirectory(root, ['node_modules']);
  await checkDirectory(modules, ['@playwright', 'playwright', 'playwright-core']);
  await checkDirectory(path.join(modules, '@playwright'), ['mcp']);
  for (const { name, source } of await browserAutomationSources(sourceRoot)) {
    await checkPackage(source, path.join(modules, name));
  }
  return files;
}
