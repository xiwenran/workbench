import { contextBridge, ipcRenderer } from "electron";

import type { AppSettings } from "../../../packages/core/src/index.js";
import type { SkillRunProgress, WorkbenchApi } from "./shared/contracts.js";

// skill:progress 回调 → ipcRenderer listener 映射
const skillProgressListeners = new Map<
  (data: SkillRunProgress) => void,
  (event: Electron.IpcRendererEvent, data: SkillRunProgress) => void
>();

const api: WorkbenchApi = {
  bootstrap: () => ipcRenderer.invoke("workbench:bootstrap"),
  saveSettings: (input: AppSettings) => ipcRenderer.invoke("workbench:save-settings", input),
  createProject: (input) => ipcRenderer.invoke("workbench:create-project", input),
  createProjectGroup: (input) => ipcRenderer.invoke("workbench:create-project-group", input),
  renameProjectGroup: (input) => ipcRenderer.invoke("workbench:rename-project-group", input),
  deleteProjectGroup: (input) => ipcRenderer.invoke("workbench:delete-project-group", input),
  moveProjectToGroup: (input) => ipcRenderer.invoke("workbench:move-project-to-group", input),
  listProjectGroups: () => ipcRenderer.invoke("workbench:list-project-groups"),
  runDemoFlow: (input) => ipcRenderer.invoke("workbench:run-demo-flow", input),
  seedDemoProject: (projectId) => ipcRenderer.invoke("workbench:seed-demo-project", projectId),
  ingestSource: (input) => ipcRenderer.invoke("workbench:ingest-source", input),
  exportHtml: (input) => ipcRenderer.invoke("workbench:export-html", input),
  exportPptx: (input) => ipcRenderer.invoke("workbench:export-pptx", input),
  translateProject: (input) => ipcRenderer.invoke("workbench:translate-project", input),
  generateVisual: (input) => ipcRenderer.invoke("workbench:generate-visual", input),
  runVendoredSkill: (input) => ipcRenderer.invoke("workbench:run-vendored-skill", input),
  listVisualCatalogs: () => ipcRenderer.invoke("workbench:list-visual-catalogs"),
  runCatalogVisualSkill: (input) => ipcRenderer.invoke("workbench:run-catalog-visual-skill", input),
  generateTestImage: (input) => ipcRenderer.invoke("workbench:generate-test-image", input),
  enhanceContent: (input) => ipcRenderer.invoke("workbench:enhance-content", input),
  publishToPlatform: (input) => ipcRenderer.invoke("workbench:publish-to-platform", input),
  compressImage: (input) => ipcRenderer.invoke("workbench:compress-image", input),
  smokeTestImagineRunner: () => ipcRenderer.invoke("workbench:smoke-test-imagine-runner"),
  registerExtension: (url) => ipcRenderer.invoke("workbench:register-extension", url),
  pickMarkdownFile: () => ipcRenderer.invoke("workbench:pick-markdown-file"),
  pickProjectDirectory: () => ipcRenderer.invoke("workbench:pick-project-directory"),
  readTextFile: (filePath) => ipcRenderer.invoke("workbench:read-text-file", filePath),
  revealPath: (filePath) => ipcRenderer.invoke("workbench:reveal-path", filePath),
  openExternal: (url) => ipcRenderer.invoke("workbench:open-external", url),
  importVendoredBaoyuSkills: (sourceRoot) =>
    ipcRenderer.invoke("workbench:import-vendored-baoyu-skills", sourceRoot),
  importVendoredBaoyuImageGen: (sourceRoot) =>
    ipcRenderer.invoke("workbench:import-vendored-baoyu-image-gen", sourceRoot),
  // Skill 系统
  syncSkills: () => ipcRenderer.invoke("workbench:sync-skills"),
  listSkills: () => ipcRenderer.invoke("workbench:list-skills"),
  runSkill: (input) => ipcRenderer.invoke("workbench:run-skill", input),
  onSkillProgress: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, data: SkillRunProgress) => callback(data);
    skillProgressListeners.set(callback, listener);
    ipcRenderer.on("skill:progress", listener);
  },
  offSkillProgress: (callback) => {
    const listener = skillProgressListeners.get(callback);
    if (listener) {
      ipcRenderer.removeListener("skill:progress", listener);
      skillProgressListeners.delete(callback);
    }
  },
};

contextBridge.exposeInMainWorld("contentWorkbench", api);
contextBridge.exposeInMainWorld("workbenchApi", api);
