import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { app, BrowserWindow, dialog, ipcMain, safeStorage, shell } from "electron";

import {
  WorkbenchService,
  importBaoyuSkillsFromLocalCheckout,
  importBaoyuImageGenFromLocalCheckout
} from "../../../packages/core/src/index.js";
import type { AppSettings } from "../../../packages/core/src/types.js";

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const isDev = !app.isPackaged;
let service: WorkbenchService | null = null;

// ── safeStorage 加解密 ──────────────────────────────────────────────────────
// macOS: 密钥使用系统 Keychain 加密；Windows: DPAPI；Linux: libsecret
// 磁盘上的 settings.json 中 apiKey 以 "enc:<base64>" 形式存储

const ENC_PREFIX = "enc:";

function encryptApiKey(plain: string): string {
  if (!plain) return plain;
  if (!safeStorage.isEncryptionAvailable()) return plain;
  const buf = safeStorage.encryptString(plain);
  return ENC_PREFIX + buf.toString("base64");
}

function decryptApiKey(stored: string): string {
  if (!stored || !stored.startsWith(ENC_PREFIX)) return stored;
  const buf = Buffer.from(stored.slice(ENC_PREFIX.length), "base64");
  return safeStorage.decryptString(buf);
}

function encryptSettings(settings: AppSettings): AppSettings {
  return {
    ...settings,
    providers: settings.providers.map((p) => ({
      ...p,
      apiKey: p.apiKey ? encryptApiKey(p.apiKey) : p.apiKey
    })),
    imageProviders: settings.imageProviders.map((p) => ({
      ...p,
      apiKey: p.apiKey ? encryptApiKey(p.apiKey) : p.apiKey
    }))
  };
}

function decryptSettings(settings: AppSettings): AppSettings {
  return {
    ...settings,
    providers: settings.providers.map((p) => ({
      ...p,
      apiKey: p.apiKey ? decryptApiKey(p.apiKey) : p.apiKey
    })),
    imageProviders: settings.imageProviders.map((p) => ({
      ...p,
      apiKey: p.apiKey ? decryptApiKey(p.apiKey) : p.apiKey
    }))
  };
}

function getService() {
  if (!service) {
    throw new Error("Workbench service is not ready yet");
  }

  return service;
}

function createWorkbenchService() {
  const defaultProjectRoot = path.join(app.getPath("documents"), "Content Workbench Projects");
  service = new WorkbenchService({
    appDataDir: app.getPath("userData"),
    projectsRoot: defaultProjectRoot,
    // isDev: 使用项目根目录；打包后: vendor 放在 Resources/ 下（extraResources）
    workspaceRoot: isDev ? process.cwd() : process.resourcesPath,
    decryptApiKey,
    environmentCandidates: {
      bun: ["/opt/homebrew/bin/bun", "/usr/local/bin/bun", "/usr/bin/bun"],
      node: [process.execPath, "/opt/homebrew/bin/node", "/usr/local/bin/node"],
      chrome: [
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Chromium.app/Contents/MacOS/Chromium"
      ]
    }
  });
}

async function ensureDefaultSettings() {
  const defaultProjectRoot = path.join(app.getPath("documents"), "Content Workbench Projects");
  const settings = await getService().loadSettings();
  if (settings.projectRoot) {
    return;
  }

  await getService().saveSettings({
    projectRoot: defaultProjectRoot,
    providers: settings.providers,
    imageProviders: settings.imageProviders,
    imagineRunner: settings.imagineRunner,
    extensions: settings.extensions
  });
}

function manifestUrlFromBase(baseUrl: string) {
  const normalized = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  return new URL("manifest", normalized).toString();
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1560,
    height: 980,
    minWidth: 1180,
    minHeight: 760,
    titleBarStyle: "hiddenInset",
    backgroundColor: "#ffffff",
    webPreferences: {
      preload: path.join(currentDir, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });

  if (isDev) {
    void win.loadURL("http://localhost:5273");
  } else {
    void win.loadFile(path.resolve(currentDir, "../renderer/index.html"));
  }
}

ipcMain.handle("workbench:bootstrap", async () => {
  await ensureDefaultSettings();
  const state = await getService().getBootstrapState();
  const groups = await getService().listProjectGroups();
  // 解密 settings 中的 apiKey 再传给 renderer（renderer 显示明文，用户可编辑）
  return { ...state, groups, settings: decryptSettings(state.settings) };
});

ipcMain.handle("workbench:save-settings", async (_event, input: AppSettings) => {
  // renderer 传来的是明文 apiKey，加密后再持久化
  const saved = await getService().saveSettings(encryptSettings(input));
  return decryptSettings(saved);
});

ipcMain.handle("workbench:create-project", async (_event, input) => {
  return getService().createProject(input);
});

ipcMain.handle("workbench:create-project-group", async (_event, input: { name: string }) => {
  return getService().createProjectGroup(input.name);
});

ipcMain.handle("workbench:rename-project-group", async (_event, input: { id: string; name: string }) => {
  return getService().renameProjectGroup(input.id, input.name);
});

ipcMain.handle("workbench:delete-project-group", async (_event, input: { id: string }) => {
  return getService().deleteProjectGroup(input.id);
});

