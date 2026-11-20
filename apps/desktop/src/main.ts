import electron from "electron";
import { DesktopComputerUse } from './computer-use.js';
import type { ComputerUseMcpConnection } from '../../../packages/core/src/computer-use-types.js';
import { storageError } from '../../../packages/core/src/provider-storage-error.js';
import { IntegrationSecretStore, UnifiedProviderSecretStore } from './provider-secret-store.js';
import { applyDesktopProfile, desktopServiceEnvironment, prepareDesktopProfile } from './desktop-profile.js';
import { CredentialMigration } from './credential-migration.js';
import fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { absoluteFilePath, externalUrl, headersForServiceOrigin, isTrustedSender, readyMessage } from "./security.js";
import { stopService } from "./lifecycle.js";
import { SnapshotConsent } from "./snapshot-consent.js";
import { DesktopCollaborationConsent, CollaborationSubmissionError } from "./collaboration-consent.js";
import { AutomaticControllerHandoff } from "./automatic-controller-handoff.js";
import type { CollaborationConfirmInput, CollaborationPreview, CollaborationConfirmResult } from "../../../packages/core/src/conversation-types.js";
import { conversationImageBytes, conversationImageTarget } from "../../../packages/core/src/conversation-image-input.js";
import { clipboardFileContent, saveClipboardFile } from "./clipboard-file.js";
import { getCloudPublisherInstallation } from "../../../packages/core/src/cloud-publisher-install.js";
import { loadDesktopComponents, dispatchRuntimeComponentRequest, prepareOptionalComputerUse } from './runtime-components.js';
import type { RuntimeComponentManager } from '../../../packages/core/src/runtime-component-manager.js';
import { createComponentFetch } from './component-fetch.js';
import { PerformanceDiagnostics } from './performance-diagnostics.js';
import { PerformanceSampler } from './performance-sampler.js';
import { publishingCliPath, startPublishingCli } from './publishing-cli.js';
import { RongjingDirectories, rongjingDirectorySlot } from "../../../packages/core/src/rongjing-directories.js";

const { app, BrowserWindow, desktopCapturer, dialog, ipcMain, Menu, shell, utilityProcess, clipboard, nativeImage, systemPreferences, net } = electron;
// Resolve the OS vault only when explicitly migrating old encrypted records.
const legacyEncryption = {
  isEncryptionAvailable: () => electron.safeStorage.isEncryptionAvailable(),
  getSelectedStorageBackend: () => electron.safeStorage.getSelectedStorageBackend?.() ?? 'unknown',
  encryptString: (value: string) => electron.safeStorage.encryptString(value),
  decryptString: (value: Buffer) => electron.safeStorage.decryptString(value),
};
const dist = path.dirname(fileURLToPath(import.meta.url));
// 仅本工作台进程及其驱动关闭上游匿名统计，不改用户机器上的全局偏好。
process.env.CUA_DRIVER_RS_TELEMETRY_ENABLED = "false";
process.env.CUA_TELEMETRY_ENABLED = "false";
process.env.CUA_DRIVER_RS_UPDATE_CHECK = "false";
let window: Electron.BrowserWindow | undefined;
let service: Electron.UtilityProcess | undefined;
let serviceExited = false;
let performanceServicePid:number|undefined;
let origin: string | undefined;
let nonce = "";
let publishingCli: Awaited<ReturnType<typeof startPublishingCli>> | undefined;
let quitting = false;
let automaticControllerHandoff: AutomaticControllerHandoff | undefined;
let startupTimer: NodeJS.Timeout | undefined;
let microphoneAllowedUntil = 0;
let computerUse: DesktopComputerUse | undefined;
let runtimeComponents: RuntimeComponentManager | undefined;
let computerUseReset: Promise<void> = Promise.resolve();
let computerUseReady: Promise<void> = Promise.resolve();
const computerUseRequests = new Map<string, { resolve(): void; reject(error: Error): void; timer: NodeJS.Timeout }>();
function configureComputerUse(connection: ComputerUseMcpConnection | null): Promise<void> {
  const child = service;
  if (!child || serviceExited) return Promise.reject(new Error("电脑操作所需的工作台服务尚未就绪"));
  const id = randomUUID();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { computerUseRequests.delete(id); reject(new Error("电脑操作连接配置超时")); }, 20000);
    computerUseRequests.set(id, { resolve, reject, timer });
    try { child.postMessage({ type: "computer-use-configure", id, connection }); }
    catch (error) { clearTimeout(timer); computerUseRequests.delete(id); reject(error as Error); }
  });
}
const snapshotConsent = new SnapshotConsent();
const collaborationConsent = new DesktopCollaborationConsent();
let snapshotRevision = 0;

