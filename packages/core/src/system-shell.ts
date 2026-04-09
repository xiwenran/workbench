import { exec as execCallback } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execCallback);

export interface ShellInvocation {
  cmd: string;
  cwd?: string;
  env?: Record<string, string | undefined>;
}

export async function executeShellCommand(input: ShellInvocation): Promise<string> {
  const { stdout } = await exec(input.cmd, {
    cwd: input.cwd,
    env: input.env ? { ...process.env, ...input.env } : process.env,
    maxBuffer: 20 * 1024 * 1024
  });

  return stdout.trim();
}
