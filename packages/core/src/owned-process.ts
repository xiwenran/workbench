import { spawn, type ChildProcess } from "node:child_process";

const stopping = new WeakMap<ChildProcess, Promise<void>>();

/** 只终止本服务启动的进程组；Windows 按精确 PID 终止进程树。 */
export function stopOwnedProcess(child: ChildProcess): Promise<void> {
  const pending = stopping.get(child);
  if (pending) return pending;
  const stop = stopProcessTree(child);
  stopping.set(child, stop);
  return stop;
}

async function stopProcessTree(child: ChildProcess): Promise<void> {
  if (!child.pid) return;
  const pid = child.pid;
  if (process.platform === "win32") {
    // Windows 没有 POSIX 进程组；已退出 PID 不再是可证明的归属引用。
    if (child.exitCode !== null || child.signalCode !== null) return;
    await new Promise<void>((resolve, reject) => {
      const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      killer.once("error", reject);
      killer.once("exit", (code) => {
        if (code === 0 || child.exitCode !== null || child.signalCode !== null) resolve();
        else reject(new Error(`无法停止所属进程 ${pid}（taskkill ${code}）`));
      });
    });
    return;
  }
  const signalGroup = (signal: NodeJS.Signals) => {
    try { process.kill(-pid, signal); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
  };
  // 等待整个进程组退出，而非仅等待 app-server 主进程退出。
  signalGroup("SIGTERM");
  for (let attempt = 0; attempt < 20; attempt++) {
    try { process.kill(-pid, 0); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
      throw error;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
  }
  signalGroup("SIGKILL");
}
