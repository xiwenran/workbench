import type { ImportedPresentationResult, RongjingOutputScope, TuyanDesktopBridge } from "./native-bridge.js";

type TauriInvoke = <T = unknown>(command: string, args?: Record<string, unknown> | ArrayBuffer, options?: { headers: Record<string, string> }) => Promise<T>;

interface TauriInternals {
  invoke?: TauriInvoke;
}

declare global {
  interface Window {
    __TAURI_INTERNALS__?: TauriInternals;
    __TAURI__?: { core?: { invoke?: TauriInvoke } };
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
  args: Record<string, unknown> | ArrayBuffer = {},
  options?: { headers: Record<string, string> }
): Promise<T> {
  const invoke = window.__TAURI_INTERNALS__?.invoke ?? window.__TAURI__?.core?.invoke;
  if (typeof invoke !== "function") {
    throw new Error("当前不在桌面原生环境中。");
  }
  return options ? invoke<T>(command, args, options) : invoke<T>(command, args);
}

export function installTauriBridge(): void {
  if (!isTauriRuntime()) return;
  if (window.tuyanDesktop) return;

  const platform = navigator.userAgent.includes("Windows") ? "win32" : "darwin";
  const bridge: TuyanDesktopBridge = {
    platform,
    async copyText(text: string): Promise<void> {
      await navigator.clipboard.writeText(text);
    },
    async selectDirectory(_title, _defaultPath, rongjingScope): Promise<string | null> {
      const picked = rongjingScope
        ? await tauriInvoke<string | null>("workbench_pick_rongjing_output", { slot: rongjingScope })
        : await tauriInvoke<string | null>("workbench_pick_directory");
      return typeof picked === "string" && picked ? picked : null;
    },
    async pathExists(target: string, directory?: boolean): Promise<boolean> {
      return tauriInvoke<boolean>("workbench_path_exists", { target, ...(directory !== undefined ? { directory } : {}) });
    },
    async selectInput(options) {
      const result = await tauriInvoke<{ directory: string | null; files: Array<{ name: string; relativePath: string; dataBase64: string }> } | null>(
        "workbench_select_input",
        {
          mode: options.mode,
          title: options.title,
          defaultPath: options.defaultPath,
          accept: options.accept,
          multiple: options.multiple,
          maxBytes: options.maxBytes,
          rongjingScope: options.rongjingScope,
        },
      );
      if (!result) return null;
      return {
        directory: result.directory,
        files: result.files.map((entry) => {
          const binary = atob(entry.dataBase64);
          const data = new Uint8Array(binary.length);
          for (let i = 0; i < binary.length; i += 1) data[i] = binary.charCodeAt(i);
          return { name: entry.name, relativePath: entry.relativePath, data };
        }),
      };
    },
    async rongjingExportDirectory(scope: RongjingOutputScope): Promise<string | null> {
      const picked = await tauriInvoke<string | null>("workbench_rongjing_output", { slot: scope });
      return typeof picked === "string" && picked ? picked : null;
    },
    async importRongjingPresentation(projectId: string, runId?: string): Promise<ImportedPresentationResult | null> {
      return tauriInvoke<ImportedPresentationResult | null>("workbench_import_rongjing_presentation", {
        project: projectId,
        ...(runId ? { runId } : {}),
      });
    },
    async revealRongjingOutput(options): Promise<void> {
      await tauriInvoke("workbench_reveal_rongjing_output", {
        project: options.projectId ?? null,
        slot: options.slot ?? null,
        directory: options.directory,
      });
    },
    async openExternal(url: string): Promise<void> {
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
