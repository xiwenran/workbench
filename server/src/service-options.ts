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

/** 本机项目绑定由宿主配置提供，不接受模型或网页传入解释器与目录。 */
function assistantBinding(env: NodeJS.ProcessEnv, appDataDir: string): Pick<LocalServiceOptions, "assistantPreview" | "assistantPreviewSetupError" | "assistantPreviewProjectPath"> {
  if (env["CONTENT_WORKBENCH_DESKTOP"] !== "1") return {};
  const file = path.join(appDataDir, "assistant-preview.json");
  let info;
  try { info = fs.lstatSync(file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return assistantDemo(env, appDataDir);
    return { assistantPreviewSetupError: "助理成果绑定无法读取" };
  }
  try {
    if (!info.isFile() || info.size > 8192 || fs.realpathSync(file) !== file) throw new Error("invalid binding file");
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    const keys = ["version", "projectId", "projectPath", "pythonPath", "bundleRoot", "caller"];
    if (!value || typeof value !== "object" || Object.keys(value).length !== keys.length || keys.some(k => !(k in value)) ||
        value.version !== 1 || typeof value.projectId !== "string" || !/^[a-f0-9-]{36}$/.test(value.projectId) ||
        typeof value.caller !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(value.caller)) throw new Error("invalid binding");
    for (const key of ["projectPath", "pythonPath", "bundleRoot"]) {
      if (typeof value[key] !== "string" || !path.isAbsolute(value[key]) || fs.realpathSync(value[key]) !== value[key]) throw new Error("invalid binding path");
    }
    if (!fs.statSync(value.projectPath).isDirectory() || !fs.statSync(value.bundleRoot).isDirectory() || !fs.statSync(value.pythonPath).isFile()) throw new Error("invalid binding target");
    return { assistantPreviewProjectPath: value.projectPath, assistantPreview: { pythonPath: value.pythonPath, bindings: [{
      projectId: value.projectId, caller: value.caller, bundleRoot: value.bundleRoot,
      entrySha256: "1ae3b39c6b8054c1ee2de55c0a5150da8f1ef288396cd4e5f091161f44e9459b",
      manifestSha256: "a2b3a1f23ea83d0dfcb112de46ecb398d83e52555f75abf51c9d5ffe39dc9e17",
    }] } };
  } catch {
    return { assistantPreviewSetupError: "助理成果绑定不可用，请核对本机设置和项目目录" };
  }
}

function assistantDemo(env: NodeJS.ProcessEnv, appDataDir: string): Pick<LocalServiceOptions, "assistantPreview" | "assistantPreviewSetupError" | "assistantPreviewProjectPath"> {
  const root = env["CONTENT_WORKBENCH_ASSISTANT_PREVIEW_DEMO_ROOT"];
  if (env["CONTENT_WORKBENCH_DESKTOP"] !== "1" || !root) return {};
  const mode = env["CONTENT_WORKBENCH_ASSISTANT_PREVIEW_DEMO_MODE"];
  try {
    const outside = (left: string, right: string) => {
      const relative = path.relative(left, right);
      return relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative);
    };
    const disjoint = (base: string) => outside(base, root) && outside(root, base);
    if (!path.isAbsolute(root) || fs.realpathSync(root) !== root ||
        (mode === "isolated" ? path.join(root, "appData") !== appDataDir :
          mode !== "production" || !disjoint(appDataDir) || !disjoint(env["CONTENT_WORKBENCH_PROJECTS_ROOT"]!))) {
      throw new Error("demo root mismatch");
    }
    const file = path.join(root, "assistant-preview-demo.json");
    if (fs.realpathSync(file) !== file || !fs.statSync(file).isFile() || fs.statSync(file).size > 4096) {
      throw new Error("demo settings invalid");
    }
    const input = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!input || typeof input !== "object" || Object.keys(input).length !== 3 ||
        typeof input.projectPath !== "string" || !path.isAbsolute(input.projectPath) || fs.realpathSync(input.projectPath) !== input.projectPath ||
        typeof input.pythonPath !== "string" || !path.isAbsolute(input.pythonPath) ||
        typeof input.projectId !== "string" || !/^[a-f0-9-]{36}$/.test(input.projectId)) {
      throw new Error("demo binding invalid");
    }
    return { assistantPreviewProjectPath: input.projectPath, assistantPreview: { pythonPath: input.pythonPath, bindings: [{
      projectId: input.projectId, caller: "fixture-owner", bundleRoot: path.join(root, "assistant-preview-demo"),
      entrySha256: "1ae3b39c6b8054c1ee2de55c0a5150da8f1ef288396cd4e5f091161f44e9459b",
      manifestSha256: "a2b3a1f23ea83d0dfcb112de46ecb398d83e52555f75abf51c9d5ffe39dc9e17",
    }] } };
  } catch {
    return { assistantPreviewSetupError: "助理演示绑定不可用，请核对隔离目录和项目编号" };
  }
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
    ...assistantBinding(env, env["CONTENT_WORKBENCH_APP_DATA_DIR"] ?? defaultAppDataDir()),
    ...(!desktop && env["TUYAN_SESSION_TOKEN"] ? { sessionToken: env["TUYAN_SESSION_TOKEN"] } : {})
  };
}
