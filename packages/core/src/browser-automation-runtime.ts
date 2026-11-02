import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { BROWSER_AUTOMATION_VERSION } from './browser-automation-types.js';

/** 安装版只使用随包资源，不能回落到开发目录或全局命令。 */
export async function resolveBrowserAutomationLaunch(resourceRoot?: string) {
  let manifest: string;
  try {
    manifest = resourceRoot
      ? path.join(resourceRoot, 'browser-automation/node_modules/@playwright/mcp/package.json')
      : createRequire(import.meta.url).resolve('@playwright/mcp/package.json');
    const info = JSON.parse(await fs.readFile(manifest, 'utf8'));
    if (info.name !== '@playwright/mcp' || info.version !== BROWSER_AUTOMATION_VERSION) throw new Error('浏览器组件版本不匹配');
    const cli = path.join(path.dirname(manifest), 'cli.js');
    if (!(await fs.stat(cli)).isFile()) throw new Error('浏览器组件入口无效');
    const command = process.env.CONTENT_WORKBENCH_NODE_PATH ?? process.execPath;
    if (!path.isAbsolute(command)) throw new Error('浏览器运行入口须为绝对路径');
    return { command, args: [cli], env: { ELECTRON_RUN_AS_NODE: '1' } };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'MODULE_NOT_FOUND') return undefined;
    throw error;
  }
}
