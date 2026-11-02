import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, realpath } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createBrowserAutomationTransport } from './browser-automation-transport.js';

test('官方 SDK stdio 实际握手和调用，进程仅收到固定扩展与输出目录参数', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'browser-transport-'));
  const serverModule = new URL('../../../node_modules/@modelcontextprotocol/sdk/dist/esm/server/index.js', import.meta.url).href;
  const stdioModule = new URL('../../../node_modules/@modelcontextprotocol/sdk/dist/esm/server/stdio.js', import.meta.url).href;
  const typesModule = new URL('../../../node_modules/@modelcontextprotocol/sdk/dist/esm/types.js', import.meta.url).href;
  const source = `
    import { Server } from ${JSON.stringify(serverModule)};
    import { StdioServerTransport } from ${JSON.stringify(stdioModule)};
    import { CallToolRequestSchema } from ${JSON.stringify(typesModule)};
    const server = new Server({name:'test',version:'1'}, {capabilities:{tools:{}}});
    server.setRequestHandler(CallToolRequestSchema, async request => {
      if (request.params.arguments?.disconnect) setTimeout(() => process.exit(0), 20);
      return {content:[{type:'text',text:JSON.stringify({name:request.params.name,args:request.params.arguments,argv:process.argv.slice(1),cwd:process.cwd()})}]};
    });
    await server.connect(new StdioServerTransport());
  `;
  const transport = await createBrowserAutomationTransport({ launch: { command: process.execPath, args: ['--input-type=module', '-e', source, '--'] }, cwd, outputDir: path.join(cwd, 'output'), profileDirectory: 'Profile 1' });
  assert.equal(transport.isConnected?.(), true);
  try {
    const result = await transport.callTool('browser_snapshot', {}) as { content: { text: string }[] };
    const payload = JSON.parse(result.content[0]!.text);
    assert.equal(payload.name, 'browser_snapshot');
    assert.equal(payload.cwd, await realpath(cwd));
    assert.deepEqual(payload.argv, ['--extension', '--output-dir', path.join(cwd, 'output'), '--profile-dir-name', 'Profile 1']);
    await transport.callTool('browser_snapshot', { disconnect: true });
    for (let i = 0; i < 100 && transport.isConnected?.(); i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(transport.isConnected?.(), false);
  } finally { await transport.close(); }
  assert.equal(transport.isConnected?.(), false);
});
