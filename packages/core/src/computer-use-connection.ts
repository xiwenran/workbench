import fs from "node:fs/promises";
import path from "node:path";
import type { ComputerUseMcpConnection } from "./computer-use-types.js";

export const COMPUTER_USE_SERVER = "workbench_computer_use";
export const COMPUTER_USE_TOOLS = ["get_guide", "health_report", "check_permissions", "list_apps", "list_windows", "get_window_state", "get_accessibility_tree", "get_desktop_state", "get_screen_size", "zoom", "click", "double_click", "right_click", "type_text", "set_value", "press_key", "hotkey", "scroll", "drag", "move_cursor", "invoke_menu", "launch_app", "bring_to_front", "verify_state"];
type Client = { request<T = unknown>(method: string, params: unknown): Promise<T> };

/** 仅桌面父进程调用；固定工作台自己的程序和配置，不提供 HTTP 配置入口。 */
export async function configureComputerUse(client: Client, home: string, resourceRoot: string, connection: ComputerUseMcpConnection | null) {
  const realHome = await fs.realpath(home);
  if (realHome !== path.resolve(home)) throw new Error("电脑操作配置目录不能重定向");
  const filePath = path.join(realHome, "config.toml");
  try { if (!(await fs.lstat(filePath)).isFile()) throw new Error("电脑操作配置不是普通文件"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  if (connection === null) {
    const { config } = await client.request<{ config: Record<string, unknown> }>("config/read", { includeLayers: false });
    if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("无法确认电脑操作连接配置");
    const servers = config.mcp_servers;
    if (servers != null && (typeof servers !== "object" || Array.isArray(servers))) throw new Error("电脑操作连接配置格式无效");
    if (servers && Object.hasOwn(servers, COMPUTER_USE_SERVER)) {
      await client.request("config/value/write", { filePath, keyPath: `mcp_servers.${COMPUTER_USE_SERVER}.enabled`, mergeStrategy: "replace", value: false });
    }
    await client.request("config/mcpServer/reload", null);
    return;
  }
  const root = await fs.realpath(resourceRoot);
  const relative = path.relative(root, connection.command);
  if (!/^computer-use\/(darwin-arm64|win32-x64)\/bin\/cua-driver(?:\.exe)?$/.test(relative.split(path.sep).join("/")) ||
      await fs.realpath(connection.command) !== connection.command) throw new Error("电脑操作仅使用随包程序");
  if (!Array.isArray(connection.args) || connection.args[0] !== "mcp" || connection.args.some(arg => typeof arg !== "string" || arg.length > 4096 || /unrestricted|dangerously-bypass/.test(arg))) throw new Error("电脑操作启动参数无效");
  if (!Array.isArray(connection.environment) || connection.environment.length > 32) throw new Error("电脑操作环境无效");
  const env: Record<string, string> = {};
  for (const item of connection.environment) {
    if (!item || !/^CUA_DRIVER_[A-Z_]+$/.test(item.name) || item.name in env || typeof item.value !== "string" || item.value.length > 8192 ||
        /DANGEROUSLY|BYPASS/.test(item.name) || item.name === "CUA_DRIVER_PERMISSION_MODE" && item.value !== "standard") throw new Error("电脑操作环境超出已确认范围");
    env[item.name] = item.value;
  }
  env.CUA_DRIVER_RS_TELEMETRY_ENABLED = "false";
  env.CUA_TELEMETRY_ENABLED = "false";
  env.CUA_DRIVER_RS_UPDATE_CHECK = "false";
  const value = { enabled: true, command: connection.command, args: connection.args, env, enabled_tools: COMPUTER_USE_TOOLS };
  await client.request("config/value/write", { filePath, keyPath: `mcp_servers.${COMPUTER_USE_SERVER}`, mergeStrategy: "replace", value });
  await client.request("config/mcpServer/reload", null);
}
