import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("tuyanDesktop", Object.freeze({
  selectDirectory: (): Promise<string | null> => ipcRenderer.invoke("tuyan:select-directory"),
  selectConversationFiles: (): Promise<string[]> => ipcRenderer.invoke("tuyan:select-conversation-files"),
  requestMicrophone: (): Promise<boolean> => ipcRenderer.invoke("tuyan:request-microphone"),
  openExternal: (url: string): Promise<void> => ipcRenderer.invoke("tuyan:open-external", url),
  revealPath: (filePath: string): Promise<void> => ipcRenderer.invoke("tuyan:reveal-path", filePath),
}));
