import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

export interface BrowserAutomationLaunch { command: string; args: string[]; env?: Record<string, string> }
export interface BrowserAutomationTransport {
  callTool(name: string, args: Record<string, unknown>): Promise<unknown>;
  close(): Promise<void>;
  isConnected?(): boolean;
}
export interface BrowserAutomationTransportOptions {
  launch: BrowserAutomationLaunch;
  cwd: string;
  outputDir: string;
  profileDirectory?: string;
}
export type BrowserAutomationTransportFactory = (options: BrowserAutomationTransportOptions) => Promise<BrowserAutomationTransport>;

export const createBrowserAutomationTransport: BrowserAutomationTransportFactory = async ({ launch, cwd, outputDir, profileDirectory }) => {
  const client = new Client({ name: 'workbench-browser', version: '1.0.0' });
  let connected = false;
  client.onclose = () => { connected = false; };
  client.onerror = () => { connected = false; };
  const transport = new StdioClientTransport({
    command: launch.command,
    args: [...launch.args, '--extension', '--output-dir', outputDir, ...(profileDirectory ? ['--profile-dir-name', profileDirectory] : [])],
    cwd,
    env: launch.env,
    stderr: 'ignore',
  });
  try {
    await client.connect(transport);
    connected = true;
    return {
      callTool: (name, args) => client.callTool({ name, arguments: args }, undefined, { timeout: 60_000 }),
      close: async () => { connected = false; await client.close(); },
      isConnected: () => connected,
    };
  } catch {
    await transport.close().catch(() => undefined);
    throw new Error('网页连接服务启动失败，请检查 Chrome 扩展与连接设置。');
  }
};
