import { startLocalService } from "./local-service.js";
import { localServiceOptionsFromEnvironment } from "./service-options.js";

interface ParentPort {
  postMessage(message: unknown): void;
  on(event: "message", listener: (event: { data: unknown }) => void): void;
  on(event: "close", listener: () => void): void;
}

const parentPort = (process as NodeJS.Process & { parentPort?: ParentPort }).parentPort;
if (!parentPort) throw new Error("桌面服务必须由宿主启动");
let service: Awaited<ReturnType<typeof startLocalService>> | undefined;
let startup: Promise<Awaited<ReturnType<typeof startLocalService>>> | undefined;
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  try {
    const running = await startup;
    await running?.stop();
    parentPort!.postMessage({ type: "stopped" });
    process.exit(0);
  } catch (error) {
    parentPort!.postMessage({ type: "error", message: error instanceof Error ? error.message : String(error) });
    process.exit(1);
  }
}
try {
  parentPort.on("message", ({ data }) => {
    if (data && typeof data === "object" && "type" in data && data.type === "stop") void stop();
  });
  parentPort.on("close", () => { void stop(); });
  process.once("SIGINT", () => { void stop(); });
  process.once("SIGTERM", () => { void stop(); });
  process.once("disconnect", () => { void stop(); });
  startup = startLocalService(localServiceOptionsFromEnvironment());
  service = await startup;
  if (!stopping) parentPort.postMessage({ type: "ready", origin: service.origin, sessionToken: service.sessionToken });
} catch (error) {
  parentPort.postMessage({ type: "error", message: error instanceof Error ? error.message : String(error) });
  process.exit(1);
}
