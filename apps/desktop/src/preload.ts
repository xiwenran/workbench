import { contextBridge, ipcRenderer, webUtils } from "electron";

contextBridge.exposeInMainWorld("tuyanDesktop", Object.freeze({
  platform: process.platform,
  copyText: (text: string): Promise<void> => ipcRenderer.invoke("tuyan:copy-text", text),
  onRuntimeComponentsChanged: (listener: (snapshot: import('../../../packages/core/src/runtime-component-types.js').RuntimeComponentsSnapshot) => void): (() => void) => {
    const receive = (_event: Electron.IpcRendererEvent, snapshot: import('../../../packages/core/src/runtime-component-types.js').RuntimeComponentsSnapshot) => listener(snapshot);
    ipcRenderer.on('tuyan:runtime-components-changed', receive);
    return () => { ipcRenderer.removeListener('tuyan:runtime-components-changed', receive); };
  },
  computerUseStatus: (): Promise<import('../../../packages/core/src/computer-use-types.js').ComputerUseStatus> => ipcRenderer.invoke('tuyan:computer-use-status'),
  setComputerUseEnabled: (enabled: boolean): Promise<import('../../../packages/core/src/computer-use-types.js').ComputerUseStatus> => ipcRenderer.invoke('tuyan:computer-use-enabled', enabled),
  openComputerUsePermissions: (kind: 'accessibility' | 'screen'): Promise<void> => ipcRenderer.invoke('tuyan:computer-use-permissions', kind),
  credentialMigrationStatus: (): Promise<import('./credential-migration.js').MigrationSummary> => ipcRenderer.invoke('tuyan:credential-migration-status'),
  migrateCredentials: (): Promise<import('./credential-migration.js').MigrationResult> => ipcRenderer.invoke('tuyan:migrate-credentials'),
  confirmCollaboration: (threadId: string, input: import("../../../packages/core/src/conversation-types.js").CollaborationConfirmInput): Promise<import("../../../packages/core/src/conversation-types.js").CollaborationConfirmResult | null | { rejected: true; error: string }> => ipcRenderer.invoke("tuyan:confirm-collaboration", threadId, input),
  selectDirectory: (title?: string, defaultPath?: string, rongjingScope?: "batch-output" | "office-output"): Promise<string | null> => ipcRenderer.invoke("tuyan:select-directory", title, defaultPath, rongjingScope),
  pathExists: (target: string, directory?: boolean): Promise<boolean> => ipcRenderer.invoke("tuyan:path-exists", target, directory),
  rongjingExportDirectory: (scope: "batch-output" | "office-output"): Promise<string | null> => ipcRenderer.invoke("tuyan:rongjing-export-directory", scope),
  selectInput: (options: { mode: "files" | "directory"; title?: string; defaultPath?: string; accept?: string; multiple?: boolean; maxBytes?: number; rongjingScope?: "batch-input" | "office-input" }) => ipcRenderer.invoke("tuyan:select-input", options),
  selectConversationFiles: (kind: "files" | "folders" = "files"): Promise<string[]> => ipcRenderer.invoke("tuyan:select-conversation-files", kind),
  clipboardFilePath: (file: File): string => webUtils.getPathForFile(file),
  saveClipboardFile: (name: string, mime: string, data: Uint8Array): Promise<string> => ipcRenderer.invoke("tuyan:save-clipboard-file", name, mime, data),
  saveConversationImage: (dataUrl: string, kind: "sketch" | "snapshot"): Promise<string | null> => ipcRenderer.invoke("tuyan:save-conversation-image", dataUrl, kind),
  listSnapshotWindows: (): Promise<Array<{ token: string; name: string }>> => ipcRenderer.invoke("tuyan:list-snapshot-windows"),
  captureSnapshotWindow: (token: string): Promise<string> => ipcRenderer.invoke("tuyan:capture-snapshot-window", token),
  cancelSnapshotSelection: (): Promise<void> => ipcRenderer.invoke("tuyan:cancel-snapshot-selection"),
  requestMicrophone: (): Promise<boolean> => ipcRenderer.invoke("tuyan:request-microphone"),
  copyCloudPublisherInstallInstructions: (): Promise<void> => ipcRenderer.invoke("tuyan:copy-cloud-publisher-install"),
  openExternal: (url: string): Promise<void> => ipcRenderer.invoke("tuyan:open-external", url),
  revealPath: (filePath: string): Promise<void> => ipcRenderer.invoke("tuyan:reveal-path", filePath),
}));
