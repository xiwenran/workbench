import { spawn, type ChildProcess } from "node:child_process";
import { stopOwnedProcess } from "./owned-process.js";

export interface ShellInvocation {
  cmd: string;
  executable?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
  maxBuffer?: number;
}

export interface ProcessResult { status: number | null; stdout: string; stderr: string }

export function createShellExecutor() {
  const owned = new Set<ChildProcess>();
  const pending = new Set<Promise<ProcessResult>>();
  let disposed = false;
  const executor = {
    async execute(input: ShellInvocation): Promise<string> {
      const result = await executor.executeResult(input);
      if (result.status !== 0) throw new Error(result.stderr.trim() || result.stdout.trim() || `本地任务已退出（${result.status}）`);
      return result.stdout.trim();
    },
    executeResult(input: ShellInvocation): Promise<ProcessResult> {
      if (disposed) return Promise.reject(new Error("本地任务执行器已关闭"));
      const command = input.executable ?? (process.platform === "win32" ? process.env["ComSpec"] ?? "cmd.exe" : "/bin/sh");
      const args = input.executable ? input.args ?? [] : process.platform === "win32" ? ["/d", "/s", "/c", input.cmd] : ["-c", input.cmd];
      const child = spawn(command, args, {
        cwd: input.cwd, env: input.env ? { ...process.env, ...input.env } : process.env,
        detached: process.platform !== "win32", windowsHide: true, stdio: ["ignore", "pipe", "pipe"]
      });
      owned.add(child);
      const task = new Promise<ProcessResult>((resolve, reject) => {
        let stdout = "", stderr = "", bytes = 0, overflow = false, timedOut = false;
        const timeout = input.timeoutMs === undefined ? undefined : setTimeout(() => {
          timedOut = true;
          void stopOwnedProcess(child).catch(reject);
        }, input.timeoutMs);
        const collect = (chunk: string, output: "stdout" | "stderr") => {
          bytes += Buffer.byteLength(chunk);
          if (bytes > (input.maxBuffer ?? 20 * 1024 * 1024)) {
            if (!overflow) { overflow = true; void stopOwnedProcess(child).catch(reject); }
            return;
          }
          if (output === "stdout") stdout += chunk; else stderr += chunk;
        };
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (chunk: string) => collect(chunk, "stdout"));
        child.stderr.on("data", (chunk: string) => collect(chunk, "stderr"));
        child.once("error", (error) => { clearTimeout(timeout); reject(error); });
        child.once("close", (code, signal) => {
          clearTimeout(timeout);
          void stopOwnedProcess(child).then(() => {
            owned.delete(child);
            if (disposed) reject(new Error("本地任务已取消：执行器已关闭"));
            else if (timedOut) reject(new Error("本地任务超时"));
            else if (overflow) reject(new Error("任务输出超出限制"));
            else if (signal) reject(new Error(`本地任务已退出（${signal}）`));
            else resolve({ status: code, stdout, stderr });
          }, reject);
        });
      });
      pending.add(task);
      void task.then(() => pending.delete(task), () => pending.delete(task));
      return task;
    },
    async dispose(): Promise<void> {
      disposed = true;
      await Promise.all([...owned].map(stopOwnedProcess));
      await Promise.allSettled([...pending]);
      owned.clear();
    }
  };
  return executor;
}

export const executeShellCommand = createShellExecutor().execute;
