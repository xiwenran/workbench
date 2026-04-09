import type { WorkbenchApi } from "../../shared/contracts.js";

export function getWorkbenchApi(): WorkbenchApi {
  if (!window.contentWorkbench || typeof window.contentWorkbench.bootstrap !== "function") {
    throw new Error("启动还没有完成，请关闭这个窗口后重新打开一次软件。");
  }

  return window.contentWorkbench;
}

export async function waitForWorkbenchApi(timeoutMs = 8000): Promise<WorkbenchApi> {
  const startedAt = Date.now();

  while (Date.now() - startedAt < timeoutMs) {
    if (window.contentWorkbench && typeof window.contentWorkbench.bootstrap === "function") {
      return window.contentWorkbench;
    }

    await new Promise((resolve) => setTimeout(resolve, 120));
  }

  return getWorkbenchApi();
}