ipcMain.handle(
  "workbench:move-project-to-group",
  async (_event, input: { projectId: string; groupId: string | null }) => {
    return getService().moveProjectToGroup(input.projectId, input.groupId);
  }
);

ipcMain.handle("workbench:list-project-groups", async () => {
  return getService().listProjectGroups();
});

ipcMain.handle("workbench:run-demo-flow", async (_event, input) => {
  return getService().runDemoFlow(input);
});

ipcMain.handle("workbench:seed-demo-project", async (_event, projectId: string) => {
  return getService().seedDemoProject(projectId);
});

ipcMain.handle("workbench:ingest-source", async (_event, input) => {
  return getService().ingestSource(input);
});

ipcMain.handle("workbench:export-html", async (_event, input) => {
  return getService().exportHtml(input);
});

ipcMain.handle("workbench:export-pptx", async (_event, input) => {
  return getService().exportPptx(input);
});

ipcMain.handle("workbench:translate-project", async (_event, input) => {
  return getService().translateProject(input);
});

ipcMain.handle("workbench:generate-visual", async (_event, input) => {
  return getService().generateVisual(input);
});

ipcMain.handle("workbench:run-vendored-skill", async (_event, input) => {
  return getService().runVendoredSkill(input);
});

ipcMain.handle("workbench:list-visual-catalogs", async () => {
  return getService().listVisualCatalogs();
});

ipcMain.handle("workbench:run-catalog-visual-skill", async (_event, input) => {
  return getService().runCatalogVisualSkill(input);
});

ipcMain.handle("workbench:generate-test-image", async (_event, input) => {
  return getService().generateTestImage(input);
});

ipcMain.handle("workbench:enhance-content", async (_event, input) => {
  return getService().enhanceContent(input);
});

ipcMain.handle("workbench:publish-to-platform", async (_event, input) => {
  return getService().publishToPlatform(input);
});

ipcMain.handle("workbench:compress-image", async (_event, input) => {
  return getService().compressImage(input);
});

ipcMain.handle("workbench:smoke-test-imagine-runner", async () => {
  return getService().smokeTestImagineRunner();
});

ipcMain.handle("workbench:register-extension", async (_event, url: string) => {
  await getService().registerExtension({
    url,
    loader: async () => {
      const response = await fetch(manifestUrlFromBase(url));
      if (!response.ok) {
        throw new Error(`Failed to load manifest from ${url}: ${response.status}`);
      }

      return response.json();
    }
  });
});

ipcMain.handle("workbench:pick-markdown-file", async () => {
  const result = await dialog.showOpenDialog({
    properties: ["openFile"],
    filters: [
      { name: "Markdown", extensions: ["md", "markdown", "txt"] }
    ]
  });

  if (result.canceled || result.filePaths.length === 0) {
    return null;
  }

  const filePath = result.filePaths[0]!;
  const content = await fs.readFile(filePath, "utf8");
  return {
    path: filePath,
    content
  };
});

ipcMain.handle("workbench:pick-project-directory", async () => {
  const result = await dialog.showOpenDialog({
    properties: ["openDirectory", "createDirectory"]
  });

  if (result.canceled || result.filePaths.length === 0) {
    return null;
  }

  return {
    path: result.filePaths[0]!
  };
});

ipcMain.handle("workbench:read-text-file", async (_event, filePath: string) => {
  return fs.readFile(filePath, "utf8");
});

ipcMain.handle("workbench:reveal-path", async (_event, filePath: string) => {
  const stat = await fs.stat(filePath).catch(() => null);
  if (!stat) {
    throw new Error(`Path not found: ${filePath}`);
  }

  if (stat.isDirectory()) {
    await shell.openPath(filePath);
    return;
  }

  shell.showItemInFolder(filePath);
});

ipcMain.handle("workbench:open-external", async (_event, url: string) => {
  // 只允许 https:// 协议，防御 file:// / javascript: 等注入
  if (!url.startsWith("https://")) {
    throw new Error(`openExternal: 不支持的协议 — ${url.slice(0, 40)}`);
  }
  await shell.openExternal(url);
});

ipcMain.handle("workbench:import-vendored-baoyu-image-gen", async (_event, sourceRoot: string) => {
  return importBaoyuImageGenFromLocalCheckout({
    sourceRoot,
    workspaceRoot: process.cwd()
  });
});

ipcMain.handle("workbench:import-vendored-baoyu-skills", async (_event, sourceRoot: string) => {
  return importBaoyuSkillsFromLocalCheckout({
    sourceRoot,
    workspaceRoot: process.cwd()
  });
});

ipcMain.handle("workbench:sync-skills", async () => {
  return getService().syncSkills();
});

ipcMain.handle("workbench:list-skills", async () => {
  return getService().listSkills();
});

ipcMain.handle("workbench:run-skill", async (event, input: { skillId: string; projectId: string }) => {
  return getService().runSkill({
    ...input,
    onProgress: (progress) => {
      event.sender.send("skill:progress", progress);
    },
  });
});

app.whenReady().then(async () => {
  createWorkbenchService();
  await ensureDefaultSettings();
  createWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});
