export interface ServiceProcess {
  once(event: "exit", listener: (code: number) => void): unknown;
  removeListener(event: "exit", listener: (code: number) => void): unknown;
  postMessage(value: unknown): void;
  kill(): boolean;
  pid?: number;
}

export async function stopService(child: ServiceProcess, timeoutMs = 5000): Promise<void> {
  await new Promise<void>((resolve) => {
    const finish = () => { clearTimeout(timer); child.removeListener("exit", finish); resolve(); };
    const timer = setTimeout(() => { child.kill(); finish(); }, timeoutMs);
    child.once("exit", finish);
    try { child.postMessage({ type: "stop" }); } catch { child.kill(); finish(); }
  });
}
