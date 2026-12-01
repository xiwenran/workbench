import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { BrowserAutomationService } from '../../packages/core/src/browser-automation-service.js';
import { BROWSER_AUTOMATION_VERSION } from '../../packages/core/src/browser-automation-types.js';

const appDataDir = process.argv[2];
const modules = path.join(__dirname, 'node_modules');
const manifest = path.join(modules, '@playwright/mcp/package.json');
const cli = path.join(modules, '@playwright/mcp/cli.js');
const calls = new Map<number, AbortController>();

async function run() {
  if (!appDataDir || !path.isAbsolute(appDataDir) || process.versions.node !== '24.22.3') process.exit(1);
  const info = JSON.parse(await readFile(manifest, 'utf8'));
  if (info.name !== '@playwright/mcp' || info.version !== BROWSER_AUTOMATION_VERSION || !(await lstat(cli)).isFile()) process.exit(1);
  const service = new BrowserAutomationService({
    appDataDir,
    launch: { command: process.execPath, args: [cli] },
  });
  const input = readline.createInterface({ input: process.stdin, terminal: false, crlfDelay: Infinity });
  function reply(id: number, result: Record<string, unknown>) {
    process.stdout.write(JSON.stringify({ id, ...result }) + '\n');
  }
  input.on('line', async (line) => {
    let request;
    try { request = JSON.parse(line); } catch { return; }
    const { id, method, value } = request ?? {};
    if (!Number.isSafeInteger(id) || id < 1) return;
    if (method === 'cancel') {
      calls.get(id)?.abort();
      return;
    }
    try {
      switch (method) {
        case 'status': reply(id, { value: await service.status() }); break;
        case 'configure': reply(id, { value: await service.configure(value) }); break;
        case 'control': reply(id, { value: await service.control(value) }); break;
        case 'execute': {
          const call = new AbortController();
          calls.set(id, call);
          try {
            reply(id, { value: await service.execute(value.owner, value.operation, value.arguments, call.signal) });
          } finally {
            calls.delete(id);
          }
          break;
        }
      }
    } catch (error) {
      reply(id, { error: error instanceof Error ? error.message : '网页操作失败。' });
    }
  });
  input.once('close', async () => {
    for (const call of calls.values()) call.abort();
    await service.dispose();
    process.exit(0);
  });
}

run().catch(() => process.exit(1));