async function prepareProtectionCheck(appPath: string, resourcesPath: string, argument: string | undefined, protectedPackage: boolean): Promise<string | undefined> {
  if (!argument) return undefined;
  if (!protectedPackage) throw new Error("隔离检查仅适用于保护候选包");
  const checkRoot = argument.slice("--protection-check-root=".length);
  const candidateRoot = path.resolve(resourcesPath, "../../../../..");
  const info = JSON.parse(await fs.readFile(path.join(appPath, "build-info.json"), "utf8"));
  if (!path.isAbsolute(checkRoot) || info.protection !== "phase1" || path.basename(candidateRoot) !== info.runId ||
      path.basename(path.dirname(candidateRoot)) !== "protection" || path.basename(path.dirname(path.dirname(candidateRoot))) !== ".tmp" ||
      checkRoot !== path.join(candidateRoot, "work/runtime-check") || await fs.realpath(candidateRoot) !== candidateRoot) throw new Error("隔离检查目录必须属于本保护候选 run-id");
  await fs.mkdir(checkRoot, { recursive: true });
  if (await fs.realpath(checkRoot) !== checkRoot) throw new Error("隔离检查目录不能通过链接指向其他目录");
  for (const directory of ["userData", "appData", "projects"]) {
    const target = path.join(checkRoot, directory);
    await fs.mkdir(target, { recursive: true });
    if (await fs.realpath(target) !== target) throw new Error("隔离检查子目录不能通过链接指向其他目录");
  }
  const codexHome = path.join(checkRoot, "appData/codex");
  await fs.mkdir(codexHome, { recursive: true });
  if (await fs.realpath(codexHome) !== codexHome) throw new Error("隔离引擎目录不能通过链接指向其他目录");
  return checkRoot;
}
const protectedPackage = app.isPackaged && app.getAppPath().endsWith(".asar");
const buildInfo = app.isPackaged ? JSON.parse(await fs.readFile(path.join(app.getAppPath(), 'build-info.json'), 'utf8')) : undefined;
const checkRoot = await prepareProtectionCheck(app.getAppPath(), process.resourcesPath, process.argv.find((value) => value.startsWith("--protection-check-root=")), protectedPackage);
const desktopProfile = await prepareDesktopProfile({ isPackaged: app.isPackaged,
  buildInfo,
  home: os.homedir(), systemAppData: app.getPath('appData'), documents: app.getPath('documents'),
  platform: process.platform, protectionCheckRoot: checkRoot });
