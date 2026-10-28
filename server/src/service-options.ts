import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import type { LocalServiceOptions } from "./local-service.js";

export function defaultAppDataDir(platform = process.platform, home = os.homedir(), env: NodeJS.ProcessEnv = process.env): string {
  return platform === "win32"
    ? path.join(env["APPDATA"] ?? path.join(home, "AppData", "Roaming"), "content-workbench")
    : path.join(home, ".config", "content-workbench");
}

export function localServiceOptionsFromEnvironment(env: NodeJS.ProcessEnv = process.env): LocalServiceOptions {
  const desktop = env["CONTENT_WORKBENCH_DESKTOP"] === "1";
  const applicationRoot = env["CONTENT_WORKBENCH_WORKSPACE_ROOT"];
  const webRoot = env["CONTENT_WORKBENCH_WEB_ROOT"];
  if (desktop && (!applicationRoot || !webRoot || !env["CONTENT_WORKBENCH_APP_DATA_DIR"] || !env["CONTENT_WORKBENCH_PROJECTS_ROOT"])) {
    throw new Error("桌面服务缺少资源或数据目录参数");
  }
  if (desktop) {
    for (const directory of [applicationRoot!, webRoot!, env["CONTENT_WORKBENCH_APP_DATA_DIR"]!, env["CONTENT_WORKBENCH_PROJECTS_ROOT"]!]) {
      if (!path.isAbsolute(directory)) throw new Error("桌面服务目录必须使用绝对路径");
    }
    if (!fs.statSync(applicationRoot!).isDirectory() || !fs.statSync(path.join(webRoot!, "index.html")).isFile()) {
      throw new Error("桌面资源目录或网页入口不存在");
    }
  }
  const root = applicationRoot ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const port = Number(env["PORT"] ?? (desktop ? "0" : "3722"));
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("本地服务端口无效");
  return {
    applicationRoot: root,
    webRoot: webRoot ?? path.join(root, "web", "dist"),
    appDataDir: env["CONTENT_WORKBENCH_APP_DATA_DIR"] ?? defaultAppDataDir(),
    ...(env.CONTENT_WORKBENCH_DESKTOP_BUNDLE_ID ? { desktopBundleId: env.CONTENT_WORKBENCH_DESKTOP_BUNDLE_ID } : {}),
    wechatChatImportAvailable: desktop && env.CONTENT_WORKBENCH_WECHAT_SHARE_AVAILABLE === '1',
    projectsRoot: env["CONTENT_WORKBENCH_PROJECTS_ROOT"] ?? path.join(os.homedir(), "Documents", "内容工作台"),
    port,
    ...(desktop ? { managedCodex: {
      resourceRoot: env["CONTENT_WORKBENCH_CODEX_RESOURCE_ROOT"] ?? "",
      codexHome: env["CONTENT_WORKBENCH_CODEX_HOME"] ?? path.join(env["CONTENT_WORKBENCH_APP_DATA_DIR"]!, "codex")
    } } : {}),
    ...(!desktop && env["TUYAN_SESSION_TOKEN"] ? { sessionToken: env["TUYAN_SESSION_TOKEN"] } : {})
  };
}
