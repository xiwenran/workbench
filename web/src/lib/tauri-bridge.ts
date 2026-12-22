import type { ImportedPresentationResult, RongjingOutputScope, TuyanDesktopBridge } from "./native-bridge.js";
import { MAX_PASTED_FILE_BYTES } from "./clipboard-attachments.js";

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

let activeThreadId = "";
let selectedConversation: Promise<unknown> = Promise.resolve();

export function setActiveTauriThread(threadId: string): void {
  activeThreadId = threadId;
  if (isTauriRuntime()) {
    selectedConversation = selectedConversation.catch(() => {}).then(() => tauriInvoke("workbench_select_conversation", { threadId }));
    void selectedConversation.catch(() => {});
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
  let snapshotThread: string | undefined;
  let snapshotRevision = 0;
  let snapshot: { thread: string; id: string; url: string } | undefined;
  async function confirmSelection(thread: string): Promise<void> {
    await selectedConversation;
    if (thread !== activeThreadId) throw new Error("会话已切换，请返回原会话重试。");
  }
  async function saveImage(dataUrl: string, kind: "sketch" | "snapshot", draftOwner?: string) {
    const thread = activeThreadId;
    await confirmSelection(thread);
    if (kind === "snapshot") {
      if (!snapshot || snapshot.thread !== thread || snapshot.url !== dataUrl) throw new Error("应用快照已变化，请重新选择。");
      const selected = snapshot;
      const result = await tauriInvoke<{ path: string; previewToken?: string } | null>("workbench_save_snapshot", {
        thread, id: selected.id, discard: false, ...(draftOwner ? { draftOwner } : {})
      });
      if (result && snapshot === selected) snapshot = undefined;
      return result;
    }
    const prefix = "data:image/png;base64,";
    if (!dataUrl.startsWith(prefix)) throw new Error("请选择有效的 PNG 草图。");
    return tauriInvoke<{ path: string; previewToken?: string } | null>("workbench_save_sketch",
      { base64: dataUrl.slice(prefix.length) }, { headers: {
        "X-Workbench-Thread": thread,
        ...(draftOwner ? { "X-Workbench-Draft-Owner": encodeURIComponent(draftOwner) } : {})
      } });
  }
  const bridge: TuyanDesktopBridge = {
    platform,
    confirmCollaboration(threadId, input) {
      return tauriInvoke("workbench_confirm_collaboration", { threadId, input });
    },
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
    async selectConversationFiles(kind: "files" | "folders" = "files"): Promise<string[]> {
      const thread = activeThreadId;
      const rows = await tauriInvoke<Array<{ path?: string }>>("workbench_pick_attachments", {
        kind: kind === "folders" ? "folder" : "file",
        thread
      });
      if (thread !== activeThreadId) return [];
      return Array.isArray(rows)
        ? rows.map(row => row?.path).filter((item): item is string => typeof item === "string" && item.length > 0)
        : [];
    },
    async selectDraftAttachments(kind, owner) {
      await confirmSelection("");
      const rows = await tauriInvoke<Array<{ path: string; previewToken?: string }>>("workbench_pick_attachments", {
        kind: kind === "folders" ? "folder" : "file", thread: "", draftOwner: owner
      });
      return activeThreadId === "" ? rows : [];
    },
    async importClipboardAttachment(file, threadId) {
      const name = file.name || "粘贴文件";
      if (!file.size || file.size > MAX_PASTED_FILE_BYTES) {
        throw new Error(`剪贴板文件「${name}」为空或超过 25 MB，请改用「文件和图片」选择本机文件。`);
      }
      const bytes = new Uint8Array(await file.arrayBuffer());
      await confirmSelection(threadId);
      // WebKit can fall back to JSON IPC. Base64 keeps the fallback bounded.
      const chunks: string[] = [];
      const chunkSize = 24 * 1024;
      for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        chunks.push(btoa(String.fromCharCode(...bytes.subarray(offset, offset + chunkSize))));
      }
      const result = await tauriInvoke<{ path: string; name: string; type: "localImage" | "mention" }>(
        "workbench_import_clipboard_attachment", { base64: chunks.join("") }, { headers: {
          "X-Workbench-Thread": threadId,
          "X-Workbench-Attachment-Name": encodeURIComponent(name),
          "X-Workbench-Attachment-Type": file.type,
        } },
      );
      return { path: result.path, name: result.name, type: result.type };
    },
    async listSnapshotWindows() {
      const thread = activeThreadId;
      const revision = ++snapshotRevision;
      snapshotThread = thread;
      snapshot = undefined;
      await confirmSelection(thread);
      if (revision !== snapshotRevision) return [];
      const windows = await tauriInvoke<Array<{ token: string; name: string }>>("workbench_list_snapshot_windows", { thread });
      return revision === snapshotRevision && thread === activeThreadId ? windows : [];
    },
    async captureSnapshotWindow(token) {
      const thread = snapshotThread;
      const revision = snapshotRevision;
      if (thread === undefined) throw new Error("请先选择应用窗口。");
      await confirmSelection(thread);
      if (revision !== snapshotRevision) throw new Error("快照选择已取消，请重新选择。");
      const preview = await tauriInvoke<{ id: string; png: string } | null>("workbench_capture_snapshot", { thread, token });
      if (!preview || revision !== snapshotRevision || thread !== activeThreadId) throw new Error("窗口已变化，请重新选择。");
      const url = `data:image/png;base64,${preview.png}`;
      snapshot = { id: preview.id, thread, url };
      return url;
    },
    async cancelSnapshotSelection() {
      const thread = snapshotThread;
      ++snapshotRevision;
      snapshot = undefined;
      snapshotThread = undefined;
      if (thread !== undefined && thread === activeThreadId) {
        await tauriInvoke("workbench_cancel_snapshot_selection", { thread });
      }
    },
    async saveConversationImage(dataUrl, kind) {
      const result = await saveImage(dataUrl, kind);
      return result?.path ?? null;
    },
    async saveDraftConversationImage(dataUrl, kind, owner) {
      await confirmSelection("");
      return saveImage(dataUrl, kind, owner);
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
