import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { configureComputerUse, COMPUTER_USE_SERVER, COMPUTER_USE_TOOLS } from "./computer-use-connection.js";

test("工具注册仅写工作台独立配置，并原样传递官方连接；关闭可清除整个入口", async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "cua-connection-")));
  const home = path.join(root, "home"), resource = path.join(root, "resources");
  const binary = path.join(resource, "computer-use/darwin-arm64/bin/cua-driver");
  await fs.mkdir(home); await fs.mkdir(path.dirname(binary), { recursive: true }); await fs.writeFile(binary, "fixture");
  const calls: Array<{ method: string; params: any }> = [];
  const client = { async request<T>(method: string, params: unknown) { calls.push({ method, params }); return (method === "config/read" ? { config: { mcp_servers: { [COMPUTER_USE_SERVER]: {} } } } : undefined) as T; } };
  const connection = { command: binary, args: ["mcp", "--socket", "/private/socket"], environment: [{ name: "CUA_DRIVER_EMBEDDED", value: "1" }] };
  await configureComputerUse(client, home, resource, connection);
  assert.equal(calls[0]!.params.filePath, path.join(home, "config.toml"));
  assert.equal(calls[0]!.params.keyPath, `mcp_servers.${COMPUTER_USE_SERVER}`);
  assert.deepEqual(calls[0]!.params.value.env, { CUA_DRIVER_EMBEDDED: "1", CUA_DRIVER_RS_TELEMETRY_ENABLED: "false", CUA_TELEMETRY_ENABLED: "false", CUA_DRIVER_RS_UPDATE_CHECK: "false" });
  assert.equal(calls[1]!.method, "config/mcpServer/reload");
  assert.deepEqual(calls[0]!.params.value.enabled_tools, COMPUTER_USE_TOOLS);
  for (const tool of ["run_script", "kill_app", "install_extension", "set_config", "clipboard_read"]) assert.equal(COMPUTER_USE_TOOLS.includes(tool), false);
  await configureComputerUse(client, home, resource, null);
  assert.equal(calls[3]!.params.keyPath, `mcp_servers.${COMPUTER_USE_SERVER}.enabled`);
  assert.equal(calls[3]!.params.value, false);
  for (const invalid of [{ ...connection, command: process.execPath }, { ...connection, args: ["mcp", "--dangerously-bypass-approvals"] },
    { ...connection, environment: [{ name: "HOME", value: "/other" }] }, { ...connection, environment: [{ name: "CUA_DRIVER_PERMISSION_MODE", value: "unrestricted" }] }]) {
    await assert.rejects(configureComputerUse(client, home, resource, invalid));
  }
  assert.equal(calls.length, 5);
  await fs.writeFile(path.join(root, "outside.toml"), "preserve");
  await fs.symlink(path.join(root, "outside.toml"), path.join(home, "config.toml"));
  await assert.rejects(configureComputerUse(client, home, resource, null), /不是普通文件/);
  assert.equal(await fs.readFile(path.join(root, "outside.toml"), "utf8"), "preserve");
});
