import type { TuyanDesktopBridge } from "./native-bridge.js";

type TauriInvoke = <T = unknown>(command: string, args?: Record<string, unknown>) => Promise<T>;

interface TauriInternals {
  invoke?: TauriInvoke;
}

declare global {
  interface Window {
    __TAURI_INTERNALS__?: TauriInternals;
    __TAURI__?: { core?: { invoke?: TauriInvoke } };
  }
}

let activeThreadId = "";

export function setActiveTauriThread(threadId: string): void {
  activeThreadId = threadId;
  if (isTauriRuntime() && threadId) {
    void tauriInvoke("workbench_select_conversation", { threadId }).catch(() => {});
  }
}

export function isTauriRuntime(): boolean {
  if (typeof window === "undefined") return false;
  return (
    typeof window.__TAURI_INTERNALS__?.invoke === "function" ||
    typeof window.__TAURI__?.core?.invoke === "function"
  );
}

export async function tauriInvoke<T = unknown>(
  command: string,
  args: Record<string, unknown> = {}
): Promise<T> {
  const invoke = window.__TAURI_INTERNALS__?.invoke ?? window.__TAURI__?.core?.invoke;
  if (typeof invoke !== "function") {
    throw new Error("当前不在桌面原生环境中。");
  }
  return invoke<T>(command, args);
}

export function installTauriBridge(): void {
  if (!isTauriRuntime()) return;
  if (window.tuyanDesktop) return;

  const platform = navigator.userAgent.includes("Windows") ? "win32" : "darwin";
  const bridge: TuyanDesktopBridge = {
    platform,
    async copyText(text: string): Promise<void> {
      if (activeThreadId) {
        try {
          await tauriInvoke("workbench_copy_reply", { threadId: activeThreadId, text });
          return;
        } catch {
          // 回退到 Web Clipboard API
        }
      }
      await navigator.clipboard.writeText(text);
    },
    async selectDirectory(_title, _defaultPath, rongjingScope): Promise<string | null> {
      const picked = await tauriInvoke<string | null>(rongjingScope === "batch-output"
        ? "workbench_pick_rongjing_batch_output"
        : "workbench_pick_directory");
      return typeof picked === "string" && picked ? picked : null;
    },
    async rongjingExportDirectory(scope): Promise<string | null> {
      return scope === "batch-output" ? tauriInvoke("workbench_rongjing_batch_output") : null;
    },
    async selectConversationFiles(kind: "files" | "folders" = "files"): Promise<string[]> {
      if (!activeThreadId && kind === "files") return [];
      const rows = await tauriInvoke<Array<{ path?: string }>>("workbench_pick_attachments", {
        kind: kind === "folders" ? "folder" : "file",
        thread: activeThreadId
      });
      return Array.isArray(rows)
        ? rows.map(row => row?.path).filter((item): item is string => typeof item === "string" && item.length > 0)
        : [];
    },
    async openExternal(url: string): Promise<void> {
      if (activeThreadId) {
        await tauriInvoke("workbench_open_conversation_link", { threadId: activeThreadId, href: url });
        return;
      }
      await tauriInvoke("workbench_open_external_link", { href: url });
    },
    async revealPath(filePath: string): Promise<void> {
      await tauriInvoke("workbench_open_workspace_directory", { cwd: filePath, target: "reveal" });
    }
  };

  Object.defineProperty(window, "tuyanDesktop", {
    value: Object.freeze(bridge),
    configurable: false,
    writable: false
  });
}
