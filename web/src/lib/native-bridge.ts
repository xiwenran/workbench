export type RongjingOutputScope =
  | "batch-output"
  | "office-output"
  | "collage-output"
  | "ai-output"
  | "dewatermark-output"
  | "video-output";

export type ImportedPresentationResult =
  | { cancelled: true }
  | { project: string; group: string; files: Array<{ sourceId: string; name: string }> };

/** 桌面宿主提供的最小原生能力；浏览器和旧 Swift 入口继续走网页路径。 */
export interface TuyanDesktopBridge {
  onRuntimeComponentsChanged?(listener: (snapshot: import("@core/runtime-component-types.js").RuntimeComponentsSnapshot) => void): () => void;
  credentialMigrationStatus?(): Promise<{ pending: Array<{ id: string; label: string }> }>;
  migrateCredentials?(): Promise<{ cancelled: boolean; migrated: string[]; skipped: string[]; failed: Array<{ label: string; error: string }> }>;
  confirmCollaboration?(threadId: string, input: import("@core/conversation-types.js").CollaborationConfirmInput): Promise<import("@core/conversation-types.js").CollaborationConfirmResult | null | { rejected: true; error: string }>;
  readonly platform?: string;
  copyText?(text: string): Promise<void>;
  selectDirectory(title?: string, defaultPath?: string, rongjingScope?: RongjingOutputScope): Promise<string | null>;
  pathExists?(target: string, directory?: boolean): Promise<boolean>;
  rongjingExportDirectory?(scope: RongjingOutputScope): Promise<string | null>;
  importRongjingPresentation?(projectId: string, runId?: string): Promise<ImportedPresentationResult | null>;
  revealRongjingOutput?(options: { projectId?: string | null; slot?: RongjingOutputScope; directory: string }): Promise<void>;
  selectInput?(options: { mode: "files" | "directory"; title?: string; defaultPath?: string; accept?: string; multiple?: boolean; maxBytes?: number; rongjingScope?: "batch-input" | "office-input" }): Promise<{ directory: string | null; files: { name: string; relativePath: string; data: Uint8Array }[] } | null>;
  selectConversationFiles?(kind?: "files" | "folders"): Promise<string[]>;
  selectDraftAttachments?(kind: "files" | "folders", owner: string): Promise<Array<{ path: string; previewToken?: string }>>;
  clipboardFilePath?(file: File): string;
  saveClipboardFile?(name: string, mime: string, data: Uint8Array): Promise<string>;
  importClipboardAttachment?(file: File, threadId: string): Promise<{ path: string; name: string; type: "localImage" | "mention" }>;
  saveConversationImage?(dataUrl: string, kind: "sketch" | "snapshot"): Promise<string | null>;
  saveDraftConversationImage?(dataUrl: string, kind: "sketch" | "snapshot", owner: string): Promise<{ path: string; previewToken?: string } | null>;
  listSnapshotWindows?(): Promise<Array<{ token: string; name: string }>>;
  captureSnapshotWindow?(token: string): Promise<string>;
  cancelSnapshotSelection?(): Promise<void>;
  requestMicrophone?(): Promise<boolean>;
  copyCloudPublisherInstallInstructions?(): Promise<void>;
  openExternal(url: string): Promise<void>;
  revealPath(filePath: string): Promise<void>;
}

declare global {
  interface Window {
    readonly tuyanDesktop?: Readonly<TuyanDesktopBridge>;
  }
}

export function getNativeBridge(): Readonly<TuyanDesktopBridge> | undefined {
  if (typeof window === "undefined") return undefined;
  if (window.top !== window) return undefined;
  // preload 只为本机服务启用；实际调用仍由主进程核对窗口、主 frame 和来源。
  if (window.location.protocol !== "http:" || window.location.hostname !== "127.0.0.1" || !window.location.port) {
    return undefined;
  }
  return window.tuyanDesktop;
}

/** 仅桌面顶层文档把外部网页链接交给系统浏览器；本地导航和下载保持原样。 */
export function installNativeExternalLinks(): (() => void) | undefined {
  const native = getNativeBridge();
  if (!native) return undefined;
  const onClick = (event: MouseEvent) => {
    if (event.defaultPrevented || event.button > 0) return;
    const anchor = (event.target as Element | null)?.closest?.("a[href]");
    if (!anchor || anchor.hasAttribute("download")) return;
    let url: URL;
    try { url = new URL(anchor.getAttribute("href")!, window.location.href); }
    catch { return; }
    if (!["http:", "https:"].includes(url.protocol) || url.origin === window.location.origin) return;
    event.preventDefault();
    void native.openExternal(url.href).catch(() => window.alert("无法打开外部页面，请稍后重试。"));
  };
  window.document.addEventListener("click", onClick);
  return () => window.document.removeEventListener("click", onClick);
}