applyDesktopProfile(app, desktopProfile);
// The CLI endpoint and application state have exactly one writer per profile.
if (!app.requestSingleInstanceLock()) app.exit(0);
const performanceLog = new PerformanceDiagnostics(
  path.join(desktopProfile.appData, 'diagnostics/performance'),
  { version: app.getVersion(), commit: buildInfo?.commit, platform: process.platform },
  Date.now, undefined, () => app.hasSingleInstanceLock()
);
const performanceSampler = new PerformanceSampler(performanceLog, () => app.getAppMetrics());
function errorPage(message: string): void {
  automaticControllerHandoff?.stop(); automaticControllerHandoff = undefined;
  void publishingCli?.close(); publishingCli = undefined;
  origin = undefined;
  nonce = "";
  const safe = message.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
  void window?.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>工作台</title><style>body{font:16px system-ui;background:#f8f7f4;padding:64px;color:#34312d}h1{font-size:24px}p{line-height:1.8;white-space:pre-wrap}</style><h1>工作台暂时无法启动</h1><p>${safe}</p><p>请关闭应用后重新打开。</p>`)}`).then(() => window?.show());
}

function assertSender(event: Electron.IpcMainInvokeEvent): void {
  if (!window || !isTrustedSender(event, window.webContents, origin)) throw new Error("来源不受信任");
}

ipcMain.handle("tuyan:confirm-collaboration", async (event, threadId: string, input: CollaborationConfirmInput) => {
  let submitted = false;
  try {
  assertSender(event);
  const serviceOrigin = origin;
  const sessionNonce = nonce;
  if (!serviceOrigin || !sessionNonce) throw new Error("本地服务尚未就绪");
  const target = `${serviceOrigin}/api/conversations/${encodeURIComponent(threadId)}/collaboration`;
  const request = async <T,>(url: string, body?: unknown): Promise<T> => {
    assertSender(event);
    if (origin !== serviceOrigin || nonce !== sessionNonce) throw new Error("服务连接已变化");
    if (body) submitted = true;
    const response = await fetch(url, { method: body ? "POST" : "GET", redirect: "error", headers: { "X-Tuyan-Session": sessionNonce, "Content-Type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const value = await response.json();
    if (!response.ok) throw Object.assign(new Error(value.error || `请求失败（${response.status}）`), { status: response.status });
    return value as T;
  };
  return await collaborationConsent.confirm(threadId, input, {
    readPreview: () => request<CollaborationPreview>(`${target}/previews/${encodeURIComponent(input.previewId)}`),
    ask: async preview => {
      assertSender(event);
      const label = preview.action === "controller-handoff" ? "确认移交主控" : preview.action === "executor-handoff" ? "确认交给新会话继续" : "确认创建并派发";
      const handoff = preview.handoff ? `\n接续现场：${preview.handoff.summary}\n下一步：${preview.handoff.nextStep}\n未确定操作：${preview.handoff.unresolvedOperations.join("\n") || "无登记项"}\n${preview.action === "controller-handoff" ? "新主控权限收窄到当前项目；源只读时保持只读；网络和外部服务关闭。" : "原执行回合已终止后才可转移执行责任。"}` : "";
      const result = await dialog.showMessageBox(window!, { type: "question", title: label, message: preview.contract.name,
        detail: `目标：${preview.contract.goal}\n执行目录：${preview.cwd}\n材料：${preview.contract.references.join("\n")}\n可改文件：${preview.contract.writableFiles.join("\n") || "只读"}\n完成条件：${preview.contract.completionCriteria.join("\n")}\n结果位置：${preview.contract.resultLocations.join("\n")}${handoff}`,
        buttons: [label, "取消"], defaultId: 1, cancelId: 1 });
      assertSender(event); return result.response === 0;
    },
    submit: signed => request<CollaborationConfirmResult>(`${target}/confirm`, signed),
  });
  } catch (error) {
    if (!submitted && !(error instanceof CollaborationSubmissionError) || error && typeof error === "object" && "status" in error && [400, 403, 409].includes(Number(error.status))) return { rejected: true, error: error instanceof Error ? error.message : String(error) };
    throw error;
  }
});

const allowedNativePaths = new Set<string>();
const rongjingDirectories = new RongjingDirectories(desktopProfile.appData);
function allowNativePath(target: string) { allowedNativePaths.add(path.resolve(target)); }
function isAllowedNativePath(target: string) {
  const resolved = path.resolve(target);
  if (allowedNativePaths.has(resolved)) return true;
  for (const allowed of allowedNativePaths) if (resolved === allowed || resolved.startsWith(allowed + path.sep)) return true;
  return false;
}
function defaultExistingPath(value: unknown) {
  return typeof value === "string" && path.isAbsolute(value) ? value : undefined;
}
ipcMain.handle("tuyan:rongjing-export-directory", async (event, scope: unknown) => {
  assertSender(event);
  const slot = rongjingDirectorySlot(scope);
  if (slot !== "batch-output" && slot !== "office-output") throw new Error("导出路径类型无效");
  return (await rongjingDirectories.get(slot)) ?? null;
});
ipcMain.handle("tuyan:select-directory", async (event, title: unknown, defaultPath?: unknown, scope?: unknown) => {
  assertSender(event);
  const slot = scope === undefined ? undefined : rongjingDirectorySlot(scope);
  if (slot && slot !== "batch-output" && slot !== "office-output") throw new Error("导出路径类型无效");
  const remembered = slot && await rongjingDirectories.get(slot);
  const result = await dialog.showOpenDialog(window!, { title: typeof title === "string" && title.length <= 40 ? title : "选择内容项目文件夹", defaultPath: defaultExistingPath(defaultPath) ?? remembered, properties: ["openDirectory", "createDirectory"] });
  const selected = result.canceled ? null : result.filePaths[0] ?? null;
  if (selected) {
    if (slot) await rongjingDirectories.remember(slot, selected);
    allowNativePath(selected);
  }
  return selected;
});
ipcMain.handle("tuyan:path-exists", async (event, target: unknown, directory?: unknown) => {
  assertSender(event);
  if (typeof target !== "string" || !path.isAbsolute(target)) return false;
  try { const info = await fs.stat(target); return directory !== true || info.isDirectory(); } catch { return false; }
});
ipcMain.handle("tuyan:select-input", async (event, options: unknown) => {
  assertSender(event);
  if (!options || typeof options !== "object") throw new Error("选择参数无效");
  const input = options as { mode?: unknown; title?: unknown; defaultPath?: unknown; accept?: unknown; multiple?: unknown; maxBytes?: unknown; rongjingScope?: unknown };
  if (input.mode !== "files" && input.mode !== "directory") throw new Error("选择类型无效");
  const slot = input.rongjingScope === undefined ? undefined : rongjingDirectorySlot(input.rongjingScope);
  if (slot && slot !== "batch-input" && slot !== "office-input") throw new Error("导入路径类型无效");
  const remembered = slot && await rongjingDirectories.get(slot);
  const maxBytes = Number.isInteger(input.maxBytes) && Number(input.maxBytes) > 0 ? Math.min(Number(input.maxBytes), 512 * 1024 * 1024) : 20 * 1024 * 1024;
  const title = typeof input.title === "string" && input.title.length <= 40 ? input.title : (input.mode === "directory" ? "选择文件夹" : "选择文件");
  const extensions = typeof input.accept === "string" ? [...new Set(input.accept.split(",").map(part => part.trim().replace(/^\./, "").toLowerCase()).filter(part => /^[a-z0-9]{1,8}$/.test(part)))] : [];
  const filters = extensions.length ? [{ name: "文件", extensions }] : undefined;
  const result = await dialog.showOpenDialog(window!, {
    title,
    defaultPath: remembered ?? defaultExistingPath(input.defaultPath),
    properties: input.mode === "directory" ? ["openDirectory"] : ["openFile", ...(input.multiple === false ? [] : ["multiSelections" as const])],
    filters,
  });
  if (result.canceled || !result.filePaths[0]) return null;
  const selected = result.filePaths.map(file => path.resolve(file));
  selected.forEach(allowNativePath);
  const imageExt = /\.(png|jpe?g|webp|bmp|tiff?)$/i;
  let listed: { name: string; relativePath: string; path: string }[] = [];
  async function walk(root: string, rel: string, depth: number) {
    const entries = await fs.readdir(root, { withFileTypes: true });
    const visible = entries.filter(entry => !entry.name.startsWith(".") && !entry.name.startsWith("~$"));
    for (const entry of visible) {
      if (entry.isDirectory()) {
        if (depth === 0) await walk(path.join(root, entry.name), entry.name, depth + 1);
        continue;
      }
      if (entry.isFile() && (extensions.length ? extensions.includes(path.extname(entry.name).slice(1).toLowerCase()) : imageExt.test(entry.name))) {
        listed.push({ name: entry.name, relativePath: rel ? `${rel}/${entry.name}` : entry.name, path: path.join(root, entry.name) });
      }
    }
  }
  if (input.mode === "directory") {
    const directory = selected[0]!;
    await walk(directory, path.basename(directory), 0);
    if (slot !== "office-input") {
      const grouped = listed.filter(item => path.dirname(item.path) !== directory);
      if (grouped.length) listed = grouped;
    }
  } else {
    for (const file of selected) listed.push({ name: path.basename(file), relativePath: path.basename(file), path: file });
  }
  const files = [];
  for (const item of listed) {
    if (!isAllowedNativePath(item.path)) continue;
    const stat = await fs.stat(item.path);
    if (!stat.isFile()) continue;
    if (stat.size > maxBytes) throw new Error(maxBytes > 20 * 1024 * 1024 ? "单个素材最多 512 MB" : "请选择 20 MB 以内的图片");
    files.push({ name: item.name, relativePath: item.relativePath, data: await fs.readFile(item.path) });
  }
  const directory = input.mode === "directory" ? selected[0]! : path.dirname(selected[0]!);
  if (slot && files.length) await rongjingDirectories.remember(slot, directory);
  return { directory, files };
});
ipcMain.handle("tuyan:open-external", async (event, url: unknown) => { assertSender(event); await shell.openExternal(externalUrl(url)); });
ipcMain.handle("tuyan:copy-text", async (event, value: unknown, ...extra: unknown[]) => {
  assertSender(event);
  if (extra.length || typeof value !== 'string' || Buffer.byteLength(value, 'utf8') > 4 * 1024 * 1024) throw new Error('复制内容须为 4 MB 以内的文本');
  await clipboard.writeText(value);
});
ipcMain.handle("tuyan:copy-cloud-publisher-install", (event, ...args: unknown[]) => {
  assertSender(event);
  if (args.length) throw new Error("安装说明复制不接收额外参数");
  const installation = getCloudPublisherInstallation();
  if (!installation.ready) throw new Error("云端安装下载入口尚未开放");
  clipboard.writeText(installation.instructions);
});
ipcMain.handle("tuyan:select-conversation-files", async (event, kind: unknown = "files") => {
  assertSender(event);
  if (kind !== "files" && kind !== "folders") throw new Error("附件选择类型无效");
  const result = await dialog.showOpenDialog(window!, { title: kind === "folders" ? "选择参考文件夹" : "选择会话参考文件或图片", properties: [kind === "folders" ? "openDirectory" : "openFile", "multiSelections"] });
  return result.canceled ? [] : result.filePaths;
});
ipcMain.handle("tuyan:save-clipboard-file", async (event, name: unknown, mime: unknown, data: unknown) => {
  assertSender(event);
  const content = clipboardFileContent(name, mime, data);
  if (typeof mime === "string" && mime.toLowerCase().startsWith("image/") &&
      !["image/png", "image/jpeg", "image/webp", "image/gif"].includes(mime.toLowerCase())) {
    if (!["image/tiff", "image/heic", "image/bmp"].includes(mime.toLowerCase())) throw new Error("此图片格式暂不支持粘贴，请改用 PNG、JPEG、WebP 或 GIF");
    const image = (() => { try { return nativeImage.createFromBuffer(Buffer.from(content.bytes)); }
      catch { throw new Error("此图片格式无法读取，请先转换为 PNG 图片"); } })();
    const size = image.getSize();
    if (image.isEmpty() || size.width > 8192 || size.height > 8192) throw new Error("此图片格式无法读取或尺寸过大，请先转换为 PNG 图片");
    data = image.toPNG();
    name = `${String(name)}.png`;
    mime = "image/png";
  }
  return saveClipboardFile(app.getPath("userData"), name, mime, data);
});
ipcMain.handle("tuyan:save-conversation-image", async (event, dataUrl: unknown, kind: unknown) => {
  assertSender(event);
  if (kind !== "sketch" && kind !== "snapshot") throw new Error("图片来源无效");
  const bytes = conversationImageBytes(dataUrl);
  const result = await dialog.showSaveDialog(window!, { title: "保存图片并附加到会话", defaultPath: path.join(app.getPath("documents"), `${kind}-${randomUUID()}.png`), filters: [{ name: "PNG 图片", extensions: ["png"] }] });
  if (result.canceled || !result.filePath) return null;
  assertSender(event);
  const proposed = conversationImageTarget(result.filePath);
  const target = conversationImageTarget(path.join(await fs.realpath(path.dirname(proposed)), path.basename(proposed)));
  const handle = await fs.open(target, "wx", 0o600);
  try { await handle.writeFile(bytes); }
  catch { throw new Error(`图片未完整保存，请检查文件：${target}。不会自动覆盖或重试。`); }
  finally { await handle.close(); }
  return target;
});
ipcMain.handle("tuyan:list-snapshot-windows", async (event) => {
  assertSender(event);
  const revision = ++snapshotRevision;
  snapshotConsent.clear();
  const confirmed = await dialog.showMessageBox(window!, { type: "question", title: "附加应用窗口快照", message: "允许工作台读取应用窗口列表和窗口预览，以选择一张快照？", detail: "仅保存你选择的窗口图片，不持续录屏。图片在你发送消息后才提供给 AI。系统可能要求屏幕录制权限。", buttons: ["允许本次选择", "取消"], defaultId: 1, cancelId: 1 });
  if (confirmed.response !== 0) return [];
  assertSender(event);
  if (revision !== snapshotRevision) return [];
  const sources = await desktopCapturer.getSources({ types: ["window"], thumbnailSize: { width: 0, height: 0 }, fetchWindowIcons: false });
  assertSender(event);
  if (revision !== snapshotRevision) return [];
  return snapshotConsent.list(sources.filter((source) => source.id !== window!.getMediaSourceId()));
});
ipcMain.handle("tuyan:cancel-snapshot-selection", (event) => { assertSender(event); ++snapshotRevision; snapshotConsent.clear(); });
ipcMain.handle("tuyan:capture-snapshot-window", async (event, token: unknown) => {
  assertSender(event);
  const revision = snapshotRevision;
  const id = snapshotConsent.consume(token);
  const sources = await desktopCapturer.getSources({ types: ["window"], thumbnailSize: { width: 1280, height: 900 }, fetchWindowIcons: false });
  const source = sources.find((entry) => entry.id === id);
  if (!source || source.thumbnail.isEmpty()) throw new Error("窗口已关闭或无法读取快照，请核对系统屏幕录制权限后重新选择。");
  assertSender(event);
  if (revision !== snapshotRevision) throw new Error("快照选择已取消，请重新选择。");
  return source.thumbnail.toDataURL();
});
ipcMain.handle("tuyan:request-microphone", async (event) => {
  assertSender(event);
  const result = await dialog.showMessageBox(window!, { type: "question", title: "语音会话", message: "允许工作台使用麦克风进行语音会话？", detail: "语音通过内置官方引擎发送到当前账户服务。结束会话后停止采集。", buttons: ["允许本次使用", "取消"], defaultId: 1, cancelId: 1 });
  microphoneAllowedUntil = result.response === 0 ? Date.now() + 60_000 : 0;
  return result.response === 0;
});
ipcMain.handle("tuyan:reveal-path", (event, filePath: unknown) => { assertSender(event); shell.showItemInFolder(absoluteFilePath(filePath)); });

async function start(): Promise<void> {
  if (process.platform === "darwin") {
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      { role: "appMenu", label: "工作台", submenu: [
        { role: "about", label: "关于工作台" },
        { type: "separator" },
        { role: "services", label: "服务" },
        { type: "separator" },
        { role: "hide", label: "隐藏工作台" },
        { role: "hideOthers", label: "隐藏其他应用" },
        { role: "unhide", label: "显示全部应用" },
        { type: "separator" },
        { role: "quit", label: "退出工作台" },
      ] },
      { role: "fileMenu", label: "文件", submenu: [{ role: "close", label: "关闭窗口" }] },
      { role: "editMenu", label: "编辑", submenu: [
        { role: "undo", label: "撤销" },
        { role: "redo", label: "重做" },
        { type: "separator" },
        { role: "cut", label: "剪切" },
        { role: "copy", label: "复制" },
        { role: "paste", label: "粘贴" },
        { role: "pasteAndMatchStyle", label: "粘贴并匹配样式" },
        { role: "delete", label: "删除" },
        { role: "selectAll", label: "全选" },
        { type: "separator" },
        { label: "替换", submenu: [
          { role: "showSubstitutions", label: "显示替换选项" },
          { type: "separator" },
          { role: "toggleSmartQuotes", label: "智能引号" },
          { role: "toggleSmartDashes", label: "智能破折号" },
          { role: "toggleTextReplacement", label: "文本替换" },
        ] },
        { label: "朗读", submenu: [
          { role: "startSpeaking", label: "开始朗读" },
          { role: "stopSpeaking", label: "停止朗读" },
        ] },
      ] },
      { role: "viewMenu", label: "显示", submenu: [
        { role: "reload", label: "重新加载" },
        { role: "forceReload", label: "强制重新加载" },
        { role: "toggleDevTools", label: "切换开发者工具" },
        { type: "separator" },
        { role: "resetZoom", label: "实际大小" },
        { role: "zoomIn", label: "放大" },
        { role: "zoomOut", label: "缩小" },
        { type: "separator" },
        { role: "togglefullscreen", label: "切换全屏幕" },
      ] },
      { role: "windowMenu", label: "窗口", submenu: [
        { role: "minimize", label: "最小化" },
        { role: "zoom", label: "缩放" },
        { type: "separator" },
        { role: "front", label: "全部置于最前面" },
      ] },
    ]));
  }
  void performanceLog.start().then(enabled => {
    if (enabled && !quitting) performanceSampler.start();
  });
  const bundledResourceRoot = protectedPackage ? path.join(process.resourcesPath, "runtime-resources") : path.join(app.getAppPath(), "resources");
  const webRoot = path.join(app.getAppPath(), "resources/web/dist");
  const appData = desktopProfile.appData;
  runtimeComponents = await loadDesktopComponents({ buildInfo, bundledResourceRoot, appDataDir: appData, fetch: createComponentFetch(net),
    onChange: snapshot => { if (origin && window && !window.isDestroyed()) window.webContents.send('tuyan:runtime-components-changed', snapshot); }
  });
  const resourceRoot = runtimeComponents?.resourceRoot ?? bundledResourceRoot;
  computerUse = new DesktopComputerUse({ resourceRoot, bundleId: desktopProfile.appId, platform: process.platform, arch: process.arch,
    permissions: () => ({ accessibility: process.platform !== "darwin" || systemPreferences.isTrustedAccessibilityClient(false),
      screenRecording: process.platform !== "darwin" || systemPreferences.getMediaAccessStatus("screen") === "granted" }),
    configure: async connection => {
      if (connection) { computerUseReset = computerUseReset.catch(() => configureComputerUse(null)); await computerUseReset; }
      await configureComputerUse(connection);
    } });
  ipcMain.handle("tuyan:computer-use-status", async (event, ...args: unknown[]) => {
    assertSender(event); if (args.length) throw new Error("电脑操作状态查询不接收参数");
    try { await computerUseReady; }
    catch { return { ...await computerUse!.status(), state: "error", error: "电脑操作准备失败，请点击恢复后重试。" }; }
    return computerUse!.refresh();
  });
  ipcMain.handle("tuyan:computer-use-enabled", async (event, enabled: unknown, ...extra: unknown[]) => {
    assertSender(event); if (typeof enabled !== "boolean" || extra.length) throw new Error("电脑操作开关无效");
    if (enabled && runtimeComponents) await runtimeComponents.ensure('computer-use');
    const state = await computerUse!.setEnabled(enabled);
    if (state.state !== "error") computerUseReady = Promise.resolve();
    return state;
  });
  ipcMain.handle("tuyan:computer-use-permissions", async (event, kind: unknown, ...extra: unknown[]) => {
    assertSender(event);
    if (process.platform !== "darwin" || extra.length || kind !== "accessibility" && kind !== "screen") throw new Error("系统权限入口无效");
    await shell.openExternal(`x-apple.systempreferences:com.apple.preference.security?${kind === "accessibility" ? "Privacy_Accessibility" : "Privacy_ScreenCapture"}`);
  });
  const providerVault = new UnifiedProviderSecretStore(appData, legacyEncryption);
  const workbuddyVault = new UnifiedProviderSecretStore(appData, legacyEncryption, 'workbuddySession');
  const integrationVault = new IntegrationSecretStore(appData, legacyEncryption);
  const migration = new CredentialMigration([
    { id: 'deepseek', label: 'DeepSeek', status: () => providerVault.migrationStatus(), migrate: () => providerVault.migrateLegacy() },
    { id: 'workbuddySession', label: 'WorkBuddy', status: () => workbuddyVault.migrationStatus(), migrate: () => workbuddyVault.migrateLegacy() },
    ...Object.entries({ aiApiKey: '融景图片服务', feishuAppSecret: '知发飞书应用', feishuAppToken: '知发飞书表格', xiaohongshuAppToken: '知发小红书表格', douyinAppToken: '知发抖音表格', aiWritingApiKey: '知发写作服务', yixiaoerApiKey: '知发发布服务', productMcpToken: '商品资料连接', productBaiduAccessToken: '商品网盘上传', productFeishuAppSecret: '商品飞书应用' })
      .map(([id, label]) => ({ id, label, status: () => integrationVault.migrationStatus(id), migrate: () => integrationVault.migrateLegacy(id) })),
  ]);
  ipcMain.handle('tuyan:credential-migration-status', async (event, ...args: unknown[]) => {
    assertSender(event);
    if (args.length) throw new Error('凭据状态查询不接收参数。');
    try { return await migration.status(); } catch (error) { throw new Error(storageError(error).message); }
  });
  ipcMain.handle('tuyan:migrate-credentials', async (event, ...args: unknown[]) => {
    assertSender(event);
    if (args.length) throw new Error('凭据迁移不接收外部目标。');
    try { return await migration.confirm(async summary => {
      assertSender(event);
      const result = await dialog.showMessageBox(window!, { type: 'question', title: '迁移登录信息',
        message: '将以下登录信息改为本机保存？',
        detail: `${summary.pending.map(item => item.label).join('、')}\n\n读取旧加密记录时，系统可能要求钥匙串授权；选择「始终允许」可完成本次迁移。迁移后读取这些信息不再访问钥匙串。信息将以未加密文件保存在当前账户的专用目录，同一账户下有读取权限的程序也可能取得。旧文件保留，迁移不访问云端，也不上传凭据。`,
        buttons: ['确认迁移', '取消'], defaultId: 1, cancelId: 1 });
      assertSender(event); return result.response === 0;
    }); } catch (error) { throw new Error(storageError(error).message); }
  });
  window = new BrowserWindow({ title: desktopProfile.name, width: 1360, height: 900, minWidth: 1000, minHeight: 680, show: false,
    ...(process.platform === "darwin" ? { titleBarStyle: "hiddenInset" as const, trafficLightPosition: { x: 14, y: 15 } } : {}),
    icon: path.join(webRoot, "branding/app-icon.png"),
    webPreferences: { preload: path.join(dist, "preload.cjs"), nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true, webviewTag: false, partition: "tuyan-workbench" },
  });
  window.webContents.session.setPermissionRequestHandler((contents, permission, callback, details) => callback(
    contents === window?.webContents && permission === "media" && Date.now() < microphoneAllowedUntil &&
    "mediaTypes" in details && details.mediaTypes?.length === 1 && details.mediaTypes[0] === "audio" &&
    Boolean(origin && (details.requestingUrl === origin || details.requestingUrl.startsWith(origin + "/")))
  ));
  window.webContents.session.setPermissionCheckHandler(() => false);
  // Cookie 的隔离单位是主机而非端口，仅向本服务精确 origin 发送。
  window.webContents.session.webRequest.onBeforeSendHeaders((details, callback) => {
    callback({ requestHeaders: headersForServiceOrigin(details.requestHeaders, details.url, origin) });
  });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  const guardNavigation = (event: Electron.Event, url: string) => {
    let local = false;
    try { local = !!origin && new URL(url).origin === origin; } catch { /* 地址无效时阻断。 */ }
    if (!local) event.preventDefault();
  };
  window.webContents.on("will-navigate", guardNavigation);
  window.webContents.on("will-redirect", guardNavigation);
  window.webContents.on("will-attach-webview", (event) => event.preventDefault());
  window.webContents.on("render-process-gone", () => {
    performanceLog.event('renderer', 'failed');
    if (!quitting) errorPage("界面进程已退出。");
  });
  window.webContents.on('destroyed', () => performanceLog.event('renderer', 'end'));
  window.webContents.once('did-finish-load', () => performanceLog.event('renderer', 'start'));
  window.on("closed", () => { window = undefined; app.quit(); });
  startupTimer = setTimeout(() => { errorPage("本地服务启动超时。"); void (service && !serviceExited && stopService(service)); }, 30000);
  const demoFlags = process.argv.filter(value => value.startsWith("--assistant-preview-demo-root="));
  const formalDemoRoot = desktopProfile.channel === "production" && protectedPackage && demoFlags.length === 1
    ? demoFlags[0]!.slice("--assistant-preview-demo-root=".length) : "";
  const isolatedDemoRoot = checkRoot && desktopProfile.channel === "candidate" && process.argv.includes("--assistant-preview-demo") ? checkRoot : "";
  service = utilityProcess.fork(path.join(dist, "server.mjs"), [], { serviceName: "工作台本地服务", stdio: "pipe", env: {
    ...desktopServiceEnvironment(desktopProfile, process.env), CONTENT_WORKBENCH_DESKTOP: "1", CONTENT_WORKBENCH_PACKAGED: "1", CONTENT_WORKBENCH_NODE_PATH: process.execPath, PORT: "0", NO_OPEN: "1",
    CONTENT_WORKBENCH_APP_DATA_DIR: appData,
    CONTENT_WORKBENCH_DESKTOP_BUNDLE_ID: desktopProfile.appId,
    CONTENT_WORKBENCH_WECHAT_SHARE_AVAILABLE: process.platform === 'darwin' && app.isPackaged &&
      await fs.stat(path.join(process.resourcesPath, '../PlugIns/ShareWorkbench.appex/Contents/Info.plist')).then(s => s.isFile(), () => false) ? '1' : '0',
    CONTENT_WORKBENCH_COLLABORATION_PUBLIC_KEY: collaborationConsent.publicKey,
    CONTENT_WORKBENCH_CODEX_RESOURCE_ROOT: resourceRoot,
    CONTENT_WORKBENCH_CODEX_HOME: desktopProfile.codexHome,
    CONTENT_WORKBENCH_ASSISTANT_PREVIEW_DEMO_ROOT: formalDemoRoot || isolatedDemoRoot,
    CONTENT_WORKBENCH_ASSISTANT_PREVIEW_DEMO_MODE: formalDemoRoot ? "production" : isolatedDemoRoot ? "isolated" : "",
    CONTENT_WORKBENCH_PROJECTS_ROOT: desktopProfile.projectsRoot,
    CONTENT_WORKBENCH_WORKSPACE_ROOT: resourceRoot,
    CONTENT_WORKBENCH_WEB_ROOT: webRoot,
    ...(runtimeComponents ? {
      CONTENT_WORKBENCH_COMPONENT_CATALOG: path.join(bundledResourceRoot, 'runtime-components/catalog.json'),
      CONTENT_WORKBENCH_COMPONENT_CATALOG_SHA256: buildInfo.runtimeComponents.catalogSha256
    } : {}),
  } });
  service.once('spawn', () => {
    performanceServicePid = service?.pid;
    performanceLog.event('service', 'start');
  });
  service.stdout?.on("data", (chunk) => console.log(String(chunk).trimEnd()));
  service.stderr?.on("data", (chunk) => console.error(String(chunk).trimEnd()));
  service.on("message", (value) => {
    if (value?.type === 'performance') {
      if (performanceServicePid) performanceSampler.receive(value, performanceServicePid);
      return;
    }
    if (value?.type === "computer-use-configure-result" && typeof value.id === "string") {
      const pending = computerUseRequests.get(value.id);
      if (pending) { clearTimeout(pending.timer); computerUseRequests.delete(value.id); value.error ? pending.reject(new Error(String(value.error))) : pending.resolve(); }
      return;
    }
    if (quitting) return;
    if (value?.type === 'runtime-component-request') {
      const child = service;
      void dispatchRuntimeComponentRequest(runtimeComponents, value, () => prepareOptionalComputerUse({
        ensure: () => runtimeComponents!.ensure('computer-use'), prepare: () => computerUse!.prepare(),
        revoke: () => configureComputerUse(null), report: () => console.error('电脑操作尚未就绪，普通 AI 可继续使用；请在设置中查看组件与权限状态。')
      })).then(result => {
        if (child && child === service && !serviceExited) child.postMessage({ type: 'runtime-component-result', id: value.id, value: result });
      }, () => {
        if (child && child === service && !serviceExited) child.postMessage({ type: 'runtime-component-result', id: value.id, error: true });
      });
      return;
    }
    if (value?.type === "integration-runtime-credentials" && typeof value.id === "string" && /^[a-f0-9-]{36}$/.test(value.id)) {
      const child = service;
      const action = Promise.resolve().then(() => {
        if (Object.keys(value).some(key => !["type", "id", "purpose"].includes(key))) throw new Error("凭据请求无效。");
        return integrationVault.readRuntime(value.purpose);
      });
      void action.then(result => { if (child && child === service && !serviceExited) child.postMessage({ type: "integration-runtime-credentials-result", id: value.id, value: result }); }, (error) => { if (child && child === service && !serviceExited) child.postMessage({ type: "integration-runtime-credentials-result", id: value.id, error: true, errorCode: storageError(error).code }); });
      return;
    }
    if (value?.type === "integration-secret" && typeof value.id === "string" && /^[a-f0-9-]{36}$/.test(value.id)) {
      const child = service;
      const action = Promise.resolve().then<unknown>(() => value.action === "available" && (value.purpose === undefined || ["rongjingImage", "zhifaFeishu", "zhifaWriting", "zhifaYixiaoer", "product"].includes(value.purpose)) ? integrationVault.available(value.purpose)
        : value.action === "has" ? integrationVault.has(value.name)
        : value.action === "write" && (value.key === null || typeof value.key === "string" && value.key.length <= 8192) && (value.remember === undefined || typeof value.remember === "boolean") ? integrationVault.write(value.name, value.key, value.remember)
        : Promise.reject(new Error("凭据操作无效。")));
      void action.then(result => { if (child && child === service && !serviceExited) child.postMessage({ type: "integration-secret-result", id: value.id, value: result }); }, (error) => { if (child && child === service && !serviceExited) child.postMessage({ type: "integration-secret-result", id: value.id, error: true, errorCode: storageError(error).code }); });
      return;
    }
    if ((value?.type === 'ai-provider-secret' || value?.type === 'workbuddy-secret') && typeof value.id === 'string' && /^[a-f0-9-]{36}$/.test(value.id)) {
      const child = service;
      const store = value.type === 'workbuddy-secret' ? workbuddyVault : providerVault;
      const action = value.action === 'read' ? store.read() : value.action === 'has' ? store.has()
        : value.action === 'remembered' ? store.remembered()
        : value.action === 'write' && (value.key === null || typeof value.key === 'string' && value.key.length <= 8192) && (value.remember === undefined || typeof value.remember === 'boolean') ? store.write(value.key, value.remember) : Promise.reject(new Error('凭据操作无效'));
      void action.then(result => { if(child && child === service && !serviceExited)child.postMessage({type:'ai-provider-secret-result',id:value.id,value:result}); },error=>{if(child && child===service && !serviceExited)child.postMessage({type:'ai-provider-secret-result',id:value.id,error:true,errorCode:storageError(error).code});});
      return;
    }
    if (value?.type === "error") { clearTimeout(startupTimer); errorPage(String(value.message)); return; }
    if (value?.type !== "ready") return;
    try {
      const ready = readyMessage(value);
      origin = ready.origin; nonce = ready.sessionToken;
      automaticControllerHandoff?.stop();
      automaticControllerHandoff = new AutomaticControllerHandoff({ appData: desktopProfile.appData, consent: collaborationConsent,
        session: () => !quitting && !serviceExited && origin && nonce ? { origin, token: nonce } : undefined,
        authorize: async request => {
          const result = await dialog.showMessageBox({ type: "question", title: "登记一次自动主控移交", message: "允许这个回合自然完成后自动移交一次主控？",
            detail: `来源会话：${request.sourceThreadId}\n指定回合：${request.sourceTurnId}\n项目：${request.projectId}\n目录：${request.cwd}\n摘要：${request.summary}\n下一步：${request.nextStep}\n未确定操作：${request.unresolvedOperations.join("\n") || "无登记项"}\n有效期：${new Date(request.expiresAt).toLocaleString()}\n新主控权限收窄到当前项目；源只读时保持只读；网络和外部服务关闭。本次只移交一次，登记后不再弹最终确认。`,
            buttons: ["登记本次自动移交", "取消"], defaultId: 1, cancelId: 1 });
          return result.response === 0;
        },
        onError: error => console.error('自动主控移交停止或等待核对：', error.message) });
      automaticControllerHandoff.start();
      if (process.platform !== 'win32') void publishingCliPath(desktopProfile.channel, checkRoot).then(socketPath => startPublishingCli({
        socketPath, session: () => !quitting && !serviceExited && origin && nonce ? { origin, token: nonce } : undefined,
      })).then(async connection => {
        if (quitting || serviceExited || !origin) await connection.close(); else publishingCli = connection;
      }).catch(error => console.error('工作台发布命令入口未启动：', error.message));
      // 每次启动清除上一轮的连接；运行中的旧会话不能恢复电脑控制能力。
      computerUseReset = runtimeComponents ? Promise.resolve() : configureComputerUse(null);
      computerUseReady = runtimeComponents ? Promise.resolve() : computerUseReset.then(async () => { await computerUse!.prepare(); });
      void computerUseReady.catch(error => console.error("电脑操作默认准备失败：", error.message));
      clearTimeout(startupTimer);
      const readyOrigin = origin;
      void computerUseReady.then(() => window?.webContents.session.cookies.set({ url: readyOrigin, name: `tuyan_session_${new URL(readyOrigin).port}`, value: nonce, httpOnly: true, sameSite: "strict", secure: false, path: "/" }))
        .then(() => window?.loadURL(readyOrigin))
        .then(() => { if (!process.argv.includes('--wechat-import-background')) window?.show(); console.log("TUYAN_DESKTOP_READY", readyOrigin); })
        .catch((error) => errorPage(`界面加载失败：${error.message}`));
    } catch (error) { errorPage(String(error)); }
  });
  service.on("exit", (code) => {
    if (performanceServicePid) performanceSampler.clearOwner(performanceServicePid);
    performanceServicePid = undefined;
    performanceLog.event('service', code === 0 ? 'end' : 'failed');
    serviceExited = true;
    automaticControllerHandoff?.stop(); automaticControllerHandoff = undefined;
    void publishingCli?.close(); publishingCli = undefined;
    for (const request of computerUseRequests.values()) { clearTimeout(request.timer); request.reject(new Error("工作台服务已退出")); }
    computerUseRequests.clear();
    void computerUse?.dispose().catch(error => console.error(error.message));
    clearTimeout(startupTimer); if (!quitting) errorPage(`本地服务已退出（${code}）。`);
  });
}

app.on("before-quit", (event) => {
  if (quitting) return;
  event.preventDefault(); quitting = true; clearTimeout(startupTimer);
  automaticControllerHandoff?.stop(); automaticControllerHandoff = undefined;
  performanceSampler.stop();
  void Promise.resolve().then(() => publishingCli?.close()).then(() => computerUse?.dispose()).catch(error => console.error(error.message))
    .then(() => service && !serviceExited ? stopService(service) : Promise.resolve())
    .finally(async () => { await performanceLog.close(); app.quit(); });
});
app.on("window-all-closed", () => app.quit());
app.on('activate', () => { window?.show(); });
void app.whenReady().then(start).catch((error) => { if (window) errorPage(String(error)); else { dialog.showErrorBox("工作台无法启动", String(error)); app.quit(); } });
